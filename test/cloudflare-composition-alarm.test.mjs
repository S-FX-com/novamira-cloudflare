// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The alarm contract of the composed services: an idle workspace whose only due
 * work is the maintenance sweep is still woken (and goes back to sleep), the
 * engine honours its 14-minute deadline, and a failing engine is retried with
 * backoff but never throws out of `alarm()`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { composedWorld } from "./cloudflare-composition-support.mjs";

const { DEFAULT_ALARM_DEADLINE_MS } =
  await import("../dist/cloudflare/jobs/engine.js");

test("the engine's deadline is 14 minutes: a minute of margin below the 15-minute platform limit, with bounded grace after it", () => {
  assert.equal(DEFAULT_ALARM_DEADLINE_MS, 14 * 60_000);
  // Worst case after the deadline: one grace for runners to settle, one for the
  // final cleanup pass (15 s each by default) plus the sweeps. Still < 15 min.
  assert.ok(DEFAULT_ALARM_DEADLINE_MS + 2 * 15_000 + 10_000 < 15 * 60_000);
});

test("when only the maintenance sweep is due, the alarm is armed for it, runs, sweeps and is not re-armed", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  // The first request after boot runs the watchdog, which arms for what is due.
  const due = world.composition.engine.nextWakeAt();
  assert.ok(
    due !== null && due > world.clock.now(),
    "housekeeping is due later",
  );
  assert.equal(
    world.storage.slot.at,
    due,
    "the alarm is armed for exactly that",
  );
  const sessions = world.rows("SELECT COUNT(*) AS n FROM sessions")[0].n;
  assert.equal(sessions, 1);

  // The time comes: the session has long expired.
  world.clock.set(due + 24 * 60 * 60_000);
  const setsBefore = world.storage.slot.sets.length;
  await world.alarm();
  assert.equal(
    world.rows("SELECT COUNT(*) AS n FROM sessions")[0].n,
    0,
    "the expired session was swept by the alarm",
  );
  // What remains is the audit trail's own 400-day retention: far away, and the
  // alarm is armed for exactly that (and not for anything sooner).
  const next = world.composition.engine.nextWakeAt();
  assert.ok(
    next !== null && next > world.clock.now() + 30 * 24 * 60 * 60_000,
    "the next thing due is the audit retention, months away",
  );
  assert.equal(world.storage.slot.at, next);
  assert.ok(
    world.storage.slot.sets.length - setsBefore <= 1,
    "at most one re-arm, to that far time: no spinning",
  );
});

test("a throwing engine never throws out of alarm(), and the failure is logged by class name only", async () => {
  const world = await composedWorld({
    engine: {
      // Make the scheduler's sleep explode on first use: a runtime failure in the engine.
      sleep: () => Promise.reject(new Error("secret-detail-do-not-log")),
    },
  });
  await world.acknowledge();
  await world.saveProvider();
  await assert.doesNotReject(world.alarm());
  assert.ok(!JSON.stringify(world.logs).includes("secret-detail-do-not-log"));
});

test("the watchdog re-arms an alarm that was lost while work is queued", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  const queued = world.stores.runtime.jobs.enqueue({
    kind: "push",
    profile: "kinsta-main",
    targetEnvId: "env-live",
    actor: {
      oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      tid: world.config.tenantId,
      channel: "dashboard",
    },
    input: { target: "env-live" },
  });
  assert.equal(queued.ok, true);
  // The alarm slot was lost (a deploy, a failed re-arm).
  world.storage.slot.at = null;
  world.clock.advance(61_000); // past the watchdog throttle
  const response = await world.dashboard("/sites");
  await response.text();
  assert.ok(
    world.storage.slot.at !== null,
    "the next request re-armed the alarm for the queued job",
  );
});
