# Caching, Load Balancing and Failure Handling: Booking App

Follow-up to `databases.md`. Same app: tenants, providers, users, slots, bookings on Aurora Postgres. Stack: React frontend, NestJS on ECS behind an ALB, Redis for caching.

Estimate numbers below are **assumptions** (100k users per day, 20 slot pages each, 1 in 20 books), not measured values.

---

## Q1. What goes where

| Data | Where | Why |
|---|---|---|
| React bundle, provider photos | **CDN** | Static, same for every user. Edge caching is ideal. |
| Provider profiles, slot lists | **Redis** | Read constantly, and a few seconds stale is fine. |
| Booking confirmation | **Database only** | Must never be stale. A cached "not booked yet" would mislead the user. |
| Wallet balance, "my bookings" | **Database only** (private, must be exact) | Private per-user data does not belong in a shared layer. |

**Rule of thumb:** the more people share the data and the more a stale value is harmless, the closer to the user it sits (CDN, then Redis). The more the data is private or must be exact, the closer to the database it stays.

**CDN freshness:**

- Give the React bundle hashed filenames (`app.3f9a2c.js`) so a deploy never serves old JS.
- Give provider photos a long cache time and change the URL when the photo changes.

**Slip to remember:** the first answer put profiles and slot lists in the database and booking confirmations in Redis. It was the other way round.

---

## Q2. Estimate with a 90% cache hit rate

Base numbers: 2M reads per day, about 23 per second on average, about 70 per second at peak.

| Item | Without cache | With 90% hit rate |
|---|---|---|
| Reads per day to the database | 2M | about 200k |
| Average per second to the database | 23 | about 2.3 |
| Peak per second to the database | 70 | **7** |
| Redis load (the other 90%) | | about 21/s average, 63/s peak |

**Notes:**

- 20M reads per day would be about 230 per second, not 23. Check the zeros.
- Only cacheable reads get the 90%. Writes and private reads (wallet, "my bookings") still go straight to the database.
- At this size the database load is trivial either way. The cache and replicas are for latency and growth, not capacity.

---

## Q3. Load balancer: ALB in front of NestJS on ECS, across two AZs

**What the ALB sees:** only the HTTP status code (200 means healthy). It does not read the JSON body.

**What `/health` should do:**

- Return 200 fast (under a second), with no login required.
- Prove only that this app process is alive and can serve requests.

**What it should NOT do: call the database or Redis.**
If `/health` queries the database, a short database hiccup makes every task fail its check. The ALB then removes all targets, so the whole app goes down even though only one dependency had a problem. Restarting healthy app servers does not fix a database anyway.

| Endpoint | Checks | Used by |
|---|---|---|
| `/health` (shallow) | Process is up | ALB and ECS health check |
| `/ready` (optional, deeper) | Can reach DB and Redis | Deploy checks and monitoring alerts only, not the ALB |

**Settings:**

- Interval about 10-15 s, unhealthy threshold 2-3 failures, healthy threshold 2.
- Run at least one task in each of the two availability zones, so losing a zone keeps the app up.

(Related: plain round robin ignores request cost and server size. If it becomes a problem, use least outstanding requests or weighted routing.)

---

## Q4. Cache design for slot lists

| Part | Decision | Reason |
|---|---|---|
| Key | `slots:{tenantId}:{providerId}:{date}` | Per provider per day. Without the date, one key holds every day and each booking rebuilds all of it. Tenant added for safety. |
| TTL | 30-60 s **with jitter** (a random few seconds) | TTL is the maximum staleness you accept, not tied to clock minutes. Jitter stops many keys expiring together. |
| Pattern | **Cache-aside** | Read cache; on a miss read the database and store with a TTL. Write-through suits one simple value, not a per-day list. |
| On booking | **Delete the key** (and on cancellation too) | Simpler than updating the list, and cannot leave a half-updated list. |
| Order | **Database commit first, then delete the key** | See below. |

**Why database first, then delete:**

