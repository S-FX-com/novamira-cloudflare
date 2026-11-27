// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The single alarm slot: what runs, what is re-armed and when, and that nothing
 * a failing engine does can stop the next alarm or spin the object. Fake engines
 * and a recording alarm slot over the real stores and a manual clock.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALARM_BACKOFF_BASE_MS,
  ALARM_BACKOFF_MAX_MS,
  ALARM_MAX_IDLE_RETRIES,
  ALARM_MIN_DELAY_MS,
  ALARM_OVERDUE_GRACE_RUNS,
  ALARM_OVERDUE_MAX_MS,
  WATCHDOG_INTERVAL_MS,
} from "../dist/cloudflare/workspace-core.js";
import { newSessionId } from "../dist/cloudflare/auth/index.js";
import { createWorld } from "./cloudflare-worker-support.mjs";
import { DEFAULT_ACCOUNT } from "./helpers/mock-entra.mjs";

const HOUR = 60 * 60_000;
const IDENTITY = {
  tid: "11111111-2222-4333-8444-555555555555",
  oid: DEFAULT_ACCOUNT.oid,
  upn: DEFAULT_ACCOUNT.upn,
};

const setsOf = (world) => world.storage.slot.sets;
const lastSet = (world) => world.storage.slot.sets.at(-1);

test("nothing due anywhere: the alarm runs the engine and the sweep and arms nothing", async () => {
  const world = await createWorld();
  assert.equal(setsOf(world).length, 0, "no alarm armed at boot");
  await world.workspace.alarm();
  assert.equal(world.app.engine.runs, 1);
  assert.equal(setsOf(world).length, 0, "null and null: nothing armed");
  assert.equal(world.storage.slot.at, null);
});

test("the engine's deadline re-arms the alarm; an overdue deadline is floored, not 'now'", async () => {
  const world = await createWorld();
  const now = world.clock.now();
  world.app.engine.next = now + 5_000;
  await world.workspace.alarm();
  assert.equal(lastSet(world).at, now + 5_000);

  world.app.engine.next = now - 10_000; // overdue
  await world.workspace.alarm();
  assert.equal(
    lastSet(world).at,
    now + ALARM_MIN_DELAY_MS,
    "a floor, so a stuck engine cannot hot-loop",
  );
});

test("the alarm re-arms to the earlier of the engine's and the maintenance deadline", async () => {
  const world = await createWorld();
  await world.stub.createSession({
    sid: newSessionId(),
    identity: IDENTITY,
    silent: false,
  });
  const maintenance = world.workspace.stores.runtime.maintenance.nextWakeAt();
  assert.ok(
    maintenance !== null && maintenance > world.clock.now(),
    "a live session makes housekeeping due later",
  );

  world.app.engine.next = maintenance + HOUR; // engine later
  await world.workspace.alarm();
  assert.equal(lastSet(world).at, maintenance, "maintenance is earlier");

  world.app.engine.next = world.clock.now() + 1_000; // engine earlier
  await world.workspace.alarm();
  assert.equal(lastSet(world).at, world.clock.now() + 1_000);
});

test("the sweep runs after an engine failure, and an engine failure never makes alarm() throw", async () => {
  const world = await createWorld();
  const sid = newSessionId();
  await world.stub.createSession({
    sid,
    identity: { ...IDENTITY, loginHint: "h" },
    silent: false,
  });
  assert.equal(world.sql.exec("SELECT 1 FROM sessions").toArray().length, 1);
  world.clock.advance(11 * HOUR); // expired, and housekeeping is due
  world.app.engine.runAlarmImpl = () =>
    Promise.reject(new Error("engine exploded SENTINEL"));
  await assert.doesNotReject(world.workspace.alarm());
  assert.equal(
    world.sql.exec("SELECT 1 FROM sessions").toArray().length,
    0,
    "housekeeping still ran",
  );
  assert.equal(
    world.sql.exec("SELECT 1 FROM session_hints").toArray().length,
    0,
    "orphaned login hints were pruned",
  );
  assert.ok(
    world.logs.some((event) => event.event === "workspace.alarm_engine_failed"),
  );
  assert.ok(
    !JSON.stringify(world.logs).includes("SENTINEL"),
    "the message is never logged",
  );
});

