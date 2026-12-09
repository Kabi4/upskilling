# Databases: Indexing, Transactions, and a Booking System Design

Study notes from a Q&A session. Examples use Postgres syntax.

---

# Part 1: Indexing

## 1.1 What an index is

An index is a sorted lookup structure on a table, like the index at the back of a book.

- Without an index, the database scans every row (a sequential scan).
- With an index, it jumps straight to the matching rows.
- The cost: every `INSERT`, `UPDATE` and `DELETE` must also update every index on the table, and each index takes disk space.

You create an index **on a table, on specific columns**. Your real queries decide which columns.

**Rule:** index the columns your hot queries use in `WHERE`, `JOIN ON` and `ORDER BY`. Nothing else.

## 1.2 Running example

```sql
users        (id, email, name, country, created_at)
orders       (id, user_id, status, total, created_at)
order_items  (id, order_id, product_id, qty)
```

## 1.3 Index types and when to use each

| Case | Index type | Example |
|---|---|---|
| Look up by one column | General (single-column) | `CREATE INDEX ON users (email)` |
| Value must be unique | Unique | `CREATE UNIQUE INDEX ON users (email)` |
| Join on a foreign key | Index the foreign key column | `CREATE INDEX ON orders (user_id)` |
| Filter on one column, sort by another | Composite (filter column first, sort column second) | `(user_id, created_at)` |
| Only a small slice of rows is queried | Partial | `ON orders (created_at) WHERE status = 'pending'` |
| Query filters on a function of a column | Expression | `ON users (LOWER(email))` |
| Query needs only a few columns | Covering (extra columns stored in the index) | `ON orders (user_id) INCLUDE (total)` |

### Join example

```sql
SELECT u.name, o.total
FROM users u
JOIN orders o ON o.user_id = u.id
WHERE u.country = 'IN';
```

Index the column on the "many" side: `orders.user_id`. Primary keys (`users.id`) are indexed automatically. Postgres does **not** auto-index foreign keys.

### Composite index: column order matters

```sql
-- Query: latest 20 orders of a user
SELECT * FROM orders WHERE user_id = 42 ORDER BY created_at DESC LIMIT 20;

CREATE INDEX idx_orders_user_created ON orders (user_id, created_at);
```

| Query | Uses `(user_id, created_at)`? |
|---|---|
| `WHERE user_id = 42` | Yes |
| `WHERE user_id = 42 ORDER BY created_at` | Yes (best case) |
| `WHERE created_at > '2026-01-01'` only | No |

Think of a phone book sorted by last name, then first name. It is easy to find "Singh", hard to find everyone named "Rahul". A separate index on `(user_id)` alone is unnecessary if `(user_id, created_at)` exists.

### Partial vs covering (easy to mix up)

- **Partial index:** which **rows** are in the index. Example: only rows where `country = 'IN'`.
- **Covering index:** which **columns** are in the index. Example: `total` is stored in the index so the query never visits the table.

### Expression index

A normal index on `email` is **not** used by `WHERE LOWER(email) = 'a@b.com'`. Index the expression itself: `CREATE INDEX ON users (LOWER(email))`.

## 1.4 When NOT to index

| Situation | Why |
|---|---|
| Column is only displayed (`users.name` in `SELECT` only) | Nothing filters or sorts on it |
| Very few distinct values (0, 1, 2, 3 or true/false) | The index barely narrows anything. The database often scans the table anyway. |
| Tiny table (hundreds of rows) | A full scan is already instant |
| Report that runs once a month | Not worth slowing every write |
| Log table with constant inserts and rare reads | Writes pay the cost all day |

**Exception for few distinct values:** if the values are unevenly spread (99% are `1`, 0.1% are `3`), a **partial index** on the rare value helps:

```sql
CREATE INDEX idx_orders_status3 ON orders (created_at) WHERE status = 3;
```

**Rule of thumb:** an index helps when the query narrows the table to a small fraction of rows (roughly under 5-10%).

## 1.5 Why "only index queries you actually run"