- If you delete the cache before the commit, a reader can refill it with the old data in between, and it stays stale until the TTL.
- If the cache delete fails after a successful commit, the booking is still safe. Log and retry it, and let the TTL clean up.
- Never fail the booking over a cache error.

**Why stale slots are acceptable:** the database constraint is the safety net. A stale "free" slot just ends in "slot taken" (HTTP 409), never a double booking. The real cost of staleness is a booked slot still looking free (a wasted click) or a freed slot still looking taken (a lost booking) for up to the TTL.

---

## Q5. Deep dive: stampede at 9 am

A popular provider's key expires and 500 requests miss the cache at the same moment.

| Option | Verdict |
|---|---|
| TTL jitter | Does not help. Jitter spreads out many keys expiring together. This is one hot key. |
| Pre-warm at 8:59 | Does not help for long. The key expires again every minute, so the stampede returns. It only covers one known moment. |
| Lock (single-flight) | Needed, but plain waiting makes 499 requests queue. |
| **Serve stale while one request refreshes** | **Pick this.** |

**How it works (the lock is inside it):**

1. Store the value with a **soft TTL** (say 30 s) and a longer **hard TTL** (say 5 min).
2. After the soft TTL, the first request takes a short lock (`SET key NX EX 5`) and refreshes from the database.
3. The other 499 requests immediately return the old value. Nobody waits.

**Edge case:** if there is no stale value at all (first request ever, or the key was evicted), one request rebuilds it while the others wait 50-100 ms and retry, or fall back to the database with a limit on concurrent queries.

### Code: soft TTL + one refresher (NestJS + ioredis, TypeScript)

How it works:

