// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import { DoLockManager } from "../dist/cloudflare/do/stores/keyed-mutex.js";
import {
  CONFIG_LOCK_KEY,
  hostingProfileLockKey,
  pushLockKey,
} from "../dist/storage/lock-keys.js";
import { deferred, fakeTimers, flush } from "./cloudflare-core-support.mjs";

function manager(options = {}) {
  const fake = fakeTimers();
  return {
    fake,
    locks: new DoLockManager({
      timers: fake.timers,
      now: fake.now,
      ...options,
    }),
  };
}

test("overlapping operations on one key run one at a time, in arrival order", async () => {
  const { locks } = manager();
  const order = [];
  const gates = [deferred(), deferred(), deferred(), deferred()];
  let active = 0;
  let maxActive = 0;
  const run = (index) =>
    locks.withLock("hosting-profile:production", async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`start-${String(index)}`);
      await gates[index].promise;
      order.push(`end-${String(index)}`);
      active -= 1;
      return index;
    });
  const results = [run(0), run(1), run(2), run(3)];
  await flush();
  assert.deepEqual(order, ["start-0"]);
  for (const gate of gates) {
    gate.resolve();
    await flush();
  }
  assert.deepEqual(await Promise.all(results), [0, 1, 2, 3]);
  assert.deepEqual(order, [
    "start-0",
    "end-0",
    "start-1",
    "end-1",
    "start-2",
    "end-2",
    "start-3",
    "end-3",
  ]);
  assert.equal(maxActive, 1);
});

test("different keys do not exclude each other", async () => {
  const { locks } = manager();
  const a = deferred();
  const started = [];
  const first = locks.withLock("hosting-profile:a", async () => {
    started.push("a");
    await a.promise;
  });
  const second = locks.withLock("hosting-profile:b", async () => {
    started.push("b");
  });
  await second;
  assert.deepEqual(started, ["a", "b"]);
  a.resolve();
  await first;
  assert.deepEqual(locks.snapshot(), { held: [], waiting: {} });
});

test("a key is a name: profile and push keys never collide with a profile called 'config' or 'push:x'", async () => {
  const { locks } = manager();
  const hold = deferred();
  const held = locks.withLock(hostingProfileLockKey("config"), async () => {
    await hold.promise;
  });
  // Different namespaces: both proceed while the first is held.
  await locks.withLock(pushLockKey("config"), async () => undefined);
  await locks.withLock(
    hostingProfileLockKey("push:config"),
    async () => undefined,
  );
  assert.equal(hostingProfileLockKey("config"), "hosting-profile:config");
  assert.equal(pushLockKey("nightly"), "push:nightly");
  hold.resolve();
  await held;
});

test("taking the same key again from inside its own operation fails fast", async () => {
  const { locks } = manager();
  const key = hostingProfileLockKey("production");
  await assert.rejects(
    locks.withLock(key, async () => {
      // Through awaits, timers and Promise.all: the async context still knows.
      await flush(2);
      await Promise.all([
        locks.withLock(key, async () => undefined),
        Promise.resolve(),
      ]);
    }),
    (error) => {
      assert.equal(error.code, "internal_error");
      assert.match(error.message, /already held by this operation/);
      return true;
    },
  );
  assert.deepEqual(
    locks.snapshot(),
    { held: [], waiting: {} },
    "released after the failure",
  );
  // And the lock is usable afterwards.
  assert.equal(await locks.withLock(key, async () => "ok"), "ok");
});

test("a different key may nest inside a held one (entry lock first, then the push lock)", async () => {
  const { locks } = manager();
  const order = [];
  await locks.withLock(hostingProfileLockKey("p"), async () => {
    await locks.withLock(pushLockKey("n"), async () => {
      order.push("inner");
    });
    order.push("outer");
  });
  assert.deepEqual(order, ["inner", "outer"]);
});

