// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The alarm's work loop under fake time: one slot, many duties. A long setup
 * must not starve observer polls, heartbeats or sweeps; the per-pool caps hold;
 * every task is isolated; the deadline aborts and settles; nothing throws out.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createJobScheduler } from "../dist/cloudflare/jobs/scheduler.js";
import {
  deferred,
  fakeSleep,
  flush,
  forever,
  human,
  jobsWorld,
} from "./cloudflare-jobs-harness.mjs";

const ALICE = human("alice");

function enqueue(world, kind, n, extra = {}) {
  const result = world.runtime.jobs.enqueue({
    kind,
    profile: "main",
    targetEnvId: `env-${kind}-${String(n)}`,
    actor: ALICE,
    input: { n },
    ...extra,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.job;
}

function scheduler(world, handlers, options = {}) {
  return createJobScheduler({
    jobs: world.runtime.jobs,
    ledger: world.runtime.ledger,
    maintenance: world.runtime.maintenance,
    handlers: {
      run: async () => undefined,
      poll: async () => undefined,
      cleanup: async () => undefined,
      ...handlers,
    },
    now: world.now,
    sleep: world.sleep,
    claimMarginMs: 0,
    ...options,
  });
}

const world0 = () => jobsWorld({ seed: false });

test("an idle alarm does one pass and leaves", async () => {
  const world = await world0();
  const report = await scheduler(world, {}).runUntil(world.now() + 14 * 60_000);
  assert.equal(report.passes, 1);
  assert.equal(report.started, 0);
  assert.equal(report.deadlineReached, false);
});

test("a long setup does not starve observer polls, heartbeats or sweeps", async () => {
  const world = await world0();
  const setup = enqueue(world, "setup", 1);
  const gate = deferred();
  // An observing push whose poll is due every 5 seconds.
  const push = enqueue(world, "push", 1);
  world.runtime.jobs.claim(push.id);
  world.runtime.jobs.recordIntent(push.id, "push-environment", "d");
  world.runtime.jobs.recordOperation(push.id, "push-environment", "op-1");
  world.runtime.jobs.beginObserving(push.id, {
    deadlineAt: world.now() + 24 * 3600_000,
    firstPollAt: world.now() + 1000,
  });

  let polls = 0;
  let sweeps = 0;
  let beats = 0;
  const jobs = world.runtime.jobs;
  const spied = {
    claimNextBatch: (...args) => jobs.claimNextBatch(...args),
    claimDuePolls: (...args) => jobs.claimDuePolls(...args),
    heartbeatOwned: () => {
      beats += 1;
      return jobs.heartbeatOwned();
    },
    settleFailure: (...args) => jobs.settleFailure(...args),
    appendEvent: (...args) => jobs.appendEvent(...args),
    get: (...args) => jobs.get(...args),
  };
  const started = world.now();
  const run = createJobScheduler({
    jobs: spied,
    ledger: world.runtime.ledger,
    maintenance: {
      sweep: () => {
        sweeps += 1;
        return world.runtime.maintenance.sweep();
      },
      nextWakeAt: () => world.runtime.maintenance.nextWakeAt(),
    },
    handlers: {
      run: async (job) => {
        if (job.id === setup.id) await gate.promise;
        jobs.finish(job.id, { status: "succeeded", message: "done" });
      },
      poll: async (job) => {
        polls += 1;
        // A poll that does not conclude: keep observing, back off.
        jobs.recordPoll(job.id, { delayMs: 5000 });
      },
      cleanup: async () => undefined,
    },
    now: world.now,
    sleep: world.sleep,
    tickMs: 1000,
    heartbeatMs: 10_000,
  }).runUntil(started + 5 * 60_000);

  // Let five simulated minutes elapse while the setup is still "in a provider call".
  while (world.now() < started + 4 * 60_000) await flush(1);
  assert.equal(
    jobs.get(setup.id).status,
    "running",
    "the setup holds the slot",
  );
  assert.ok(polls >= 30, `observer polls kept running (${String(polls)})`);
  assert.ok(sweeps >= 200, `sweeps ran every pass (${String(sweeps)})`);
  const elapsed = world.now() - started;
  assert.ok(
    beats >= Math.floor(elapsed / 30_000),
    `heartbeats at least every 30 s (${String(beats)})`,
  );
  // The running job's heartbeat is fresh, far inside the 120 s TTL.
  assert.ok(world.now() - jobs.get(setup.id).heartbeatAt <= 30_000);

  gate.resolve();
  const report = await run;
  assert.ok(report.passes > 200);
  assert.equal(jobs.get(setup.id).status, "succeeded");
});

test("concurrency caps hold: setup <= 2, push + restore + backup <= 4 in total", async () => {
  const world = await world0();
  const setups = [1, 2, 3, 4, 5].map((n) => enqueue(world, "setup", n));
  const others = [
    ...[1, 2, 3].map((n) => enqueue(world, "push", n)),
    ...[1, 2].map((n) => enqueue(world, "restore", n)),
    enqueue(world, "backup-create", 1),
  ];
  const gates = new Map();
  let live = { setup: 0, others: 0 };
  let high = { setup: 0, others: 0 };
  const runs = [];
  const run = scheduler(
    world,
    {
      run: async (job) => {
        const pool = job.kind === "setup" ? "setup" : "others";
        live[pool] += 1;
        high[pool] = Math.max(high[pool], live[pool]);
        runs.push(job.id);
        const gate = deferred();
        gates.set(job.id, gate);
        await gate.promise;
        live[pool] -= 1;
        world.runtime.jobs.finish(job.id, {
          status: "succeeded",
          message: "ok",
        });
      },
    },
    { tickMs: 1000 },
  ).runUntil(world.now() + 60 * 60_000);

  await flush(20);
  assert.equal(high.setup, 2);
  assert.equal(high.others, 4);
  assert.equal(
    runs.length,
    6,
    "two setups and four others started, the rest wait",
  );

  // Finish them one at a time: the queue drains in order, caps never exceeded.
  for (let round = 0; round < 20 && runs.length < 11; round += 1) {
    const [id] = [...gates.keys()].filter(
      (key) =>
        gates.get(key) && world.runtime.jobs.get(key).status === "running",
    );
    if (id === undefined) break;
    gates.get(id).resolve();
    gates.delete(id);
    await flush(10);
  }
  for (const gate of gates.values()) gate.resolve();
  await run;
  assert.equal(runs.length, 11);
  assert.ok(high.setup <= 2 && high.others <= 4, JSON.stringify(high));
  assert.equal(new Set(runs).size, 11, "no job started twice");
  void setups;
  void others;
});

test("one failing job, poll and cleanup never stop the others or throw out of the alarm", async () => {
  const world = await world0();
  const bad = enqueue(world, "setup", 1);
  const good = enqueue(world, "setup", 2);
  const polled = enqueue(world, "push", 1);
  world.runtime.jobs.claim(polled.id);
  world.runtime.jobs.recordIntent(polled.id, "push-environment", "d");
  world.runtime.jobs.recordOperation(polled.id, "push-environment", "op");
  world.runtime.jobs.beginObserving(polled.id, {
    deadlineAt: world.now() + 3600_000,
    firstPollAt: world.now(),
  });
  const obligation = world.runtime.ledger.record({
    provider: "hostinger",
    kind: "hostinger-helper",
    subject: "env",
    dueAt: world.now(),
  });
  const errors = [];
  const report = await scheduler(
    world,
    {
      run: async (job) => {
        if (job.id === bad.id) throw new Error("runner bug");
        world.runtime.jobs.finish(job.id, {
          status: "succeeded",
          message: "fine",
        });
      },
      poll: async () => {
        throw new Error("poll bug");
      },
      cleanup: async () => {
        throw new Error("cleanup bug");
      },
    },
    { onError: (where, error) => errors.push([where, error.message]) },
  ).runUntil(world.now() + 5 * 60_000);

  assert.equal(world.runtime.jobs.get(good.id).status, "succeeded");
  const failed = world.runtime.jobs.get(bad.id);
  assert.equal(
    failed.status,
    "failed",
    "nothing was dispatched, so nothing is unconfirmed",
  );
  assert.equal(failed.result.code, "internal_error");
  assert.ok(errors.some(([where]) => where === "run"));
  assert.ok(errors.some(([where]) => where === "poll"));
  assert.ok(errors.some(([where]) => where === "cleanup"));
  // The failed cleanup was recorded and backed off, not dropped.
  const kept = world.runtime.ledger.get(obligation.id);
  assert.ok(kept.attempts >= 1);
  assert.match(kept.lastError, /unexpected internal error/);
  assert.ok(report.started === 2);
});

test("the deadline aborts every signal and settles by the store's rules", async () => {
  const world = await world0();
  const dispatched = enqueue(world, "restore", 1);
  const untouched = enqueue(world, "setup", 1);
  const aborted = [];
  const report = await scheduler(
    world,
    {
      run: async (job, signal) => {
        if (job.id === dispatched.id)
          world.runtime.jobs.recordIntent(job.id, "restore-backup", "d");
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted.push(job.id);
            reject(signal.reason);
          });
        });
      },
    },
    { tickMs: 5000, graceMs: 2000 },
  ).runUntil(world.now() + 60_000);

  assert.equal(report.deadlineReached, true);
  assert.deepEqual(report.forceSettled, []);
  assert.deepEqual(aborted.sort(), [dispatched.id, untouched.id].sort());
  assert.equal(
    world.runtime.jobs.get(dispatched.id).status,
    "needs_verification",
    "something was sent: outcome unknown",
  );
  assert.equal(
    world.runtime.jobs.get(untouched.id).status,
    "failed",
    "nothing was sent: failed",
  );
  assert.equal(world.runtime.jobs.get(untouched.id).result.code, "timeout");
});