1. The cached value is `{ data, softExpiresAt }`. Redis also holds a longer **hard TTL** (5 min) as the safety net.
2. Fresh (before the soft expiry): return it.
3. Soft-expired: one request wins `SET lock:{key} <token> NX EX 5` and refreshes from the database in the background. Everyone else returns the old value immediately, so nobody waits.
4. No value at all (cold start, or deleted after a booking): the winner rebuilds. Others poll Redis for about 500 ms, then fall back to the database. This never hangs.
5. Redis error: load from the database (fail open).
6. The lock is released when the refresh finishes (compare-and-delete with a Lua script, so you never delete someone else's lock). It also expires on its own after 5 s if the refresher crashes.

```ts
import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

type Entry<T> = { data: T; softExpiresAt: number };

const SOFT_TTL_MS = 30_000; // after this, one request refreshes; others get the stale value
const HARD_TTL_S = 300;     // Redis deletes the key after this (the safety net)
const LOCK_TTL_S = 5;       // lock auto-expires, so a crashed refresher can't block forever
const COLD_WAIT_MS = 50;
const COLD_WAIT_TRIES = 10; // wait up to ~500 ms, then fall back to the DB

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const withJitter = (ms: number) => ms + Math.floor(Math.random() * ms * 0.1); // +0-10%

export const slotsKey = (tenantId: string, providerId: string, date: string) =>
  `slots:${tenantId}:${providerId}:${date}`;

const lockKey = (key: string) => `lock:${key}`;

// SET NX EX: only one caller gets a token. The lock also auto-expires, so a crashed
// refresher can't block the key forever.
async function tryLock(redis: Redis, key: string): Promise<string | null> {
  const token = randomUUID();
  return (await redis.set(lockKey(key), token, 'EX', LOCK_TTL_S, 'NX')) === 'OK' ? token : null;
}

// Only delete the lock if it is still ours (it may have expired and been taken by someone else).
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
async function unlock(redis: Redis, key: string, token: string): Promise<void> {
  try { await redis.eval(RELEASE, 1, lockKey(key), token); } catch { /* lock expires by itself */ }
}

async function refresh<T>(redis: Redis, key: string, load: () => Promise<T>, token: string): Promise<T> {
  try {
    const data = await load(); // the only place that hits the database
    const entry: Entry<T> = { data, softExpiresAt: Date.now() + withJitter(SOFT_TTL_MS) };
    await redis.set(key, JSON.stringify(entry), 'EX', HARD_TTL_S);
    return data;
  } finally {
    await unlock(redis, key, token); // release even if the DB call failed
  }
}

export async function getSlots<T>(redis: Redis, key: string, load: () => Promise<T>): Promise<T> {
  let raw: string | null;
  try {
    raw = await redis.get(key);
  } catch {
    return load(); // Redis down: fail open to the database
  }

  if (raw) {
    const entry = JSON.parse(raw) as Entry<T>;
    if (Date.now() < entry.softExpiresAt) return entry.data; // fresh

    // Soft-expired: one request refreshes in the background, everyone returns stale now.
    const token = await tryLock(redis, key);
    if (token) {
      void refresh(redis, key, load, token).catch((err) => console.error('slot refresh failed', err));
    }
    return entry.data;
  }

  // Cold (no value at all): one request rebuilds, the others wait briefly.
  const token = await tryLock(redis, key);
  if (token) return refresh(redis, key, load, token);
  for (let i = 0; i < COLD_WAIT_TRIES; i++) {
    await sleep(COLD_WAIT_MS);
    const r = await redis.get(key);
    if (r) return (JSON.parse(r) as Entry<T>).data;
  }
  return load(); // never hang: last resort straight to the database
}

// Call AFTER the booking transaction commits (and after a cancellation).
export async function invalidateSlots(redis: Redis, key: string): Promise<void> {
  try {
    await redis.del(key);
  } catch (err) {
    console.error('cache delete failed; TTL will clean up', err); // never fail the booking
  }
}
```

Tested (mock Redis via `ioredis-mock`, not a real Redis server):

- 500 concurrent cold requests make 1 database call.
- A fresh hit makes 0 database calls.
- 500 concurrent requests after the soft expiry all get the stale value in a few milliseconds, with 1 background refresh.
- After a booking invalidation, the next read rebuilds from the database.
- If Redis throws, the read falls back to the database.

Bug the test caught: without releasing the lock, a rebuild right after a booking could not take the lock, so every request fell back to the database. Always release the lock when the refresh finishes.

Still to do before production: test against a real Redis, and add a circuit breaker so a dead Redis fails fast instead of waiting on timeouts.

---

## Q6. Trade-offs

### Stale slots are acceptable

The cache may show a slot as free, but the unique or exclusion constraint still rejects the second booking. The database is the source of truth.

### If Redis goes down, can the database handle all reads?

**Today: yes.** 70 reads per second at peak is tiny for Aurora. Even with no cache, it holds.

**As traffic grows, protect the database so a Redis outage does not become a database outage.**

| Protection | What it does |
|---|---|
| Redis high availability (Multi-AZ with automatic failover) | Makes an outage less likely. Good first step. |
| Short timeouts and a circuit breaker on Redis calls | Fail fast to the database instead of every request waiting on a dead Redis. |
| Route fallback reads to read replicas | The primary keeps handling writes. |
| Small in-process cache (5-10 s) in each app server | A second layer that absorbs the worst of a Redis outage. |
| Limit concurrent database queries (bulkhead) and shed load | Return a slightly stale or "busy, retry" response instead of overloading the database. |
| Connection pooling (RDS Proxy or PgBouncer) | Connection count often breaks before CPU does. |
| Warm the hottest keys gradually after Redis recovers | Avoids a second stampede from a cold cache. |

**On "just autoscale the database":** it helps, but it is slow. Adding an Aurora read replica takes minutes, and the writer cannot scale out at all. Serverless v2 capacity scales faster, but still not instantly. Autoscaling is a backup, not the first defence. Fail fast, shed load and cache locally first.

---

## Quick-recall cheat sheet

- CDN for shared static files, Redis for shared data that can be a few seconds stale, database only for private or exact data.
- 90% hit rate means a tenth of cacheable reads reach the database.
- `/health` is shallow. Never put database or Redis calls in the ALB health check.
- Cache-aside, key per provider per day with tenant, TTL with jitter, commit first then delete the key.
- Stampede on one hot key: soft TTL plus a short lock, serve stale to everyone else.
- Redis down: fail fast, use replicas, shed load. Autoscaling is only the backup.