test("a failing engine backs off exponentially, never spins, and a success resets it", async () => {
  const world = await createWorld();
  world.app.engine.next = world.clock.now(); // work is always due
  world.app.engine.runAlarmImpl = () => Promise.reject(new Error("down"));
  const delays = [];
  for (let index = 0; index < 10; index += 1) {
    const before = world.clock.now();
    await world.workspace.alarm();
    delays.push(lastSet(world).at - before);
  }
  assert.deepEqual(
    delays.slice(0, 4),
    [1, 2, 4, 8].map((n) => n * ALARM_BACKOFF_BASE_MS),
  );
  assert.ok(
    delays.every((delay) => delay >= ALARM_BACKOFF_BASE_MS),
    "never a hot loop",
  );
  assert.ok(
    delays.every((delay) => delay <= ALARM_BACKOFF_MAX_MS),
    "capped",
  );
  assert.equal(delays.at(-1), ALARM_BACKOFF_MAX_MS);

  world.app.engine.runAlarmImpl = () => Promise.resolve();
  world.app.engine.next = world.clock.now() + 1_000;
  await world.workspace.alarm();
  assert.equal(
    lastSet(world).at,
    world.clock.now() + 1_000,
    "a success re-arms normally",
  );
  world.app.engine.runAlarmImpl = () => Promise.reject(new Error("down"));
  const before = world.clock.now();
  await world.workspace.alarm();
  assert.equal(
    lastSet(world).at - before,
    ALARM_BACKOFF_BASE_MS,
    "the backoff restarted from one step",
  );
});

test("an engine that never throws but never catches up is slowed down after a grace period; new work resets it", async () => {
  const world = await createWorld();
  world.app.engine.next = world.clock.now() - 1; // overdue, forever
  const delays = [];
  for (let index = 0; index < ALARM_OVERDUE_GRACE_RUNS + 14; index += 1) {
    const before = world.clock.now();
    await world.workspace.alarm();
    delays.push(lastSet(world).at - before);
  }
  const grace = delays.slice(0, ALARM_OVERDUE_GRACE_RUNS);
  assert.ok(
    grace.every((delay) => delay === ALARM_MIN_DELAY_MS),
    "full speed inside the grace period",
  );
  const escalated = delays.slice(ALARM_OVERDUE_GRACE_RUNS);
  assert.deepEqual(escalated.slice(0, 3), [
    ALARM_MIN_DELAY_MS * 2,
    ALARM_MIN_DELAY_MS * 4,
    ALARM_MIN_DELAY_MS * 8,
  ]);
  assert.equal(escalated.at(-1), ALARM_OVERDUE_MAX_MS, "capped");
  assert.ok(escalated.every((delay) => delay <= ALARM_OVERDUE_MAX_MS));

  // New work (wake) is progress: back to full speed.
  await world.app.serviceDeps.wake();
  const before = world.clock.now();
  await world.workspace.alarm();
  assert.equal(lastSet(world).at - before, ALARM_MIN_DELAY_MS);

  // An engine that catches up (deadline in the future) also resets the streak.
  world.app.engine.next = world.clock.now() + 5_000;
  await world.workspace.alarm();
  world.app.engine.next = world.clock.now() - 1;
  const again = world.clock.now();
  await world.workspace.alarm();
  assert.equal(lastSet(world).at - again, ALARM_MIN_DELAY_MS);
});

test("a failing engine with nothing due is retried a few times and then left to the watchdog", async () => {
  const world = await createWorld();
  world.app.engine.runAlarmImpl = () => Promise.reject(new Error("down"));
  for (let index = 0; index < ALARM_MAX_IDLE_RETRIES; index += 1) {
    await world.workspace.alarm();
  }
  assert.equal(setsOf(world).length, ALARM_MAX_IDLE_RETRIES);
  await world.workspace.alarm();
  assert.equal(
    setsOf(world).length,
    ALARM_MAX_IDLE_RETRIES,
    "retries are bounded when nothing is due",
  );

  // The watchdog still re-arms as soon as real work appears.
  world.app.engine.next = world.clock.now() + 2_000;
  world.storage.slot.at = null;
  await world.workspace.ensureAlarm();
  assert.equal(lastSet(world).at, world.clock.now() + 2_000);
});

test("an engine that cannot report its deadline is treated as due now (floored), not as idle", async () => {
  const world = await createWorld();
  world.app.engine.nextWakeThrows = true;
  await world.workspace.alarm();
  assert.equal(lastSet(world).at, world.clock.now() + ALARM_MIN_DELAY_MS);
});

test("a sweep that throws is recorded and also backs off", async () => {
  const world = await createWorld();
  world.workspace.stores.runtime.maintenance.sweep = () => {
    throw new Error("sweep failed");
  };
  await assert.doesNotReject(world.workspace.alarm());
  assert.equal(world.app.engine.runs, 1, "the engine ran first");
  assert.ok(
    world.logs.some((event) => event.event === "workspace.alarm_sweep_failed"),
  );
  assert.equal(lastSet(world).at - world.clock.now(), ALARM_BACKOFF_BASE_MS);
});

test("a storage failure while re-arming is swallowed and recorded", async () => {
  const world = await createWorld();
  world.app.engine.next = world.clock.now() + 1_000;
  world.storage.slot.failSet = true;
  await assert.doesNotReject(world.workspace.alarm());
  assert.ok(
    world.logs.some((event) => event.event === "workspace.alarm_rearm_failed"),
  );
});

