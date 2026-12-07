// LRU Cache with expiry: O(1) average get and put.
// Map (key -> node) finds any entry instantly; a doubly linked list keeps entries in usage order.
// Most recently used sits right after HEAD; least recently used sits right before TAIL.
// Each entry expires after a TTL (default 60 s). Expired entries are removed lazily, when touched.

class ListNode<K, V> {
    prev: ListNode<K, V> | null = null;
    next: ListNode<K, V> | null = null;
    constructor(public key: K, public value: V, public expiresAt: number = Infinity) {}
  }                            
  
  class DoublyLinkedList<K, V> {
    // Sentinels: every real node always has a neighbour on both sides, so there are no null checks.
    private readonly head = new ListNode<K, V>(undefined as K, undefined as V);
    private readonly tail = new ListNode<K, V>(undefined as K, undefined as V);
  
    constructor() {
      this.head.next = this.tail; // empty list: HEAD <-> TAIL
      this.tail.prev = this.head;
    }
  
    addToFront(node: ListNode<K, V>): void {
      node.prev = this.head;        
      node.next = this.head.next;   
      this.head.next!.prev = node;  
      this.head.next = node;      
    }
  
    remove(node: ListNode<K, V>): void {
      node.prev!.next = node.next;  
      node.next!.prev = node.prev;
      node.prev = node.next = null;
    }
  
    moveToFront(node: ListNode<K, V>): void {
      this.remove(node);
      this.addToFront(node);
    }
  
    removeLast(): ListNode<K, V> | undefined {
      const last = this.tail.prev!;
      if (last === this.head) return undefined; 
      this.remove(last);
      return last;
    }
  }
  
  interface LRUCacheOptions {
    defaultTtlMs?: number;   // how long an entry lives if put() gets no ttl; default 60 000 (60 s)
    now?: () => number;      // clock in ms; tests pass a fake one so they never have to wait
  }
  
  class LRUCache<K, V> {
    private readonly map = new Map<K, ListNode<K, V>>();
    private readonly list = new DoublyLinkedList<K, V>();
    private readonly defaultTtlMs: number;
    private readonly now: () => number;
  
    constructor(private readonly capacity: number, options: LRUCacheOptions = {}) {
      if (!Number.isInteger(capacity) || capacity < 1) {
        throw new RangeError(`Capacity must be a whole number of at least 1, got ${capacity}`);
      }
      this.defaultTtlMs = options.defaultTtlMs ?? 60000;
      this.now = options.now ?? Date.now;
      LRUCache.checkTtl(this.defaultTtlMs);
    }
  
    get(key: K): V | undefined {
      const node = this.map.get(key);   // O(1): the map hands back the node itself
      if (!node) return undefined;
      if (this.isExpired(node)) {       // lazy expiry: an expired entry behaves as missing
        this.delete(node);
        return undefined;
      }
      this.list.moveToFront(node);      // O(1): just used, so it becomes most recent
      return node.value;
    }
  
    put(key: K, value: V, ttlMs: number = this.defaultTtlMs): void {
      LRUCache.checkTtl(ttlMs);
      const expiresAt = this.now() + ttlMs;
      const existing = this.map.get(key);
      if (existing) {                   // update: new value and a fresh expiry, now most recent
        existing.value = value;
        existing.expiresAt = expiresAt;
        this.list.moveToFront(existing);
        return;
      }
      const node = new ListNode(key, value, expiresAt);
      this.map.set(key, node);
      this.list.addToFront(node);
      if (this.map.size > this.capacity) {
        const lru = this.list.removeLast()!; // least recently used is right before TAIL
        this.map.delete(lru.key);            // the node stores its key, so we know what to delete
      }
    }
  
    // Counts only live entries. It sweeps out expired ones first, so this one call is O(n).
    size(): number {
      for (const node of [...this.map.values()]) {
        if (this.isExpired(node)) this.delete(node);
      }
      return this.map.size;
    }
  
    private isExpired(node: ListNode<K, V>): boolean {
      return this.now() >= node.expiresAt;
    }
  
    private delete(node: ListNode<K, V>): void {
      this.list.remove(node);
      this.map.delete(node.key);
    }
  
    private static checkTtl(ttlMs: number): void {
      if (!(ttlMs > 0)) throw new RangeError(`TTL must be a positive number of ms, got ${ttlMs}`);
    }
  }
  
  // ---------------- tests ----------------
  const c = new LRUCache<string, number>(2);
  c.put("a", 1); c.put("b", 2);
  console.assert(c.get("a") === 1, "1: get a");
  c.put("c", 3);                                   // evicts b ("a" was used more recently)
  console.assert(c.get("b") === undefined, "2: b evicted");
  c.put("a", 10);                                  // update, no eviction
  console.assert(c.get("a") === 10 && c.size() === 2, "3: update a");
  c.put("d", 4);                                   // evicts c
  console.assert(c.get("c") === undefined, "4: c evicted");
  console.assert(c.get("a") === 10 && c.get("d") === 4, "5: a and d present");
  
  const one = new LRUCache<string, number>(1);
  one.put("x", 1); one.put("y", 2);
  console.assert(one.get("x") === undefined && one.get("y") === 2, "6: capacity 1");
  
  let threw = false;
  try { new LRUCache(0); } catch { threw = true; }
  console.assert(threw, "7: capacity 0 throws");
  
  // ---------------- expiry tests (fake clock, no waiting) ----------------
  let t = 0;
  const e = new LRUCache<string, number>(3, { now: () => t });
  e.put("a", 1);                                   // default TTL: expires at 60 000
  e.put("b", 2, 5000);                            // custom TTL: expires at 5 000
  t = 4999;
  console.log(e.get("b") === 2, "8: b alive just before 5 s");
  t = 5000;
  console.log(e.get("b") === undefined, "9: b expired at 5 s");
  t = 59999;
  console.log(e.get("a") === 1, "10: a alive just before 60 s");
  t = 60000;
  console.log(e.get("a") === undefined, "11: a expired at 60 s (default)");
  e.put("c", 3);                                   // at 60 000, expires at 120 000
  t = 100000;
  e.put("c", 30);                                  // update refreshes expiry to 160 000
  t = 130000;
  console.log(e.get("c") === 30, "12: update refreshed TTL");
  e.put("d", 4, 1000);                            // expires at 131 000
  t = 131000;
  console.log(e.size() === 1, "13: size counts only live entries");
  let badTtl = false;
  try { e.put("x", 1, 0); } catch { badTtl = true; }
  console.log(badTtl, "14: TTL of 0 throws");
  
  console.log("tests done"); // no "Assertion failed" lines above = all passed