test("a throwing operation releases the key and its error propagates unchanged", async () => {
  const { locks } = manager();
  const failure = new Error("provider exploded");
  await assert.rejects(
    locks.withLock("k", async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  await assert.rejects(
    locks.withLock("k", () => {
      throw failure;
    }),
    (error) => error === failure,
    "a synchronous throw is a rejection too",
  );
  assert.equal(await locks.withLock("k", async () => 42), 42);
});

test("the whole-config lock key does not exist; empty keys are refused", async () => {
  const { locks } = manager();
  assert.equal(CONFIG_LOCK_KEY, "config");
  await assert.rejects(
    locks.withLock(CONFIG_LOCK_KEY, async () => undefined),
    {
      code: "internal_error",
      message: /whole-config lock does not exist/,
    },
  );
  await assert.rejects(
    locks.withLock("", async () => undefined),
    {
      code: "internal_error",
    },
  );
  assert.deepEqual(locks.snapshot(), { held: [], waiting: {} });
});

test("a waiter that times out fails retryably and still passes the baton to the next one", async () => {
  const { locks, fake } = manager({ waitTimeoutMs: 1000 });
  const order = [];
  const holdA = deferred();
  const a = locks.withLock("k", async () => {
    order.push("A");
    await holdA.promise;
  });
  await flush(2);
  // B gives up quickly; C is willing to wait.
  const b = locks.withLock(
    "k",
    async () => {
      order.push("B");
    },
    { timeoutMs: 50 },
  );
  const c = locks.withLock("k", async () => {
    order.push("C");
  });
  await flush(2);
  assert.deepEqual(locks.snapshot().waiting, { k: 2 });

  fake.advance(50);
  await assert.rejects(b, (error) => {
    assert.equal(error.code, "internal_error");
    assert.equal(error.retryable, true);
    assert.match(error.message, /Timed out waiting for profile lock k/);
    return true;
  });
  assert.deepEqual(locks.snapshot().waiting, { k: 1 }, "B left the queue");

  holdA.resolve();
  await Promise.all([a, c]);
  assert.deepEqual(order, ["A", "C"], "B never ran and C was not skipped");
  assert.deepEqual(locks.snapshot(), { held: [], waiting: {} });
  assert.equal(fake.pending, 0, "every timer was cleared");
});

test("the default wait timeout applies and zero means do not wait", async () => {
  const { locks, fake } = manager({ waitTimeoutMs: 200 });
  const hold = deferred();
  const holder = locks.withLock("k", async () => {
    await hold.promise;
  });
  await flush(2);
  const waiting = locks.withLock("k", async () => "late");
  fake.advance(199);
  await flush(2);
  assert.deepEqual(locks.snapshot().waiting, { k: 1 });
  fake.advance(1);
  await assert.rejects(waiting, { code: "internal_error", retryable: true });

  await assert.rejects(
    locks.withLock("k", async () => "now", { timeoutMs: 0 }),
    {
      message: /Timed out waiting/,
    },
  );
  // A free key is acquired even with a zero timeout.
  hold.resolve();
  await holder;
  assert.equal(
    await locks.withLock("k", async () => "free", { timeoutMs: 0 }),
    "free",
  );
});

test("a holder that hangs is released after the maximum hold time and its late result is swallowed", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const { locks, fake } = manager({ maxHoldMs: 5000, waitTimeoutMs: 60_000 });
    const hung = deferred();
    const order = [];
    const a = locks.withLock("k", async () => {
      order.push("A-start");
      await hung.promise; // a provider fetch that never returns
      order.push("A-late");
    });
    const b = locks.withLock("k", async () => {
      order.push("B");
      return "b-done";
    });
    await flush(2);
    assert.deepEqual(order, ["A-start"]);

    fake.advance(5000);
    await assert.rejects(a, (error) => {
      assert.equal(error.code, "internal_error");
      assert.equal(error.retryable, true);
      assert.match(error.message, /held longer than 5000 ms/);
      return true;
    });
    assert.equal(
      await b,
      "b-done",
      "the next waiter runs once the hung holder is released",
    );

    // The orphaned operation finally fails; nobody is listening and nothing blows up.
    hung.reject(new Error("late failure"));
    await flush(5);
    assert.deepEqual(unhandled, []);
    assert.deepEqual(locks.snapshot(), { held: [], waiting: {} });
    assert.equal(fake.pending, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("an operation that finishes in time clears its hold timer and later timers cannot hurt", async () => {
  const { locks, fake } = manager({ maxHoldMs: 1000 });
  assert.equal(await locks.withLock("k", async () => "done"), "done");
  assert.equal(fake.pending, 0);
  fake.advance(10_000);
  const hold = deferred();
  const second = locks.withLock("k", async () => {
    await hold.promise;
    return "second";
  });
  await flush(2);
  fake.advance(999);
  hold.resolve();
  assert.equal(await second, "second");
});

test("snapshot reports who holds what and for how long", async () => {
  const { locks, fake } = manager();
  const hold = deferred();
  const first = locks.withLock("k", async () => {
    await hold.promise;
  });
  const second = locks.withLock("k", async () => undefined);
  await flush(2);
  fake.advance(250);
  assert.deepEqual(locks.snapshot(), {
    held: [{ key: "k", heldForMs: 250 }],
    waiting: { k: 1 },
  });
  hold.resolve();
  await Promise.all([first, second]);
});

test("many contenders never overlap and every one completes", async () => {
  const { locks } = manager();
  let active = 0;
  let maxActive = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: 50 }, (_, index) =>
      locks.withLock(index % 2 === 0 ? "even" : "odd", async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await flush(1);
        active -= 1;
        done += 1;
      }),
    ),
  );
  assert.equal(done, 50);
  assert.ok(maxActive <= 2, "at most one per key");
});