With 8 indexes on a table, one `INSERT` does about 9 writes (the table plus 8 indexes). Unused indexes still cost you on every write and give nothing back.

## 1.6 How to find what you need

1. Find slow or frequent queries: `pg_stat_statements` (Postgres) or the slow query log (MySQL).
2. Run `EXPLAIN ANALYZE`. `Seq Scan` on a big table means a missing index. `Index Scan` means one is used.
3. Add one index, run `EXPLAIN ANALYZE` again, and confirm it is used and faster.
4. Every few months, drop unused indexes:
   ```sql
   SELECT indexrelname FROM pg_stat_user_indexes WHERE idx_scan = 0;
   ```

**Production risk:** on a large table, build indexes with `CREATE INDEX CONCURRENTLY` (Postgres). A plain `CREATE INDEX` blocks writes while it builds.

---

# Part 2: Transactions and Isolation Levels

## 2.1 Transactions and ACID

A transaction groups steps into one unit: all happen, or none happen.

```sql
BEGIN;
UPDATE wallets SET balance = balance - 500 WHERE user_id = 1;
INSERT INTO bookings (provider_id, user_id, slot_start) VALUES (7, 1, '10:00');
COMMIT;
```

If the server crashes between the two steps, everything rolls back.

- **Atomic:** all or nothing.
- **Consistent:** rules (constraints) always hold.
- **Isolated:** concurrent transactions don't corrupt each other (controlled by the isolation level).
- **Durable:** after `COMMIT`, data survives a crash.

## 2.2 The three isolation problems

Example app: a clinic booking app. A user has ₹1000 in a wallet.

| Problem | Meaning | What happens in the app |
|---|---|---|
| **Dirty read** | You read data another transaction has not committed | Tab A deducts ₹500 (uncommitted). Tab B reads 500 and rejects a ₹800 purchase. Tab A rolls back. Balance was really 1000. |
| **Non-repeatable read** | Same row, read twice, different values | You read 1000. A refund commits, balance becomes 1500. You read again and get 1500. |
| **Phantom** | Same range query, new rows appear | "Bookings today for Dr. Rao" returns 4, then 5 after someone commits. |

## 2.3 The isolation levels

| Level | Prevents | Still allows (per SQL standard) |
|---|---|---|
| Read Uncommitted | nothing | dirty reads |
| **Read Committed** (Postgres default) | dirty reads | non-repeatable reads, phantoms |
| **Repeatable Read** (MySQL default) | + non-repeatable reads | phantoms |
| **Serializable** | everything | nothing, but a transaction can fail and must be retried |

Real databases differ from the standard. Postgres Repeatable Read also blocks phantoms for ordinary reads, and Postgres never allows dirty reads. The booking race below still happens at that level, because the cause is different.

## 2.4 Problems in practice, and solutions

### Dirty read

**Solution:** use Read Committed or higher. Almost nobody uses Read Uncommitted for real work.

### Non-repeatable read: the lost update

The app does the math itself:

| Step | Your transaction | Refund transaction |
|---|---|---|
| 1 | reads balance = 1000 | |
| 2 | | refund commits, balance = 1500 |
| 3 | app computes 1000 - 500 = 500 | |
| 4 | `UPDATE ... SET balance = 500` | |

Final balance is 500. It should be 1000. The refund was silently overwritten.

**Solutions:**

1. Let the database do the math (best):
   ```sql
   UPDATE wallets SET balance = balance - 500
   WHERE user_id = 1 AND balance >= 500;
   ```
   If 0 rows updated, the balance was too low.
2. `SELECT ... FOR UPDATE` to lock the row.
3. Repeatable Read, then retry on a serialization error.

Non-repeatable reads only hurt when you **read a value, then decide or write based on it**. For simple reads, Read Committed is fine.

### Phantom (report version)

Two queries in one transaction disagree. **Solution:** Repeatable Read (a stable snapshot in Postgres; gap locks in MySQL InnoDB).

### Phantom (decision version)

Rule: a doctor can have at most 5 bookings per day.