test("a runner that ignores its signal is force-settled after the grace, and cleanup is attempted", async () => {
  const world = await world0();
  const stuck = enqueue(world, "setup", 1);
  world.runtime.ledger.record({
    jobId: stuck.id,
    provider: "hostinger",
    kind: "hostinger-helper",
    subject: "env",
    payload: new Uint8Array([1, 2, 3]),
  });
  const cleaned = [];
  const report = await scheduler(
    world,
    {
      run: async (job) => {
        world.runtime.jobs.recordIntent(job.id, "setup-novamira", "d");
        await forever();
      },
      cleanup: async (obligation) => {
        cleaned.push(obligation.kind);
        world.runtime.ledger.clear(obligation.id);
      },
    },
    { tickMs: 5000, graceMs: 3000 },
  ).runUntil(world.now() + 30_000);
  assert.deepEqual(report.forceSettled, [stuck.id]);
  assert.equal(world.runtime.jobs.get(stuck.id).status, "needs_verification");
  assert.deepEqual(
    cleaned,
    ["hostinger-helper"],
    "cleanup ran once the job stopped running",
  );
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(report.cleaned, 1);
});

test("an obligation is not worked while its job is still running", async () => {
  const world = await world0();
  const job = enqueue(world, "setup", 1);
  world.runtime.ledger.record({
    jobId: job.id,
    provider: "hostinger",
    kind: "hostinger-helper",
    subject: "env",
  });
  const gate = deferred();
  const cleaned = [];
  const run = scheduler(
    world,
    {
      run: () => gate.promise,
      cleanup: async (obligation) => {
        cleaned.push(obligation.id);
        world.runtime.ledger.clear(obligation.id);
      },
    },
    { tickMs: 1000 },
  ).runUntil(world.now() + 120_000);
  while (world.now() < START_PLUS(world, 30_000)) await flush(1);
  assert.deepEqual(cleaned, []);
  gate.resolve();
  world.runtime.jobs.finish(job.id, { status: "succeeded", message: "done" });
  await run;
  assert.equal(cleaned.length, 1, "worked once the job ended");
});

