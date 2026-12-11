# Queues and Async Processing: Study Notes and Interview Answers

Running example: a multi-tenant booking app (tenants, providers, users, slots, bookings on Aurora Postgres, NestJS on ECS).

**What is verified and what is not**

- SQS numbers (message size, retention, visibility timeout, FIFO deduplication window, FIFO throughput, DLQ rules) were checked against AWS documentation on 2026-12-11.
- Kafka, SNS and the idempotency patterns are from general knowledge and were not looked up. The SQL and code snippets are sketches that were not run.

Contents:

1. Why queues
2. SQS vs SNS vs Kafka
3. At-least-once delivery and idempotency keys
4. Dead-letter queues
5. Ordering (FIFO queues and Kafka partitions)
6. Cheat sheet
7. Sources

Each topic has **notes** first, then **interview questions with model answers**.

---

# 1. Why queues

## Notes

### The problem with doing everything in the request

The booking API saves the booking, then sends the email and SMS, generates the receipt PDF, and updates analytics, all before replying.

| Problem | What happens |
|---|---|
| Slow reply | The user waits for every step added together |
| Fragile | If the SMS provider is down, the whole request fails or hangs, even though the booking was saved |
| Coupled | The API must know every downstream job. Adding one means changing the API |
| Spikes hurt | At peak, many requests each hold a thread for a long time, and threads, connections and the database get overloaded |

### The idea

A queue is a buffer between **producers** and **consumers**. The API saves the booking, puts a small event on the queue and replies. Separate workers do the slow work later.

### Two main benefits

1. **Decoupling.** The producer doesn't know who consumes the event. New consumers need no API change, a failing consumer only delays its own work, and consumers can be down or deploying while messages wait.
2. **Absorbing spikes (load leveling).** The queue is a shock absorber between a bursty producer and a steady consumer.

Worked example: 50 bookings per second for 10 seconds is 500 messages. Workers handle 10 per second, so after the burst 400 are waiting and they drain in 40 more seconds. The last message waits about 50 seconds. No request failed and the database never saw the burst.

### Costs

- Eventual consistency (the user sees "booked" before the email is sent)
- More moving parts to run and monitor
- Duplicates (at-least-once delivery), so consumers need idempotency
- Backlogs can grow silently without alarms
- Harder debugging (needs correlation IDs)

### What must stay synchronous

Anything the user needs in the response. The slot check and booking insert (with the exclusion constraint) stay synchronous so the second user gets "409 slot taken" immediately. Only **side effects** go async. The test: does the user's next action depend on the outcome?

### The dual-write problem and the transactional outbox

Naive code commits the booking, then publishes the event. A crash between the two leaves a booking with no event, so no email and no receipt, and nobody notices.

**Outbox pattern:**

1. In one transaction, insert the booking **and** an `outbox` row (`event_id`, payload, `published_at = NULL`). Commit.
2. A **relay** polls unpublished rows (or reads the change stream), publishes them with the `event_id`, and marks them published.
3. If the relay crashes after publishing but before marking, it publishes again. That is a **duplicate**, so consumers dedupe on `event_id`.

Keep a partial index on unpublished rows, and clean up old rows.

## Interview questions and model answers

**Q1. The API saves the booking, sends email and SMS, generates a PDF and updates analytics before replying. What do you change and why?**