/* -------------------------------------------------------------------------- */
/* wake() and the watchdog                                                     */
/* -------------------------------------------------------------------------- */

test("wake() arms an immediate alarm unless an earlier one is armed", async () => {
  const world = await createWorld();
  const wake = world.app.serviceDeps.wake;
  const now = world.clock.now();
  await wake();
  assert.equal(lastSet(world).at, now, "armed for now");
  const sets = setsOf(world).length;

  world.storage.slot.at = now - 1;
  await wake();
  assert.equal(setsOf(world).length, sets, "an earlier alarm is left alone");

  world.storage.slot.at = now + 60_000;
  await wake();
  assert.equal(lastSet(world).at, now, "a later alarm is pulled forward");
});

test("wake() during a running alarm does not touch the slot; the running alarm re-arms at its end", async () => {
  const world = await createWorld();
  const wake = world.app.serviceDeps.wake;
  let during;
  world.app.engine.runAlarmImpl = async () => {
    const before = setsOf(world).length;
    await wake();
    during = setsOf(world).length - before;
  };
  await world.workspace.alarm();
  assert.equal(during, 0, "no setAlarm while the alarm is running");
  assert.equal(
    lastSet(world).at,
    world.clock.now() + ALARM_MIN_DELAY_MS,
    "re-armed for the requested wake",
  );
});

test("the constructor watchdog arms an alarm when work is due and none is armed", async () => {
  const world = await createWorld({
    configure: ({ app, clock }) => {
      app.engine.next = clock.now() + 3_000;
    },
  });
  assert.equal(setsOf(world).length, 1);
  assert.equal(lastSet(world).at, world.clock.now() + 3_000);
  assert.ok(
    world.logs.some((event) => event.event === "workspace.watchdog_armed"),
  );
});

test("the constructor watchdog leaves an armed alarm alone and arms nothing when nothing is due", async () => {
  const armed = await createWorld({
    configure: ({ app, storage, clock }) => {
      app.engine.next = clock.now() + 3_000;
      storage.slot.at = clock.now() + 99_000;
    },
  });
  assert.equal(setsOf(armed).length, 0, "an alarm was already armed");
  assert.equal(armed.storage.slot.at, armed.clock.now() + 99_000);

  const idle = await createWorld();
  assert.equal(setsOf(idle).length, 0);
});

test("a storage failure in the boot watchdog does not fail the boot", async () => {
  const world = await createWorld({
    configure: ({ app, storage, clock }) => {
      app.engine.next = clock.now();
      storage.slot.failGet = true;
    },
  });
  const response = await world.workspace.fetch(
    new Request("https://hq.s-fx.com/x"),
  );
  assert.equal(
    response.status,
    401,
    "booted and serving (the request has no actor)",
  );
  assert.ok(
    world.logs.some((event) => event.event === "workspace.watchdog_failed"),
  );
});

test("fetch re-checks the alarm at most once per watchdog interval", async () => {
  const world = await createWorld();
  const request = () =>
    world.workspace.fetch(new Request("https://hq.s-fx.com/x"));
  // An actor-less request is rejected before the watchdog: it costs nothing.
  const baseline = world.storage.slot.gets;
  await request();
  assert.equal(world.storage.slot.gets, baseline);

  const sid = newSessionId();
  await world.stub.createSession({ sid, identity: IDENTITY, silent: false });
  const { actorHeaders } = await import("../dist/cloudflare/auth/index.js");
  const authed = async () =>
    world.workspace.fetch(
      new Request("https://hq.s-fx.com/providers", {
        headers: await actorHeaders(
          { channel: "session", sid },
          world.clock.now(),
          world.config.sessionKey,
        ),
      }),
    );
  world.storage.slot.gets = 0;
  await authed();
  assert.equal(
    world.storage.slot.gets,
    1,
    "first authenticated request checks the slot",
  );
  for (let index = 0; index < 5; index += 1) {
    world.clock.advance(1_000);
    await authed();
  }
  assert.equal(world.storage.slot.gets, 1, "throttled");
  world.clock.advance(WATCHDOG_INTERVAL_MS);
  await authed();
  assert.equal(world.storage.slot.gets, 2);

  // And it re-arms a lost alarm.
  world.clock.advance(WATCHDOG_INTERVAL_MS);
  world.app.engine.next = world.clock.now() + 500;
  world.storage.slot.at = null;
  await authed();
  assert.equal(lastSet(world).at, world.clock.now() + 500);
});

test("the watchdog does nothing while an alarm is running", async () => {
  const world = await createWorld();
  world.app.engine.next = world.clock.now() + 1_000;
  let during;
  world.app.engine.runAlarmImpl = async () => {
    const before = setsOf(world).length;
    await world.workspace.ensureAlarm();
    during = setsOf(world).length - before;
  };
  await world.workspace.alarm();
  assert.equal(during, 0);
});
