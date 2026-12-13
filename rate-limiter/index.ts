let time = 0;

interface APIKeys {
    rate: number;
    timeWindow: number;
    expireTime: number;
    key: string;
}

interface UserRateRelation {
    lastUpdatedTime: number;
    firstUpdateTime: number;
    userID: string;
    requestTimes: number[];
    keyRequestTimes: number[];
    apiKeys: APIKeys[];
}


class RateLimiter {

    rateLimit = 3;
    timeWindow = 60;

    userRateLimit: Map<string, UserRateRelation> = new Map();

    callAPI() {
        return "HERE IS YOUR DATA";
    }

    constructor(defaultLimit = 3, defaultTimeWindow = 60) {
        this.rateLimit = defaultLimit;
        this.timeWindow = defaultTimeWindow;
    }

    newUser(userID: string): UserRateRelation {
        return {
            lastUpdatedTime: 0,
            firstUpdateTime: 0,
            userID,
            apiKeys: [],
            requestTimes: new Array(this.timeWindow).fill(0),
            keyRequestTimes: []
        };
    }

    updateUser(user: UserRateRelation) {
        this.userRateLimit.set(user.userID, user);
    }

    slide(times: number[], lastUpdateTime: number) {
        const window = times.length;
        if(!window) return times;
        if(time-lastUpdateTime > window) return new Array(window).fill(0);
        for (let i = lastUpdateTime + 1; i <= time; i++) {
            times[i%window] = 0;
        }
        return times;
    }

    updateSlots(user: UserRateRelation) {
        user.requestTimes = this.slide(user.requestTimes, user.lastUpdatedTime);
        user.keyRequestTimes = this.slide(user.keyRequestTimes, user.lastUpdatedTime);
        user.lastUpdatedTime = time;
        this.updateUser(user);
        return user;
    }

    nextCallIn(times: number[], rate: number) {
        const window = times.length;
        const current = time%window;
        const freeing: number[][] = [];
        for (let j = 0; j < window; j++) {
            if (!times[j]) continue;
            const age = (current-j+window)%window;
            freeing.push([window-age, times[j]]);
        }
        freeing.sort((a,b)=>a[0]-b[0]);
        let remaining = times.reduce((p,c)=>p+c,0);
        for (const [freeIn, count] of freeing) {
            remaining -= count;
            if (remaining <= rate-1) return freeIn;
        }
        return window;
    }

    checkRateLimitAndUpdateUser(userInput:UserRateRelation,apiKey?: string) {
        let rate = this.rateLimit;
        if (apiKey) {
            const findAPIKey = userInput.apiKeys.find(ele=>ele.key===apiKey);
            if(!findAPIKey) {
                throw new Error("API key not found! Warning!");
            }
            if(findAPIKey.expireTime <= time) {
                throw new Error("API key expired renew it!");
            }
            rate = findAPIKey.rate;
        }
        let user = this.updateSlots(userInput);
        const activeTimes = apiKey ? user.keyRequestTimes : user.requestTimes;
        const sumOfRequest = activeTimes.reduce((p,c)=>p+c,0);
        if(sumOfRequest+1>rate){
            const nextCallAcceptedIn = this.nextCallIn(activeTimes, rate);
            return {
                error: 429,
                message: `Try again in ${nextCallAcceptedIn}!`,
                isSuccess: false,
                remainSeconds: nextCallAcceptedIn,
                callsRemain: 0
            };
        }
        const newRequestTimes = [...user.requestTimes];
        newRequestTimes[time%newRequestTimes.length] += 1;
        const newKeyRequestTimes = [...user.keyRequestTimes];
        if(newKeyRequestTimes.length) {
            newKeyRequestTimes[time%newKeyRequestTimes.length] += 1;
        }
        user = {
            ...user,
            requestTimes: newRequestTimes,
            keyRequestTimes: newKeyRequestTimes
        }
        this.updateUser(user);
        return {
            callsRemain: (rate-(sumOfRequest+1)),
            isSuccess: true,
            remainSeconds: this.nextCallIn(apiKey ? newKeyRequestTimes : newRequestTimes, sumOfRequest+1)
        }
    }

    checkUser(userID: string, apiKey?: string){
        let user:UserRateRelation|undefined = this.userRateLimit.get(userID);
        if(!user) {
            user = this.newUser(userID);
        }

        return this.checkRateLimitAndUpdateUser(user,apiKey);
    }