Keep the booking save, with its slot constraint, synchronous, because the user needs the result immediately (confirmed or 409). Email, SMS, PDF and analytics are side effects. Publish one `BookingConfirmed` event through an outbox to SNS, fanned out to one SQS queue per consumer. Benefits: a fast response, decoupling (a provider outage can't fail a booking, and consumers can be added without touching the API), and spike absorption. Costs: eventual consistency, duplicates (so idempotent consumers) and extra infrastructure to monitor.

**Q2. Bookings arrive at 50/s for 10 s and workers process 10/s. How long until the last message is processed? What goes wrong? What do you scale, and on what?**

500 messages at 10 per second takes 50 seconds (100 processed during the burst, 400 waiting, 40 more seconds to drain). Nothing breaks for booking users, because the booking is already saved. The only effect is delayed emails, which is fine for confirmations but not for time-critical messages like OTPs, which go on their own queue. If arrivals stay above processing speed the backlog grows without limit, and messages can expire if the backlog outlasts retention. Autoscale workers on the **age of the oldest message** or **backlog per worker**, not raw queue length. Cap maximum concurrency so scaling up doesn't overwhelm the email provider's rate limit or the database.

**Q3. The API commits the booking, then crashes before publishing the event. What happens, and how do you fix it?**

The booking exists, but no event is published, so no notification goes out and nothing flags the miss. Fix with a transactional outbox: insert the booking and an outbox row in the same transaction, and a relay publishes unpublished rows and marks them sent. The relay can publish twice if it crashes after publishing, so consumers dedupe on `event_id`. A reconciliation sweep (a flag plus a scheduled job) also works as a safety net, but a daily run leaves up to a day of delay and an unindexed scan is expensive.

**Q4. A teammate wants to put booking creation itself behind a queue and return 202. Do you agree?**

No. The user needs to know immediately whether they got the slot, and the exclusion constraint already answers that in milliseconds. A queue only delays the conflict (two people can still request the same slot, and the loser finds out later), and it leaves the user with a "confirmed" they might have to take back. A queue is the wrong tool when the caller needs the result, when the work is cheap, when you need one transaction across several writes, or at low volume. If load truly forced it (a ticket drop), use a `pending` status with honest UX (poll, websocket or notification) and never an optimistic confirmation.

**Q5. Queue depth has grown for an hour and the oldest message is 40 minutes old. How do you diagnose and fix it?**

First, check whether it is a producer spike or a consumer slowdown: messages sent vs received and deleted, depth, **age of the oldest message**, in-flight count, consumer count, error rate, processing time (p50 and p99), DLQ depth, and the health of downstream dependencies (email provider, database).

Likely causes:

- traffic above capacity
- consumers crashed, scaled down, or a bad deploy
- a slow or throttling downstream making each message slow
- poison messages being retried
- a visibility timeout shorter than processing time, causing duplicates that multiply load
- a blocked FIFO group
- a Lambda concurrency limit or ECS tasks failing health checks

Immediate actions: scale consumers (within downstream limits), roll back a bad deploy, push poison messages to the DLQ, raise the visibility timeout, pause low-priority work. Permanent changes: autoscale on age of oldest message, alarms on age and DLQ depth, separate queues by priority, max concurrency, load tests and a runbook.

---

# 2. SQS vs SNS vs Kafka

## Notes

| Service | One line |
|---|---|
| SQS | A managed queue. Each message is handled by one consumer, then deleted. |
| SNS | A managed pub/sub topic. One publish is pushed to many subscribers. It does not hold messages for later pulling. |
| Kafka (MSK on AWS) | A distributed log. Messages stay for a retention period and many independent consumers can read and replay them. |

### SQS

- **Pull model** with long polling (waits up to 20 s to avoid empty calls).
- **Visibility timeout:** a received message is hidden from others for a while (default 30 s, max 12 h). The worker processes it and deletes it. If it doesn't delete in time, the message reappears. That is how retries and at-least-once delivery work.
- **Standard queue:** nearly unlimited throughput, at-least-once delivery, best-effort ordering.
- **FIFO queue:** strict order within a message group, deduplication within a 5-minute window.
- **Limits:** message size up to 1 MiB, retention 4 days by default (60 seconds to 14 days), batches of up to 10 messages, delivery delay up to 15 minutes. Larger payloads go to S3 with a pointer.
- **Competing consumers:** add workers freely.
- **No replay:** once deleted, a message is gone.
- **DLQ built in** (`maxReceiveCount`), and the DLQ must be the same type as its source.

**Set the visibility timeout above the worst-case (p99) processing time, not the average.** For long or variable jobs, use a modest timeout and extend it with `ChangeMessageVisibility` while working. Too short causes duplicates, and too long delays recovery after a crash.

### SNS

- **Push model:** one publish is delivered to every subscriber (SQS, Lambda, HTTP, email, SMS).
- **Filter policies:** each subscriber receives only matching messages.
- **Not a buffer:** a slow or down subscriber gets retries for a while, then SNS gives up. A per-subscription DLQ can catch failures.
- **FIFO topics** exist, and only SQS FIFO queues can subscribe to them.

### The standard pattern: SNS fan-out to SQS

```
                       +--> SQS email-sms  --> workers   (own DLQ)
API -> SNS topic ------+--> SQS receipt    --> workers   (own DLQ)
                       +--> SQS analytics  --> workers   (own DLQ)
```

Each consumer gets its own buffer, retries and DLQ, and a slow or broken consumer doesn't affect the others.

### Kafka

- A **topic** is split into **partitions**, each an ordered append-only log.
- Messages are **retained** by time or size, whether or not they were read.
- **Consumers track an offset** (their bookmark). Reading deletes nothing.
- **Consumer groups:** each group reads the whole topic independently. Inside a group, each partition is read by exactly one consumer, so the partition count caps parallelism.
- **Replay:** move the bookmark back to reprocess history, or add a new group that starts from the beginning.
- High throughput, but more to operate. **No built-in per-message DLQ.** You build retry and dead-letter topics.

### Kafka internals worth knowing

- **Replication:** each partition has a leader and followers (replication factor, commonly 3). In-sync replicas (ISR) are caught-up followers. If the leader dies, an in-sync follower is elected. Safe settings: `acks=all`, `min.insync.replicas=2`.
- **Producer:** batching and compression, an idempotent producer (`enable.idempotence`) removes duplicates caused by producer retries, and transactions give exactly-once inside Kafka only.
- **Retention vs compaction.** `cleanup.policy=delete` removes data older than a time or size limit. `cleanup.policy=compact` keeps the **latest message per key** with no age limit (good for current state per key). They are alternatives, and `compact,delete` combines them. A null-valued message (tombstone) removes a key.
- **Lag** = latest offset minus committed offset per partition. Alarm on it.

### How Kafka consumers work

- A `group.id` makes a group. Within a group, one partition has at most one consumer, and one consumer can hold several partitions.
- Different groups are independent. Each gets every message and keeps its own bookmarks.
- Bookmarks are stored in the internal `__consumer_offsets` topic, per **(group, topic, partition)**.
- Poll loop: poll, process, then commit the offset. Committing after processing gives at-least-once.
- A **group coordinator** broker tracks heartbeats. When a consumer joins, leaves or dies, a **rebalance** redistributes the partitions.
- `session.timeout.ms` detects dead consumers. `max.poll.interval.ms` is the maximum time between polls, and slow processing beyond it kicks a healthy consumer out of the group.
- Scale consumers up to the partition count. Beyond that, extra consumers sit idle.

**Common mistakes:**

| Mistake | Result |
|---|---|
| Two services share a `group.id` | They split the messages, so each service misses some |
| Replicas of one service use different `group.id`s | Each replica gets every message and processes everything N times |
| More consumers than partitions | The extras sit idle |
| Commit before processing | Messages can be lost on a crash |

### Comparison

| | SQS | SNS | Kafka |
|---|---|---|---|
| Model | Queue | Pub/sub (push) | Log (pull, replayable) |
| After being read | Deleted | Not stored for pulling | Kept until retention expires |
| Independent consumers | Needs SNS in front | Yes | Yes (consumer groups) |
| Replay | No | No | Yes |
| Ordering | Best effort (Standard), per group (FIFO) | FIFO topics only | Per partition |
| Built-in DLQ | Yes | Per subscription | No |
| Ops effort | Almost none | Almost none | Highest |

**Which for the booking app:** one background job uses SQS. One event for several consumers uses SNS + SQS. Replay, many independent readers, per-key ordering at high volume or stream processing uses Kafka. At about 5k bookings per day, SNS + SQS is enough.

## Interview questions and model answers

**Q1. Email, receipt and analytics must all react to a confirmed booking. Which services and why?**

SNS + SQS fan-out. One event, many independent consumers. SNS fans out, and an SQS queue per consumer gives each its own buffer, retries and DLQ, so a broken consumer can't hurt the others. It is fully managed. Add an outbox for publishing and idempotent consumers.

**Q2. Data science wants to replay the last 30 days of events, and a fraud team may read the stream later. Does that change your choice?**

Yes. SQS deletes messages once processed and retention is at most 14 days, and SNS doesn't store messages, so neither can replay 30 days. Use Kafka (each team as its own consumer group), or keep SNS + SQS for the operational flows and archive events to S3 for replay. Kafka is the choice when several teams need independent live readers plus history.

**Q3. A worker's processing takes longer than the visibility timeout. What happens? How do you choose the timeout?**

The message becomes visible again and another worker receives it, so it is processed twice, possibly at the same time as the first run. The consumer must be idempotent. Choose a timeout above the worst-case (p99) processing time, not the average. For long jobs, use a modest timeout and extend it with `ChangeMessageVisibility` as a heartbeat. Too short causes duplicates, and too long delays recovery after a crash.

**Q4. A Kafka topic has 6 partitions. (a) 10 consumers join one group. (b) Analytics uses the same `group.id` as email. (c) What are bookmarks keyed by?**

(a) 6 consumers read one partition each and 4 sit idle as standbys. To scale further you need more partitions. (b) The two services become one group, so the partitions are split across both services' consumers and each message goes to only one of them. Email misses some events and analytics misses the others. (c) One bookmark per (group, topic, partition).

**Q5. When would you pick Kafka over SNS + SQS, and what do you give up?**

Pick Kafka for replay, many independent live consumers, per-key ordering at high volume, high throughput, or stream processing. You give up simplicity and low operations effort, built-in retries and DLQ, per-message acknowledgement and visibility timeouts, and flexible consumer scaling (capped by partitions).

---

# 3. At-least-once delivery and idempotency keys

## Notes

### Delivery guarantees

| Guarantee | Meaning | How |
|---|---|---|
| At most once | No duplicates, but messages can be lost | Acknowledge before processing |
| **At least once** | No loss, but duplicates possible | Acknowledge after processing |
| Exactly once | The effect happens once | Not possible from the broker alone for outside side effects. Use at-least-once delivery + idempotent processing. |

### Where duplicates come from

1. A producer retries because the acknowledgement was lost.
2. A consumer crashes after processing but before deleting the message (or before the Kafka offset commit).
3. The visibility timeout expires while the first worker is still processing.
4. The outbox relay publishes, then crashes before marking the row as sent.
5. SNS retries, and Kafka rebalances before an offset was committed.

### Idempotent means doing it twice equals doing it once

| Naturally idempotent | Not idempotent |
|---|---|
| `SET status = 'confirmed'` | `balance = balance - 500` |
| `INSERT ... ON CONFLICT DO NOTHING` | Sending an email |
| Deleting a row by id | Charging a card |

### The idempotency key

A unique ID for the **logical operation**, carried in the message and remembered by the consumer. It comes from the **event's creator** (the outbox row's `event_id`, or `bookingId + eventType`). **Do not use the queue's MessageId**: a producer retry gets a new MessageId, so it wouldn't match.