function START_PLUS(world, ms) {
  START_PLUS.base ??= world.now();
  return START_PLUS.base + ms;
}

test("cancel aborts exactly one job's signal and the runner settles it", async () => {
  const world = await world0();
  const first = enqueue(world, "setup", 1);
  const second = enqueue(world, "setup", 2);
  const finished = [];
  const instance = scheduler(
    world,
    {
      run: async (job, signal) => {
        if (job.id === first.id) {
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          );
        }
        finished.push(job.id);
        world.runtime.jobs.finish(job.id, {
          status: "succeeded",
          message: "ok",
        });
      },
    },
    { tickMs: 1000 },
  );
  const run = instance.runUntil(world.now() + 120_000);
  await flush(10);
  assert.deepEqual(
    instance.running(),
    [first.id],
    "the second finished at once",
  );
  assert.equal(instance.cancel("not-running"), false);
  assert.equal(instance.cancel(first.id), true);
  await run;
  assert.deepEqual(finished, [second.id]);
  assert.equal(world.runtime.jobs.get(first.id).status, "failed");
  assert.match(world.runtime.jobs.get(first.id).message, /cancelled/);
});

test("work that is perpetually due but unclaimable does not spin until the deadline", async () => {
  const world = await world0();
  const sleeps = world.sleep.sleeps;
  const report = await createJobScheduler({
    jobs: world.runtime.jobs,
    ledger: world.runtime.ledger,
    maintenance: { sweep: () => undefined, nextWakeAt: () => world.now() },
    handlers: {
      run: async () => undefined,
      poll: async () => undefined,
      cleanup: async () => undefined,
    },
    now: world.now,
    sleep: world.sleep,
  }).runUntil(world.now() + 14 * 60_000);
  assert.equal(report.deadlineReached, false);
  assert.ok(sleeps.length <= 6, String(sleeps.length));
});