    buyAPIKey(userID: string, keySpecs: APIKeys) {
        let user:UserRateRelation|undefined = this.userRateLimit.get(userID);
        if(!user) {
            user = this.newUser(userID);
        }

        const regularLimit = this.rateLimit/this.timeWindow;
        const newKeyLimit = keySpecs.rate/keySpecs.timeWindow;
        if (newKeyLimit<regularLimit) {
            throw new Error(`This key is worse than the regular limit! ${this.rateLimit} in ${this.timeWindow} seconds!`);
        }

        if(user.apiKeys.length) {
            const oldkeylimit = user.apiKeys[0].rate/user.apiKeys[0].timeWindow;

            if (oldkeylimit>newKeyLimit) {
                throw new Error(`Old key limit was better rejecting the update of keys! ${user.apiKeys[0].rate} in ${user.apiKeys[0].timeWindow} seconds!`);
            }

            console.log("User had an api key replace the keys!");
        }

        if (keySpecs.expireTime<=time) {
            throw new Error(`This key is expired!`);
        }

        if (user.apiKeys[0]?.key !== keySpecs.key) {
            user.apiKeys[0] = {...keySpecs};
            user.requestTimes = new Array(this.timeWindow).fill(0);
            user.keyRequestTimes = new Array(keySpecs.timeWindow).fill(0);
        }
        this.updateUser(user);
    }

    getData(userID: string, apiKey?: string) {
        try {
            const res = this.checkUser(userID,apiKey);
            return res;
        } catch(err){
            console.log("Error ", err)
        }
    }
}

const results: { name: string; ok: boolean; err?: string }[] = [];

function test(name: string, fn: () => void) {
    time = 0;
    const originalLog = console.log;
    const originalError = console.error;
    const logs: string[] = [];
    const capture = (...args: unknown[]) => {
        logs.push(args.map((a) => typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)).join(" "));
    };
    console.log = capture;
    console.error = capture;
    let ok = true;
    let err: string | undefined;
    try {
        fn();
    } catch (e: any) {
        ok = false;
        err = e?.message ?? String(e);
    } finally {
        console.log = originalLog;
        console.error = originalError;
    }
    results.push({ name, ok, err });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    logs.forEach((l) => console.log(`        log: ${l}`));
    if (!ok) console.log(`        -> TEST FAILED: ${err}`);
}

function expectNoThrow(fn: () => unknown) {
    try { fn(); } catch (e: any) { throw new Error(`expected no throw, but got: ${e?.message ?? e}`); }
}

function expectEqual(actual: unknown, expected: unknown) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

function api(rl: RateLimiter, userID: string, apiKey?: string): any {
    return rl.getData(userID, apiKey);
}

function used(rl: RateLimiter, userID: string): number {
    const user = rl.userRateLimit.get(userID);
    return user ? user.requestTimes.reduce((p, c) => p + c, 0) : 0;
}

function usedKey(rl: RateLimiter, userID: string): number {
    const user = rl.userRateLimit.get(userID);
    return user ? user.keyRequestTimes.reduce((p, c) => p + c, 0) : 0;
}

function expectAllowed(res: any) {
    if (!res || res.isSuccess !== true) throw new Error(`expected the call to be allowed, got ${JSON.stringify(res)}`);
}

function expectBlocked(res: any) {
    if (!res || res.isSuccess !== false || res.error !== 429) {
        throw new Error(`expected a 429 block, got ${JSON.stringify(res)}`);
    }
}

function mkUser(userID: string, apiKeys: APIKeys[] = []): UserRateRelation {
    return {
        lastUpdatedTime: 0,
        firstUpdateTime: 0,
        userID,
        requestTimes: new Array(60).fill(0),
        keyRequestTimes: apiKeys.length ? new Array(apiKeys[0].timeWindow).fill(0) : [],
        apiKeys,
    };
}

test("allows exactly `rateLimit` requests, then blocks the next one", () => {
    const rl = new RateLimiter(3, 60);
    for (let i = 0; i < 3; i++) expectAllowed(api(rl, "u"));
    expectBlocked(api(rl, "u"));
});

test("respects a custom limit passed to the constructor", () => {
    const rl = new RateLimiter(5, 10);
    for (let i = 0; i < 5; i++) expectAllowed(api(rl, "u"));
    expectBlocked(api(rl, "u"));
});

test("reports remaining calls going 2, 1, 0 for a limit of 3", () => {
    const rl = new RateLimiter(3, 60);
    const left = [1, 2, 3].map(() => api(rl, "u").callsRemain);
    expectEqual(left, [2, 1, 0]);
});