### Pattern A: dedupe table in the same transaction

```sql
BEGIN;
INSERT INTO processed_events (event_id) VALUES ($1)
ON CONFLICT (event_id) DO NOTHING;
-- 0 rows inserted -> duplicate: COMMIT, acknowledge, stop.
-- otherwise do the database work here, in this same transaction
COMMIT;
```

The dedupe record and the work must be in one transaction. Otherwise a crash between them either loses the work (key recorded, work not done) or repeats it (work done, key not recorded).

### Pattern B: conditional update

```sql
UPDATE bookings SET status = 'confirmed'
WHERE id = $1 AND status = 'pending';   -- 0 rows updated: already done, skip
```

### Pattern C: outside side effects

Use the provider's idempotency key if it has one. If it doesn't, choose a failure mode:

| Order | A crash in between causes |
|---|---|
| Mark sent first, then send | The email is lost |
| Send first, then mark sent | A duplicate email |

For a confirmation email a rare duplicate is the better failure.

### Idempotency keys at the API

The client sends an `Idempotency-Key` header with `POST /bookings`. The server stores key → response for some time (say 24 h). A retry with the same key returns the same response and doesn't create a second booking or charge. The exclusion constraint still prevents a double booking.

### What the brokers give you

- **SQS FIFO deduplication:** within a 5-minute window, only one message with the same deduplication ID is delivered. It removes duplicate **sends** from the producer only. It does not stop consumer reprocessing after a visibility timeout or a crash, and does nothing after 5 minutes.
- **Kafka idempotent producer:** removes duplicates caused by the producer's own retries. **Kafka transactions** give exactly-once inside Kafka only.