| Step | Asha | Ravi |
|---|---|---|
| 1 | counts, gets 4 | counts, gets 4 |
| 2 | inserts (now 5) | inserts (now 6) |

The rule is broken. Repeatable Read does not fix this in Postgres, because each snapshot honestly said 4.

**Solutions:**

1. Atomic counter:
   ```sql
   UPDATE doctors SET bookings_today = bookings_today + 1
   WHERE id = 7 AND bookings_today < 5;
   ```
2. Lock the doctor row first with `SELECT ... FOR UPDATE`.
3. Serializable + retry.

### Summary

| Problem | Solution |
|---|---|
| Dirty read | Read Committed or higher |
| Non-repeatable read (lost update) | Atomic update, `FOR UPDATE`, or Repeatable Read |
| Phantom (report) | Repeatable Read |
| Phantom (decision) | Atomic counter, lock parent row, constraint, or Serializable + retry |

**Pattern:** whenever you read, then decide, then write, there is a gap where another transaction can change things. Close the gap by making the database do the check and the write in one step, or by locking what you read.

## 2.5 The double-booking race

Two users both check that the 10:00 slot is free, then both insert a booking. Both inserts succeed.

Raising the isolation level does not help: when each user checked, no conflicting row existed, so there was nothing to lock or detect. The flaw is "check, then insert" as two separate steps.

### Fixes, simplest first

1. **Unique constraint** (best default for fixed slots):
   ```sql
   ALTER TABLE bookings ADD CONSTRAINT uniq_slot UNIQUE (provider_id, slot_start);
   ```
   The second insert fails. Return "slot taken."
2. **`SELECT ... FOR UPDATE`:** lock the slot row. Only works if slots exist as rows.
3. **Version column (optimistic):**
   ```sql
   UPDATE slots SET booked_by = 1, version = version + 1 WHERE id = 55 AND version = 3;
   ```
   0 rows changed means someone else got there first.
4. **Serializable + retry:** the database fails one of the conflicting transactions. Your code retries.
5. **Exclusion constraint** (appointments of different lengths):
   ```sql
   CREATE EXTENSION IF NOT EXISTS btree_gist;
   ALTER TABLE bookings ADD CONSTRAINT no_overlap
   EXCLUDE USING gist (provider_id WITH =, tstzrange(start_time, end_time) WITH &&);
   ```
   A unique constraint misses overlaps like 10:00-11:00 and 10:30-11:30. The exclusion constraint (`&&` means "overlaps") catches them.

| Situation | Use |
|---|---|
| Fixed slots, exact start time | Unique constraint |
| Slots are existing rows | `FOR UPDATE` or version column |
| Variable-length bookings | Exclusion constraint |
| Complex rules across many tables | Serializable + retry |

## 2.6 Preference order for protecting data

"Let the database do the math" is the principle. The atomic update is the technique. They are the same thing.

1. **Constraint** (unique, exclusion, `CHECK`): the database refuses bad data.
2. **Atomic update:** check and write in one statement.
3. **`SELECT ... FOR UPDATE`:** when you need multi-step logic between the read and the write.
4. **Version column:** conflicts are rare, no locks held.
5. **Serializable + retry:** rules spanning many rows or tables.

| Conflicts are... | Better choice |
|---|---|
| Common (many people fight for one row) | Locking, so people queue instead of failing and retrying |
| Rare | Optimistic (version column) |

**Risks of locking:**

- Other transactions wait, so keep the transaction short.
- Deadlocks: always lock rows in the same order (for example, by id).
- Never call external services (payment gateway, email) while holding a lock.

---

# Part 3: System Design Walkthrough: Multi-Tenant Booking App

App: tenants, providers, users, slots, bookings. Each section shows the question, a summary of the answer given, and the refined answer.

## Q1. Requirements: what must be strongly consistent?

**Answer given:** slots and bookings must be strongly consistent (no two people can hold the same slot). User, provider and tenant profile data can lag.

**Refined answer:**