test("each allowed call adds exactly one to the user's stored count", () => {
    const rl = new RateLimiter(3, 60);
    for (let i = 1; i <= 3; i++) {
        expectAllowed(api(rl, "u"));
        expectEqual(used(rl, "u"), i);
    }
});

test("one call increments only the current second's bucket, by exactly one", () => {
    const rl = new RateLimiter(3, 60);
    time = 5;
    expectAllowed(api(rl, "u"));
    const buckets = rl.userRateLimit.get("u")!.requestTimes;
    expectEqual(buckets[5], 1);
    expectEqual(buckets.reduce((p, c) => p + c, 0), 1);
});

test("a blocked call adds nothing to the stored count", () => {
    const rl = new RateLimiter(3, 60);
    let res: any;
    for (let i = 0; i < 10; i++) {
        res = api(rl, "u");
        if (!res.isSuccess) break;
    }
    expectBlocked(res);
    const before = used(rl, "u");
    expectBlocked(api(rl, "u"));
    expectEqual(used(rl, "u"), before);
});

test("marks a successful call with isSuccess = true", () => {
    const rl = new RateLimiter(3, 60);
    expectEqual(api(rl, "u").isSuccess, true);
});

test("uses defaults of 3 requests per 60 seconds", () => {
    const rl = new RateLimiter();
    expectEqual([rl.rateLimit, rl.timeWindow], [3, 60]);
});

test("a blocked call returns the 429 shape (error, message, callsRemain 0, remainSeconds)", () => {
    const rl = new RateLimiter(3, 60);
    let res: any;
    for (let i = 0; i < 10; i++) {
        res = api(rl, "u");
        if (!res.isSuccess) break;
    }
    if (res.isSuccess) throw new Error("never got blocked after 10 calls");
    expectEqual(res.error, 429);
    expectEqual(res.isSuccess, false);
    expectEqual(res.callsRemain, 0);
    if (typeof res.remainSeconds !== "number") throw new Error(`remainSeconds should be a number, got ${res.remainSeconds}`);
    if (!/^Try again in \d+!$/.test(res.message)) throw new Error(`unexpected message: ${res.message}`);
});

test("allows requests again once the window has fully passed", () => {
    const rl = new RateLimiter(3, 60);
    time = 0;
    for (let i = 0; i < 10; i++) api(rl, "u");
    time = 61;
    expectAllowed(api(rl, "u"));
});

test("slides the window: a slot frees up when the oldest request expires", () => {
    const rl = new RateLimiter(3, 60);
    time = 0; expectAllowed(api(rl, "u"));
    time = 1; expectAllowed(api(rl, "u"));
    time = 2; expectAllowed(api(rl, "u"));
    time = 3; expectBlocked(api(rl, "u"));
    time = 60; expectAllowed(api(rl, "u"));
});

test("tells the caller exactly how many seconds to wait (50 at t=10)", () => {
    const rl = new RateLimiter(3, 60);
    time = 0;
    for (let i = 0; i < 3; i++) api(rl, "u");
    time = 10;
    const res = api(rl, "u");
    expectBlocked(res);
    expectEqual(res.remainSeconds, 50);
    expectEqual(res.message, "Try again in 50!");
});

test("stores a separate record for each user", () => {
    const rl = new RateLimiter(3, 60);
    api(rl, "A");
    api(rl, "B");
    expectEqual(rl.userRateLimit.size, 2);
});

test("does not let one user wipe another user's counters", () => {
    const rl = new RateLimiter(3, 60);
    let res: any;
    for (let i = 0; i < 10; i++) {
        res = api(rl, "A");
        if (!res.isSuccess) break;
    }
    expectBlocked(res);
    api(rl, "B");
    expectBlocked(api(rl, "A"));
});

test("lets two different users each use their full quota", () => {
    const rl = new RateLimiter(3, 60);
    for (let i = 0; i < 3; i++) {
        expectAllowed(api(rl, "A"));
        expectAllowed(api(rl, "B"));
    }
});

test("buyAPIKey registers a key for a new user, and the key can be used", () => {
    const rl = new RateLimiter(3, 60);
    const key: APIKeys = { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 };
    expectNoThrow(() => rl.buyAPIKey("u", key));
    expectAllowed(api(rl, "u", "k1"));
});

test("an unknown API key never gives a success result and does not throw", () => {
    const rl = new RateLimiter(3, 60);
    let res: any;
    expectNoThrow(() => { res = api(rl, "u", "nope"); });
    if (res && res.isSuccess === true) throw new Error("unknown key was accepted");
});