### Operational rules

- Process first, then acknowledge.
- Keep dedupe records at least as long as a message can be redelivered (SQS retention is up to 14 days), then clean them up.
- Set the visibility timeout above worst-case processing time.

## Interview questions and model answers

**Q1. A consumer receives the same event twice. Name three ways this can happen.**

(1) The visibility timeout expires while the first worker is still processing, so another worker gets the message. (2) The consumer crashes after processing but before deleting the message (or before the Kafka offset commit). (3) The producer retries because the acknowledgement was lost. Also: the outbox relay publishing twice, SNS retries, and Kafka rebalances.

**Q2. Design an idempotent receipt worker. Where does the key come from, what do you store, and why the same transaction?**

The key is created with the event (the outbox row's `event_id`, or `bookingId + eventType`) and travels in the message. The worker inserts it into a `processed_events` table (primary key `event_id`) with `ON CONFLICT DO NOTHING`. If 0 rows were inserted, it is a duplicate, so it skips and acknowledges. Otherwise it does the work. The key and the work share one transaction, so they succeed or fail together. Otherwise a crash between them loses the work or repeats it.

**Q3. Why not use the SQS MessageId as the idempotency key?**

A producer retry creates a new message with a new MessageId for the same logical event, so the duplicate wouldn't match. The key must be created by the event's creator and stay the same across retries.

**Q4. The email provider has no idempotency support. Mark sent before or after sending?**

After sending. If you mark first and crash before sending, the retry sees "sent" and skips it, so the email is lost. If you send first and crash before marking, you get a duplicate email. For a confirmation, a rare duplicate is better than a lost email. You can narrow the gap with a `sending` state plus a timestamp, or by storing the provider's message ID.

**Q5. (a) A client's `POST /bookings` times out and retries. How is it made safe? (b) Does SQS FIFO deduplication solve consumer duplicates?**

(a) Use an `Idempotency-Key` header. The server stores key → response, and a retry with the same key returns the same response instead of creating a second booking or charge. The exclusion constraint also prevents a double booking. (b) No. FIFO deduplication only removes duplicate sends within a 5-minute window. It doesn't stop a consumer from reprocessing after a visibility timeout or a crash, and it expires after 5 minutes. You still need an idempotent consumer.

---

# 4. Dead-letter queues

## Notes

### The problem: poison messages

A poison message always fails however often you retry it (malformed JSON, a bug on one input, a reference to a deleted row). Without a DLQ it is retried forever. It wastes worker capacity and money (SQS charges per request), floods logs, hides real errors, and on ordered queues it blocks everything behind it.

### How a DLQ works in SQS

1. Set a **redrive policy** on the source queue: the DLQ and a `maxReceiveCount` (say 3).
2. Each time a message is received but not deleted, its receive count goes up.
3. When the count passes `maxReceiveCount`, SQS moves the message to the DLQ.
4. The DLQ must be the same **type** as the source (standard with standard, FIFO with FIFO). The name doesn't have to match.
5. The DLQ is just another queue. Nothing processes it automatically.

### Transient vs permanent errors

| Type | Examples | What to do |
|---|---|---|
| Transient | Timeout, 503, throttling, database briefly unavailable | Retry with exponential backoff (plus jitter) |
| Permanent | Validation failure, missing data, a bug on that input | Send to the DLQ immediately |

### Two ways to add a retry delay in SQS

1. Increase the visibility timeout on each failure with `ChangeMessageVisibility` (for example 30 s, 2 min, 10 min).
2. Send the message to a retry queue, or use a delivery delay (up to 15 minutes), before it comes back.

### `maxReceiveCount`

Too low (1) sends healthy messages to the DLQ after a short outage. Too high wastes capacity on poison messages. A common range is 3 to 5, combined with backoff.

### Operating a DLQ

1. **Alarm** when the DLQ has any message, and on the age of the oldest message. For business events, even one message can be a customer who never got a confirmation.
2. **Log the reason** when the handler fails, with the event ID and message ID. The DLQ keeps only the original body, not the exception.
3. **Fix, then redrive** (move messages back to the source queue). Don't purge.
4. **Set DLQ retention long** (up to 14 days). From general knowledge, the retention clock keeps running from the original enqueue time, so a short DLQ retention can delete messages before you look at them. Verify this for your setup.
5. Redriven messages are processed again, so consumers must be **idempotent**.

A throttling response (429 or similar) from a downstream means it is overloaded. Slow down with backoff and lower concurrency. Adding consumers makes it worse.

### DLQs elsewhere

- **SNS:** a DLQ (an SQS queue) per subscription catches failed deliveries.
- **Lambda with SQS:** use partial batch responses (`ReportBatchItemFailures`) so one bad message doesn't retry the whole batch.
- **FIFO:** a poison message blocks its whole message group until it is moved to the DLQ.
- **Kafka:** no built-in DLQ. Use retry topics and a dead-letter topic:

```
booking-events --fail--> booking-events.retry-1m --fail--> booking-events.retry-10m --fail--> booking-events.dlq
```

The consumer catches the error, publishes the record to the next topic, and commits the offset so the partition keeps moving. Without this, a failing record blocks its partition (head-of-line blocking) and lag grows.

## Interview questions and model answers

**Q1. What is a poison message? What happens without a DLQ in a standard queue and in a FIFO queue?**

A message that always fails however often it is retried. In a standard queue, it is retried over and over: it wastes worker capacity and money, floods logs and hides real errors. In a FIFO queue it also blocks its whole message group, because later messages in that group can't be delivered until it succeeds or moves to the DLQ. Other groups keep flowing.

**Q2. How does SQS decide to move a message to the DLQ, and what must match between the source queue and the DLQ?**

The `maxReceiveCount` in the redrive policy. When a message has been received that many times without being deleted, SQS moves it to the DLQ. The DLQ must be the same type as the source queue (standard with standard, FIFO with FIFO). The names need not match.

**Q3. How do you treat transient and permanent errors? Name two ways to add retry delay in SQS.**

Transient errors (timeouts, 503, throttling) are retried with exponential backoff and jitter. Permanent errors (validation failures, missing data, bugs) go straight to the DLQ, because retries only waste capacity. Two ways to delay: increase the visibility timeout per attempt with `ChangeMessageVisibility`, or send the message to a retry queue or use a delivery delay (up to 15 minutes).

**Q4. How do you make a DLQ useful in production? What makes recovery safe?**

Alarm when it has any message and on the age of the oldest message. Log the error reason with the event ID and message ID, because the DLQ message holds only the body. After the fix, redrive the messages back to the source queue instead of purging, and keep DLQ retention long (up to 14 days). Recovery is safe only if consumers are idempotent, since redriven messages are processed again.

**Q5. How do you implement retries and a DLQ in Kafka? What happens if you don't?**

The consumer catches the failure, publishes the record to a retry topic (for example `retry-1m`, then `retry-10m`) and finally to a `*.dlq` topic, then commits the offset so the partition keeps moving. A separate consumer or tooling reads the DLQ topic for inspection, alerts and redrive. Without it, a failing record blocks its partition (head-of-line blocking) and lag grows behind it.

---

# 5. Ordering

## Notes

### Why it matters and what you actually need

Events `BookingConfirmed` then `BookingCancelled` processed in the wrong order leave a cancelled booking shown as confirmed. You almost never need global order. You need **order per entity** (per booking), so different bookings can run in parallel.

### Where order gets lost

- Standard queues (best-effort ordering only)
- Retries and DLQ redrive (a failed message comes back after later ones)
- Several partitions or message groups (order exists only inside one)
- Parallel consumers or threads working on the same entity
- Several producers sending for the same entity at once
- Visibility timeout expiry or consumer lag causing overlapping processing
- Kafka: changing the partition count, producer retries without the idempotent producer

### SQS FIFO and message groups

- Strict order **within a message group ID**, parallel across groups. Every message needs a group ID.
- While a group's message is in flight, later messages of that group aren't delivered to others. That keeps the order.
- A failing message **blocks its group** until it succeeds or reaches the DLQ.
- **Deduplication ID** (or content-based deduplication) removes duplicate sends within a 5-minute window.
- **Throughput:** by default 300 API calls per second per action, or 3,000 messages per second with batching. **High throughput mode** goes much higher (AWS reports up to 70,000 transactions per second per API action in selected regions, region dependent).
- With several producers sending to the same group, order is arrival order at SQS. For strict order, send an entity's messages from one producer in sequence, or give each producer its own group.

**Choosing the group ID:**

| Group ID | Effect |
|---|---|
| One constant value | Fully serial, no parallelism |
| `bookingId` | Order per booking, high parallelism |
| `providerId` | Order per provider, but a busy provider is a hot group and a bottleneck |
| `userId` | Order per user, parallel across users |

Pick the smallest entity that must stay ordered, with many distinct values.

### Kafka

- Order only within a **partition**. The producer's **key** (say `bookingId`) is hashed to choose the partition, so the same key always lands in the same partition in order.
- One consumer per partition inside a group, so a partition is processed in order. Parallelism = number of partitions.
- **Pitfalls:** hot keys (hot partitions), changing the partition count (keys remap, so order breaks across the change), producer retries without the idempotent producer, a failing record blocking its partition, parallel threads inside a consumer.

### Mapping

| Concept | SQS FIFO | Kafka |
|---|---|---|
| Ordering unit | Message group | Partition |
| What you choose | `MessageGroupId` | Message key and partition count |
| Parallelism | Active groups | Partitions |
| Failing message | Blocks its group | Blocks its partition |

### Designing around ordering

Strict ordering is costly. Put a **version or sequence number** on each event and make the consumer ignore stale ones:

```sql
UPDATE bookings SET status = $newStatus, version = $v
WHERE id = $id AND version < $v;   -- an older event has a smaller version and changes 0 rows
```

This also helps idempotency. Choose it over strict ordering when you need throughput, when a stuck message blocking a group is unacceptable, or when events come from several sources.

## Interview questions and model answers

**Q1. Booking status events must stay in order per booking. How in SQS FIFO? Which MessageGroupId, and what are the consequences of each choice?**

Use `bookingId` as the message group ID. Without order, a cancel could arrive before the create, or a confirmation email could go out for a booking that doesn't exist yet. With `bookingId`, events for one booking are strictly ordered and different bookings run in parallel. With `providerId`, a busy provider becomes a hot group and a bottleneck. With a constant value, everything is serial.

**Q2. Message 3 of group `b-101` keeps failing. What happens to message 4, and to other groups? What is your fix?**

Message 4 of `b-101` is blocked, because FIFO won't deliver later messages of a group until the earlier one succeeds or is moved to the DLQ. Other groups are unaffected. Fix: alarm on it and fix the cause quickly, and set `maxReceiveCount` so a permanently failing message reaches the DLQ and unblocks the group. Note the trade-off: once message 3 is in the DLQ, message 4 will be processed without it, so either redrive it in order after the fix or design the consumer to tolerate it (version numbers, or parking events that arrive before their prerequisite).

**Q3. In Kafka, how do you guarantee order per booking? What breaks if you change the partition count?**

Use `bookingId` as the message key. The key is hashed to choose the partition, so the same key always goes to the same partition in order, and one consumer per partition processes it in order. Parallelism is capped by the partition count. If you change the partition count later, keys map to different partitions, so new events for a booking may land in a different partition from its older events, and order breaks across the change. Choose the count with headroom up front.

**Q4. Name three ways order can still be lost with FIFO or Kafka.**

(1) A poorly chosen group ID or key (events that must be ordered land in different groups or partitions). (2) Retries and DLQ redrive: a failed message returns after later ones. (3) Visibility timeout expiry or lag causing overlapping processing of the same entity. Also: several producers racing on the same entity, parallel threads inside a consumer, Kafka producer retries without the idempotent producer, and changing the partition count.

**Q5. How do you design the consumer to tolerate out-of-order events, and when do you choose that over strict ordering?**

Add a version or sequence number to each event, and apply updates conditionally (`UPDATE ... WHERE version < $v`), so a stale event changes nothing. This also makes the handler idempotent. Choose it over strict ordering when you need throughput, when a stuck message blocking its group or partition is unacceptable, or when events come from several sources.

## Worked example: events arrive out of order

**Scenario.** A booking's events are `Created` (v1), `Confirmed` (v2) and `Cancelled` (v3). On a standard queue, `Cancelled` arrives first, then `Confirmed`, then `Created`. Strict ordering from the broker isn't available. The booking must end up **cancelled**, and you must never cancel something that was never created.

### Where does the version come from?

The **producer** assigns it, from the booking's own counter, incremented in the **same transaction** as the state change and written to the outbox. So Created = 1, Confirmed = 2, Cancelled = 3. Don't use timestamps (clock skew) or the queue's message ID.

### Why the plain conditional update is not enough

```sql
UPDATE bookings SET status = $status, version = $v
WHERE id = $id AND version < $v;
```

This is safe **only if the row already exists** (for example the API creates the booking synchronously at version 1). If a consumer builds its own copy of the booking from events and the row doesn't exist yet, the update affects 0 rows and the early event is silently lost. In the scenario above, `Cancelled` and `Confirmed` would both be lost, `Created` would be inserted last, and the final state would be **created, which is wrong**.

### The three cases

| Events are... | Use |
|---|---|
| Independent notifications (email, invoice, analytics) | No ordering needed, just idempotency. An invoice arriving before the confirmation is cosmetic. |
| State transitions where each step depends on the last (created, confirmed, cancelled) | **Strict sequence**: FIFO group or Kafka key as the main mechanism, plus the version check as a safety net, with gaps retried |
| Overwrites where only the final state matters | **Highest version wins** (upsert) |

### Design A: highest version wins (upsert)

Use when each event overwrites state and only the final state matters.

```sql
INSERT INTO booking_view (id, status, version)
VALUES ($id, $status, $v)
ON CONFLICT (id) DO UPDATE
SET status = EXCLUDED.status, version = EXCLUDED.version
WHERE booking_view.version < EXCLUDED.version;
```

| Step | Event | Check | Result |
|---|---|---|---|
| 1 | `Cancelled` v3 | No row, so insert | status = cancelled, version = 3 |
| 2 | `Confirmed` v2 | `3 < 2` is false | Ignored and acknowledged (no error, no DLQ) |
| 3 | `Created` v1 | `3 < 1` is false | Ignored and acknowledged |

Final state: **cancelled**. A row can briefly exist as cancelled before the creation event is seen. If other fields (provider, time) arrive only with `Created`, that event must **fill in those fields without changing status or version**.

### Design B: strict sequence

Use when steps must not be skipped, so a booking can't be cancelled before it exists.

- Apply an event only if `event.version = current_version + 1` (the current version is 0 if no row exists).
- Otherwise it is a **gap**. Don't apply it and don't acknowledge it. **Retry it later with backoff** for a bounded time.
- `Cancelled` v3 arrives at version 0, so it waits. `Created` v1 applies, then `Confirmed` v2, then the retried `Cancelled` v3 applies. No invalid transition ever happens.
- **A gap is not a DLQ case at first.** The event is early, not broken. Only a gap that never closes (an event was truly lost) goes to the DLQ, with an alarm.
- **A delay is not an ordering guarantee.** Waiting a few seconds only shrinks the window. The version check is what enforces order.
- Costs: events wait, and a lost event holds up everything after it, so you need a timeout and an alarm.

### Combining with the broker

Use **FIFO with `bookingId` as the group** (or a Kafka key) as the main ordering mechanism, and keep the version check as a safety net. DLQ redrive and retries can still reorder messages even on FIFO.

### Which fits the booking app

The API creates the booking row **synchronously**, so email and receipt workers see an existing row at version 1 or higher, and the plain conditional update is safe for them. A consumer that builds its own table from events uses the upsert (A), or B if the transitions are strict. Whichever you choose, the receipt worker should also check the booking's current status before acting, so it doesn't send "confirmed" for a cancelled booking.

### Interview question and model answer

**Follow-up. Events arrive out of order: `Cancelled` (v3) before `Confirmed` (v2), on a standard queue. How do you make sure the booking ends up cancelled, and never cancel a booking that was never created?**

The producer assigns each event a version from the booking's own counter, in the same transaction as the state change. If only the final state matters, the consumer upserts with `WHERE existing.version < incoming.version`, so `Cancelled` v3 applies and the stale `Confirmed` v2 and `Created` v1 are ignored and acknowledged. If transitions must not be skipped, the consumer applies an event only when `version = current + 1` and retries early events with backoff (bounded), sending a gap that never closes to the DLQ with an alarm. A delay doesn't guarantee order. For strict order, use a FIFO group or Kafka key on `bookingId` as the main mechanism, with the version check as a safety net. Independent notifications (email, invoice, analytics) need no ordering, only idempotency.

---

# 6. Cheat sheet

- A queue **decouples** services and **absorbs spikes**. Keep the user-facing write synchronous and push only side effects async.
- **Outbox** fixes the dual-write problem (save the booking and the event in one transaction). It causes duplicates, which **idempotent consumers** handle.
- **SQS** = work queue. **SNS** = fan-out. **Kafka** = replayable log. The common combination is **SNS to SQS**.
- Kafka: one partition has one consumer per group, groups are independent, a bookmark exists per (group, topic, partition), and parallelism is capped by partitions.
- **At-least-once + idempotency key = effectively once.** The key comes from the event, not the queue's MessageId. Record it in the same transaction as the work.
- Set the visibility timeout above worst-case processing time.
- **DLQ:** set `maxReceiveCount`, alarm on any message, log the reason, fix then redrive, set retention long. Retry transient errors with backoff and send permanent errors straight to the DLQ.
- **Ordering is per key:** FIFO message group or Kafka partition. Pick a key with many distinct values. A failing message blocks its group or partition. Prefer version numbers when strict order is too costly.
- **Out-of-order events:** independent notifications need no ordering. State transitions need strict sequence (FIFO or Kafka key plus a version check, gaps retried with backoff, DLQ only for a gap that never closes). Overwrite-only state can use highest-version-wins. A delay is never an ordering guarantee.

---

# 7. Sources

- AWS docs, SQS message quotas: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html
- AWS docs, SQS FIFO key terms and deduplication: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-key-terms.html
- AWS docs, SQS FIFO delivery logic: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-understanding-logic.html
- AWS news, FIFO throughput increase and DLQ redrive: https://aws.amazon.com/blogs/aws/announcing-throughput-increase-and-dead-letter-queue-redrive-support-for-amazon-sqs-fifo-queues
- AWS SQS features page: https://aws.amazon.com/sqs/features/