test("a store failure inside a pass is diagnostics, not an alarm failure", async () => {
  const world = await world0();
  const errors = [];
  const report = await createJobScheduler({
    jobs: {
      ...world.runtime.jobs,
      claimNextBatch: () => {
        throw new Error("sqlite busy");
      },
      claimDuePolls: () => [],
      heartbeatOwned: () => {
        throw new Error("sqlite busy");
      },
      settleFailure: () => undefined,
      appendEvent: () => false,
      get: () => undefined,
    },
    ledger: { leaseDue: () => [], recordAttempt: () => undefined },
    maintenance: {
      sweep: () => {
        throw new Error("sweep failed");
      },
      nextWakeAt: () => null,
    },
    handlers: {
      run: async () => undefined,
      poll: async () => undefined,
      cleanup: async () => undefined,
    },
    now: world.now,
    sleep: fakeSleep(world.now),
    claimMarginMs: 0,
    onError: (where) => errors.push(where),
  }).runUntil(world.now() + 60_000);
  assert.ok(report.passes >= 1);
  assert.ok(
    errors.includes("heartbeat") &&
      errors.includes("sweep") &&
      errors.includes("claim"),
  );
});

test("each pass refreshes heartbeats before the sweeper can judge them", async () => {
  const world = await world0();
  const calls = [];
  await createJobScheduler({
    jobs: {
      ...world.runtime.jobs,
      claimNextBatch: () => [],
      claimDuePolls: () => [],
      heartbeatOwned: () => {
        calls.push("heartbeat");
        return [];
      },
      settleFailure: () => undefined,
      appendEvent: () => false,
      get: () => undefined,
    },
    ledger: { leaseDue: () => [], recordAttempt: () => undefined },
    maintenance: {
      sweep: () => {
        calls.push("sweep");
      },
      nextWakeAt: () => null,
    },
    handlers: {
      run: async () => undefined,
      poll: async () => undefined,
      cleanup: async () => undefined,
    },
    now: world.now,
    sleep: world.sleep,
  }).runUntil(world.now() + 60_000);
  assert.deepEqual(calls.slice(0, 2), ["heartbeat", "sweep"]);
});

test("nothing is claimed in the last minutes of the alarm: the job stays queued for the next one", async () => {
  const world = await world0();
  const job = enqueue(world, "setup", 1);
  const started = [];
  const report = await scheduler(
    world,
    { run: async (claimed) => started.push(claimed.id) },
    { claimMarginMs: 180_000 },
  ).runUntil(world.now() + 120_000);
  assert.deepEqual(started, []);
  assert.equal(report.started, 0);
  assert.equal(world.runtime.jobs.get(job.id).status, "queued");
  // Due now: the next alarm is armed at once, and it has the whole budget.
  assert.ok(world.runtime.maintenance.nextWakeAt() <= world.now());
  const fresh = await scheduler(
    world,
    {
      run: async (claimed) => {
        started.push(claimed.id);
        world.runtime.jobs.finish(claimed.id, {
          status: "succeeded",
          message: "ok",
        });
      },
    },
    { claimMarginMs: 180_000 },
  ).runUntil(world.now() + 14 * 60_000);
  assert.deepEqual(started, [job.id]);
  assert.equal(fresh.started, 1);
});