test("accepts a key that has not expired yet", () => {
    const rl = new RateLimiter(3, 60);
    rl.userRateLimit.set("u", mkUser("u", [{ key: "k1", rate: 10, timeWindow: 60, expireTime: 100 }]));
    time = 50;
    expectAllowed(api(rl, "u", "k1"));
});

test("rejects a key after its expire time", () => {
    const rl = new RateLimiter(3, 60);
    rl.userRateLimit.set("u", mkUser("u", [{ key: "k1", rate: 10, timeWindow: 60, expireTime: 100 }]));
    time = 150;
    const res = api(rl, "u", "k1");
    if (res && res.isSuccess === true) throw new Error("expired key was accepted");
});

test("a user who already made calls can buy their first API key", () => {
    const rl = new RateLimiter(3, 60);
    api(rl, "u");
    const key: APIKeys = { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 };
    expectNoThrow(() => rl.buyAPIKey("u", key));
    expectAllowed(api(rl, "u", "k1"));
});

test("calling without the key is still limited when the key has a different time window", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 30, expireTime: 1000 });
    time = 45;
    let res: any;
    for (let i = 0; i < 10; i++) {
        res = api(rl, "u");
        if (!res.isSuccess) break;
    }
    if (!Number.isFinite(used(rl, "u"))) throw new Error("stored count became NaN");
    expectBlocked(res);
});

test("buying the same key again does not reset the user's used quota", () => {
    const rl = new RateLimiter(3, 60);
    const key: APIKeys = { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 };
    rl.buyAPIKey("u", key);
    for (let i = 0; i < 10; i++) expectAllowed(api(rl, "u", "k1"));
    expectBlocked(api(rl, "u", "k1"));
    rl.buyAPIKey("u", key);
    expectBlocked(api(rl, "u", "k1"));
});

test("rejects a key whose rate is worse than the regular limit", () => {
    const rl = new RateLimiter(3, 60);
    expectEqual(rl.userRateLimit.size, 0);
    let threw = false;
    try { rl.buyAPIKey("u", { key: "k1", rate: 2, timeWindow: 60, expireTime: 1000 }); } catch { threw = true; }
    if (!threw) throw new Error("a worse key was accepted");
    expectEqual(rl.userRateLimit.size, 0);
    const res = api(rl, "u", "k1");
    if (res && res.isSuccess === true) throw new Error("rejected key was usable");
});

test("rejects a key whose time window makes it worse than the regular limit", () => {
    const rl = new RateLimiter(3, 60);
    let threw = false;
    try { rl.buyAPIKey("u", { key: "k1", rate: 3, timeWindow: 120, expireTime: 1000 }); } catch { threw = true; }
    if (!threw) throw new Error("a worse key was accepted");
});

test("accepts a key that is exactly as good as the regular limit", () => {
    const rl = new RateLimiter(3, 60);
    expectNoThrow(() => rl.buyAPIKey("u", { key: "k1", rate: 3, timeWindow: 60, expireTime: 1000 }));
    expectAllowed(api(rl, "u", "k1"));
});

test("a worse key does not replace the user's existing key", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    let threw = false;
    try { rl.buyAPIKey("u", { key: "k2", rate: 2, timeWindow: 60, expireTime: 1000 }); } catch { threw = true; }
    if (!threw) throw new Error("a worse key was accepted");
    expectEqual(rl.userRateLimit.get("u")!.apiKeys[0].key, "k1");
});

test("a user who owns a key is limited normally when calling without the key", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 30, expireTime: 1000 });
    for (let i = 0; i < 3; i++) expectAllowed(api(rl, "u"));
    expectBlocked(api(rl, "u"));
});

test("a keyless call updates the normal array and the key array together", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    expectAllowed(api(rl, "u"));
    expectEqual([used(rl, "u"), usedKey(rl, "u")], [1, 1]);
});

test("a keyed call updates the normal array and the key array together", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    expectAllowed(api(rl, "u", "k1"));
    expectEqual([used(rl, "u"), usedKey(rl, "u")], [1, 1]);
});

test("a blocked call adds nothing to either array", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    for (let i = 0; i < 3; i++) api(rl, "u");
    expectBlocked(api(rl, "u"));
    expectEqual([used(rl, "u"), usedKey(rl, "u")], [3, 3]);
});

test("no trick: normal calls first leave the key only its remaining quota", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    let total = 0;
    for (let i = 0; i < 3; i++) { expectAllowed(api(rl, "u")); total++; }
    for (let i = 0; i < 20; i++) { if (api(rl, "u", "k1").isSuccess) total++; }
    expectEqual(total, 10);
});