- Strong consistency matters on the **write path**. The slot list shown while browsing can be slightly stale (replica or cache), as long as the booking attempt is checked and written on the primary. A stale "free" slot just ends in "slot taken."
- You do not delete or fix a wrong booking afterward. A constraint on the primary stops the second booking from being created.
- Not all profile-type data can lag: tenant suspended status, provider deactivation and permissions must be fresh. Wallet and payment data is strongly consistent.
- Lag is fine for: search results, analytics, reports, notification logs, audit events.

## Q2. Estimates: read-heavy or write-heavy?

**Concepts:** read-heavy is many reads per write (a blog). Write-heavy is constant writes (stock prices). A 5:1 read-to-write split is only moderately read-heavy. Real read-heavy systems are 50:1 or more.

**Assumptions used (not measured numbers):** 100k users per day, 20 slot pages browsed each, 1 in 20 users books.

| Item | Calculation | Result |
|---|---|---|
| Reads per day | 100k x 20 | 2M |
| Bookings per day | 100k / 20 | 5k |
| Read:write ratio | 2M / 5k | about 400:1 |
| Average reads per second | 2M / 86,400 | about 23/s |
| Peak reads per second (3x) | | about 70/s |
| Average writes per second | 5k / 86,400 | about 0.06/s (peak maybe 1-2/s) |

**Conclusion:** the app is read-heavy. The load is tiny, so one Aurora Postgres instance handles it. Replicas and a cache are about growth and latency.

| Replica or cache is fine | Must use the primary |
|---|---|
| Slot list while browsing | The check inside the booking transaction |
| Provider and tenant profiles | Wallet balance |
| Search and reports | "My bookings" right after booking (avoid replica lag) |
| | Tenant or provider active status at booking time |

Note: "atomic counter" is a write technique. Reads that must be fresh go to the primary.

## Q3. Data model and indexes

| Table | Key columns |
|---|---|
| tenants | id, name, is_active, fee |
| providers | id, tenant_id, name, is_active |
| users | id, tenant_id, email, name |
| slots | id, tenant_id, provider_id, start_time, end_time, status (open/booked) |
| bookings | id, tenant_id, slot_id, provider_id, user_id, start_time, status |

`tenant_id` goes on every table and usually leads the index.

| Query | Index |
|---|---|
| Open slots for a provider on a day | `slots (tenant_id, provider_id, start_time) WHERE status = 'open'` (partial) |
| A user's upcoming bookings | `bookings (tenant_id, user_id, start_time)` |
| A provider's schedule for a day | `bookings (tenant_id, provider_id, start_time)` |
| Login by email | `UNIQUE users (tenant_id, email)` |
| Prevent double booking | `UNIQUE bookings (provider_id, start_time)`, or an exclusion constraint |

Notes:

- Primary keys are indexed automatically.
- Do not index `slots.booked_by` if no query searches slots by user.
- "Secondary key" is DynamoDB wording. In Postgres these are separate indexes.
- One `start_time` timestamp is enough. "Sunday" is a range: `start_time >= Sunday 00:00 AND start_time < Monday 00:00`.

## Q4. Database choice

**Aurora Postgres for the core data**, because the data is highly relational (slots to providers to tenants, bookings to users and slots). Joins, foreign keys, transactions and constraints all live in one place.

**Providers stay in Postgres.** They sit in the middle of the relationships (`slots.provider_id`, `bookings.provider_id`, the overlap constraint). Table size is not the test. Whether the table is joined and constrained against others is the test.

**DynamoDB for audit and notification logs:** a good candidate. They are append-only, write-heavy and read by key. Example key design: partition key `tenant_id#user_id`, sort key `timestamp`, plus a TTL to expire old events.

**Downsides of two databases:**

1. No joins across them. Reports need two queries stitched in code.
2. No shared transaction. A booking in Postgres and an audit event in DynamoDB cannot be written atomically (the "dual write" problem). A common fix is the **outbox pattern**: write the event to an outbox table in the same Postgres transaction, and a worker copies it to DynamoDB.
3. More to run: backups, monitoring, access control and skills.