test("no trick: key calls first leave nothing for normal calls", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    let total = 0;
    for (let i = 0; i < 10; i++) { expectAllowed(api(rl, "u", "k1")); total++; }
    for (let i = 0; i < 5; i++) { if (api(rl, "u").isSuccess) total++; }
    expectEqual(total, 10);
});

test("no trick: alternating normal and key calls never exceeds the key limit", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    let total = 0;
    for (let i = 0; i < 30; i++) {
        const res = i % 2 === 0 ? api(rl, "u") : api(rl, "u", "k1");
        if (res.isSuccess) total++;
    }
    expectEqual(total <= 10, true);
});

test("buying a new key resets both arrays", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    for (let i = 0; i < 3; i++) expectAllowed(api(rl, "u"));
    expectBlocked(api(rl, "u"));
    rl.buyAPIKey("u", { key: "k2", rate: 10, timeWindow: 60, expireTime: 1000 });
    expectEqual([used(rl, "u"), usedKey(rl, "u")], [0, 0]);
    expectAllowed(api(rl, "u"));
    expectAllowed(api(rl, "u", "k2"));
});

test("a user with calls and no key buying their first key resets both arrays", () => {
    const rl = new RateLimiter(3, 60);
    api(rl, "u");
    api(rl, "u");
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 30, expireTime: 1000 });
    expectEqual([used(rl, "u"), usedKey(rl, "u")], [0, 0]);
});

test("an unknown key from a brand new user creates no user record", () => {
    const rl = new RateLimiter(3, 60);
    api(rl, "x", "nope");
    expectEqual(rl.userRateLimit.size, 0);
});

test("an unknown key does not change an existing user's counters", () => {
    const rl = new RateLimiter(3, 60);
    api(rl, "u");
    api(rl, "u", "nope");
    expectEqual(rl.userRateLimit.size, 1);
    expectEqual(used(rl, "u"), 1);
});

test("a key is expired at exactly its expire time when using it", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 50 });
    time = 49;
    expectAllowed(api(rl, "u", "k1"));
    time = 50;
    const res = api(rl, "u", "k1");
    if (res && res.isSuccess === true) throw new Error("key was accepted at its expire time");
});

test("a key is expired at exactly its expire time when buying it", () => {
    const rl = new RateLimiter(3, 60);
    time = 50;
    let threw = false;
    try { rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 50 }); } catch { threw = true; }
    if (!threw) throw new Error("a key expiring now was bought");
    expectNoThrow(() => rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 51 }));
});

test("remainSeconds is exact when the normal array holds more than the normal limit", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 10, timeWindow: 60, expireTime: 1000 });
    for (let i = 0; i < 10; i++) {
        time = i;
        expectAllowed(api(rl, "u", "k1"));
    }
    time = 10;
    const res = api(rl, "u");
    expectBlocked(res);
    expectEqual(res.remainSeconds, 57);
    time = 10 + res.remainSeconds - 1;
    expectBlocked(api(rl, "u"));
    time = 10 + res.remainSeconds;
    expectAllowed(api(rl, "u"));
});

test("remainSeconds is exact for a key with a short window", () => {
    const rl = new RateLimiter(3, 60);
    rl.buyAPIKey("u", { key: "k1", rate: 2, timeWindow: 30, expireTime: 1000 });
    time = 0; expectAllowed(api(rl, "u", "k1"));
    time = 5; expectAllowed(api(rl, "u", "k1"));
    time = 6;
    const res = api(rl, "u", "k1");
    expectBlocked(res);
    expectEqual(res.remainSeconds, 24);
    time = 29;
    expectBlocked(api(rl, "u", "k1"));
    time = 30;
    expectAllowed(api(rl, "u", "k1"));
});

test("remainSeconds is exact when the oldest second holds several requests", () => {
    const rl = new RateLimiter(3, 60);
    time = 0;
    for (let i = 0; i < 2; i++) expectAllowed(api(rl, "u"));
    time = 4;
    expectAllowed(api(rl, "u"));
    time = 5;
    const res = api(rl, "u");
    expectBlocked(res);
    expectEqual(res.remainSeconds, 55);
    time = 59;
    expectBlocked(api(rl, "u"));
    time = 60;
    expectAllowed(api(rl, "u"));
});

const failedTests = results.filter((r) => !r.ok);
console.log(`\n${results.length - failedTests.length} passed, ${failedTests.length} failed`);