At the estimated scale, an append-only audit table in Postgres would also work and be simpler.

## Q5. Deep dive: double booking

**Answer given:** Serializable + retry, because the data is sensitive. The second user sees an error handled by the frontend ("slot taken, pick another").

**Refined answer:**

- Preferred fix: an **exclusion constraint** (it covers fixed slots and variable lengths). It is simpler, faster, needs no retry loop, and cannot be bypassed by buggy code.
- Version column and Serializable both make the loser fail. "Optimistic has a higher chance of failure" is not a real difference.
- Serializable can fail transactions that did not truly conflict, causing extra retries under load. It only protects you if every code path touching bookings uses it.
- Handle two different errors:

| Database error | Meaning | What your code does |
|---|---|---|
| Serialization failure (40001) | Conflict detected, nothing is actually wrong | Retry the transaction (limit to 2-3 times) |
| Unique or exclusion violation (23505, 23P01) | The slot really is taken | Do not retry. Return HTTP 409 "slot taken" |

- Different lengths: a unique constraint on `(provider_id, start_time)` does not catch overlaps. Use the exclusion constraint.
- Serializable still earns its place for rules spanning several tables, such as "deduct wallet and create booking, and never allow overlap" in one transaction.

## Q6. Trade-offs and sharding

**Answer given:** shard when a tenant is very heavy and affects others. Sharding is only worth it at millions of users and high revenue. After sharding, resharding is hard, and cross-tenant reports, joins and transactions are lost.

**Refined answer:**

**Signs you need to shard**

- The write load saturates the primary's CPU or IOPS even after scaling up. Reads scale easily with replicas, but writes go to one primary.
- Storage or connection limits are approaching.
- Maintenance (vacuum, index builds, migrations) takes too long on huge tables.
- One tenant's load hurts other tenants (noisy neighbor).

**Try cheaper options first:** bigger instance, read replicas, cache, connection pooling (RDS Proxy or PgBouncer), better indexes, table partitioning (for example by time), archiving old bookings, per-tenant rate limits.

**Shard key: `tenant_id`.** Almost every query, join and constraint stays inside one tenant, so the double-booking constraint, joins and transactions stay local to one shard. A lookup table maps tenant to shard, so a giant tenant can move to its own shard. Sharding by `user_id` or `slot_id` would scatter one provider's bookings across shards and break the overlap constraint.

**What breaks**

- Cross-tenant reports. Fix by copying data to an analytics store or warehouse.
- Joins and transactions across shards.
- Global uniqueness (for example an email unique across all tenants).
- Resharding is painful. Create many small logical shards up front so you move whole shards later.
- More operations work: migrations, backups and monitoring per shard.

## Whole design in one table

| Topic | Decision |
|---|---|
| Consistency | Booking write path strongly consistent on the primary. Browsing, search and analytics can lag. |
| Load | Read-heavy (about 400:1 on assumed numbers). Replicas and cache for browsing, primary for the booking check. |
| Model | tenants, providers, users, slots, bookings with `tenant_id` everywhere. Indexes match real queries. |
| Database | Aurora Postgres for the core. DynamoDB optional for audit and notification logs, via the outbox pattern. |
| Double booking | Exclusion constraint, with 409 "slot taken" on violation. Serializable only for multi-table rules. |
| Scaling | Tune, replicate and partition first. Shard by `tenant_id` only when writes outgrow one primary. |

---

# Quick-recall cheat sheet

- Index columns used in `WHERE`, `JOIN ON`, `ORDER BY` on hot queries. Skip display-only columns and low-variety columns.
- Composite index: filter column first, sort column second.
- Partial index = which rows. Covering index = which columns.
- Let the database do the math in one statement (atomic update). Do not read, compute in the app, and write back.
- Constraints beat application checks. Code checks can race. Constraints cannot.
- Locking is for multi-step logic between read and write. Keep transactions short and lock in a consistent order.
- Serialization failure: retry. Unique or exclusion violation: return 409, do not retry.
- Shard late, by `tenant_id`, after cheaper options are exhausted.
