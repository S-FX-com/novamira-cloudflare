// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { JOB_ACTIVE_PREDICATE_V2 } from "../dist/cloudflare/do/migrations/002-runtime.js";
import {
  canTransition,
  DEFAULT_JOB_CAPS,
  JOB_KINDS,
  JOB_LIMITS,
  JOB_STATUSES,
  JobStore,
  jobPool,
  jobScope,
  observeDelayMs,
  verifyDelayMs,
} from "../dist/cloudflare/do/stores/jobs.js";
import { StoreLimitError } from "../dist/cloudflare/do/stores/runtime-util.js";
import {
  actor,
  rows,
  twoConnections,
  world,
} from "./cloudflare-runtime-harness.mjs";

const who = actor("alice");

function seed(kind, target, overrides = {}) {
  return {
    kind,
    profile: "kinsta-main",
    targetEnvId: target,
    actor: who,
    input: { target },
    ...overrides,
  };
}

/** Enqueue and claim in one step; returns the running job. */
function running(w, kind = "push", target = "env-live", overrides = {}) {
  const queued = w.jobs.enqueue(seed(kind, target, overrides));
  assert.equal(queued.ok, true, JSON.stringify(queued));
  const job = w.jobs.claim(queued.job.id);
  assert.ok(job, "claimed");
  return job;
}

/* -------------------------------------------------------------------------- */
/* Status machine                                                              */
/* -------------------------------------------------------------------------- */

test("the status machine matches the design table", () => {
  const allowed = {
    queued: ["running", "failed"],
    running: ["observing", "succeeded", "failed", "needs_verification"],
    observing: ["succeeded", "failed", "needs_verification"],
    needs_verification: ["succeeded", "failed"],
    succeeded: [],
    failed: [],
  };
  for (const from of JOB_STATUSES)
    for (const to of JOB_STATUSES)
      assert.equal(
        canTransition(from, to),
        allowed[from].includes(to),
        `${from} -> ${to}`,
      );
  // Never re-queued, in particular.
  for (const from of JOB_STATUSES)
    assert.equal(canTransition(from, "queued"), false);
});

test("scopes and pools", () => {
  assert.deepEqual(
    JOB_KINDS.map((kind) => [kind, jobScope(kind), jobPool(kind)]),
    [
      ["setup", "setup", "setup"],
      ["push", "push", "others"],
      ["restore", "restore", "others"],
      ["backup-create", "restore", "others"],
    ],
  );
  assert.deepEqual(DEFAULT_JOB_CAPS, { setup: 2, others: 4 });
});

test("enqueue -> claim -> observe -> succeed walks the happy path", () => {
  const w = world();
  const queued = w.jobs.enqueue(seed("push", "env-live"));
  assert.equal(queued.ok, true);
  assert.equal(queued.job.status, "queued");
  const claimed = w.jobs.claim(queued.job.id);
  assert.equal(claimed.status, "running");
  assert.equal(claimed.startedAt, w.now());
  assert.equal(w.jobs.claim(queued.job.id), undefined, "a second claim loses");
  assert.deepEqual(w.jobs.recordIntent(claimed.id, "dispatch", "digest-1"), {
    state: "proceed",
  });
  assert.deepEqual(w.jobs.recordOperation(claimed.id, "dispatch", "op-1"), {
    applied: true,
  });
  const observing = w.jobs.beginObserving(claimed.id, {
    deadlineAt: w.now() + 86_400_000,
    state: { cursor: 1 },
    message: "Waiting for the provider.",
  });
  assert.equal(observing.applied, true);
  assert.equal(observing.job.status, "observing");
  assert.equal(observing.job.nextPollAt, w.now() + observeDelayMs(0));
  assert.equal(observing.job.operationId, "op-1");
  assert.deepEqual(observing.job.state, { cursor: 1 });
  const done = w.jobs.finish(claimed.id, {
    status: "succeeded",
    message: "Push completed.",
  });
  assert.equal(done.applied, true);
  assert.equal(done.job.status, "succeeded");
  assert.equal(done.job.finishedAt, w.now());
  assert.equal(done.job.nextPollAt, null);
  // Terminal: nothing moves it again.
  assert.equal(
    w.jobs.finish(claimed.id, { status: "failed", message: "x" }).applied,
    false,
  );
  assert.equal(w.jobs.get(claimed.id).status, "succeeded");
});

test("illegal transitions are refused, not applied", () => {
  const w = world();
  const queued = w.jobs.enqueue(seed("push", "env-live")).job;
  // queued cannot be finished, observed or resolved.
  assert.deepEqual(
    w.jobs.finish(queued.id, { status: "succeeded", message: "x" }),
    {
      applied: false,
      reason: "not_running",
    },
  );
  assert.equal(
    w.jobs.beginObserving(queued.id, { deadlineAt: 1 }).applied,
    false,
  );
  assert.equal(
    w.jobs.resolveVerification(queued.id, {
      outcome: "succeeded",
      message: "x",
      resolvedBy: "operator",
    }).applied,
    false,
  );
  assert.equal(w.jobs.get(queued.id).status, "queued");
  // running cannot be resolved (only needs_verification can).
  w.jobs.claim(queued.id);
  assert.equal(
    w.jobs.resolveVerification(queued.id, {
      outcome: "succeeded",
      message: "x",
      resolvedBy: "operator",
    }).applied,
    false,
  );
  // A job that is not running cannot record an intent or heartbeat.
  const other = w.jobs.enqueue(seed("push", "env-other")).job;
  assert.deepEqual(w.jobs.recordIntent(other.id, "s", "d"), {
    state: "refused",
    reason: "not_running",
  });
  assert.equal(w.jobs.heartbeat(other.id), false);
});

test("a queued job can only end by failing", () => {
  const w = world();
  w.jobs.enqueue(seed("push", "env-live"));
  w.now.advance(JOB_LIMITS.queuedTtlMs);
  const result = w.jobs.sweep();
  assert.equal(result.neverStarted.length, 1);
  assert.equal(w.jobs.get(result.neverStarted[0]).status, "failed");
});

/* -------------------------------------------------------------------------- */
/* Enqueue, conflicts, capacity                                                */
/* -------------------------------------------------------------------------- */

test("enqueue refuses a second job on a busy target, or returns the existing one for setup", () => {
  const w = world();
  const first = w.jobs.enqueue(seed("push", "env-live"));
  const second = w.jobs.enqueue(seed("push", "env-live"));
  assert.deepEqual(
    { ok: second.ok, reason: second.reason, activeJobId: second.activeJobId },
    { ok: false, reason: "conflict", activeJobId: first.job.id },
  );
  const setup = w.jobs.enqueue(seed("setup", "env-a"), {
    onActive: "return-existing",
  });
  const again = w.jobs.enqueue(seed("setup", "env-a"), {
    onActive: "return-existing",
  });
  assert.equal(setup.created, true);
  assert.equal(again.ok, true);
  assert.equal(again.created, false);
  assert.equal(again.job.id, setup.job.id);
  // A different environment is independent.
  assert.equal(w.jobs.enqueue(seed("setup", "env-b")).created, true);
});

test("enqueue validates its target so the integrity guard is never the control flow", () => {
  const w = world();
  assert.throws(() => w.jobs.enqueue(seed("push", "")), StoreLimitError);
  assert.throws(
    () => w.jobs.enqueue({ ...seed("push", "e"), profile: "  " }),
    StoreLimitError,
  );
  assert.throws(() => w.jobs.enqueue(seed("nope", "e")), StoreLimitError);
  assert.throws(
    () => w.jobs.enqueue(seed("push", "e", { id: "bad id!" })),
    StoreLimitError,
  );
});

test("setup capacity is 32 live jobs", () => {
  const w = world();
  for (let n = 0; n < JOB_LIMITS.maxActive.setup; n += 1)
    assert.equal(w.jobs.enqueue(seed("setup", `env-${String(n)}`)).ok, true);
  const full = w.jobs.enqueue(seed("setup", "env-extra"));
  assert.deepEqual(
    { ok: full.ok, reason: full.reason },
    { ok: false, reason: "capacity" },
  );
});

test("a push needs_verification holds the target; restore, backup and setup do not", () => {
  for (const [kind, holds] of [
    ["push", true],
    ["restore", false],
    ["backup-create", false],
    ["setup", false],
  ]) {
    const w = world();
    const job = running(w, kind, "env-1");
    w.jobs.finish(job.id, { status: "needs_verification", message: "?" });
    assert.equal(
      w.jobs.findActive(jobScope(kind), "kinsta-main", "env-1") !== undefined,
      holds,
      kind,
    );
    assert.equal(w.jobs.enqueue(seed(kind, "env-1")).ok, !holds, kind);
  }
});

test("restore and backup-create conflict with each other on one target", () => {
  const w = world();
  assert.equal(w.jobs.enqueue(seed("restore", "env-1")).ok, true);
  assert.equal(w.jobs.enqueue(seed("backup-create", "env-1")).ok, false);
  assert.equal(w.jobs.enqueue(seed("push", "env-1")).ok, true);
});

/* -------------------------------------------------------------------------- */
/* Claiming and concurrency                                                    */
/* -------------------------------------------------------------------------- */

test("claimNextBatch is FIFO and respects the limit", () => {
  const w = world();
  const ids = [];
  for (const target of ["a", "b", "c", "d"]) {
    ids.push(w.jobs.enqueue(seed("push", target)).job.id);
    w.now.advance(10);
  }
  const batch = w.jobs.claimNextBatch(2);
  assert.deepEqual(
    batch.map((job) => job.id),
    ids.slice(0, 2),
  );
  assert.deepEqual(
    w.jobs.claimNextBatch(10).map((job) => job.id),
    ids.slice(2),
  );
  assert.deepEqual(w.jobs.claimNextBatch(10), []);
  assert.deepEqual(w.jobs.claimNextBatch(0), []);
});

test("per-kind caps: setup <= 2, everything else <= 4 in total", () => {
  const w = world();
  for (let n = 0; n < 4; n += 1) w.jobs.enqueue(seed("setup", `s${String(n)}`));
  for (const [kind, count] of [
    ["push", 3],
    ["restore", 3],
  ])
    for (let n = 0; n < count; n += 1)
      w.jobs.enqueue(seed(kind, `${kind}${String(n)}`));
  const first = w.jobs.claimNextBatch(50);
  const byPool = (jobs) => ({
    setup: jobs.filter((job) => job.kind === "setup").length,
    others: jobs.filter((job) => job.kind !== "setup").length,
  });
  assert.deepEqual(byPool(first), { setup: 2, others: 4 });
  // Nothing more while those run.
  assert.deepEqual(w.jobs.claimNextBatch(50), []);
  // Finishing one frees exactly one slot in its pool.
  const finishedOther = first.find((job) => job.kind !== "setup");
  w.jobs.finish(finishedOther.id, { status: "succeeded", message: "ok" });
  const next = w.jobs.claimNextBatch(50);
  assert.deepEqual(byPool(next), { setup: 0, others: 1 });
  const finishedSetup = first.find((job) => job.kind === "setup");
  w.jobs.finish(finishedSetup.id, { status: "failed", message: "no" });
  assert.deepEqual(byPool(w.jobs.claimNextBatch(50)), { setup: 1, others: 0 });
});

test("observing holds no slot: four 24 h pushes cannot starve a restore", () => {
  const w = world();
  for (let n = 0; n < 4; n += 1) {
    const job = running(w, "push", `slow-${String(n)}`);
    w.jobs.recordIntent(job.id, "dispatch", "d");
    w.jobs.recordOperation(job.id, "dispatch", `op-${String(n)}`);
    w.jobs.beginObserving(job.id, { deadlineAt: w.now() + 86_400_000 });
  }
  w.jobs.enqueue(seed("restore", "env-restore"));
  const batch = w.jobs.claimNextBatch(4);
  assert.deepEqual(
    batch.map((job) => job.kind),
    ["restore"],
  );
});

test("two instances over one database never claim the same job", () => {
  const pair = twoConnections();
  try {
    for (let n = 0; n < 12; n += 1)
      pair.first.jobs.enqueue(seed("restore", `env-${String(n)}`));
    const wide = { setup: 100, others: 100 };
    const claimed = [];
    for (let round = 0; round < 8; round += 1) {
      const store = round % 2 === 0 ? pair.first.jobs : pair.second.jobs;
      claimed.push(...store.claimNextBatch(2, wide).map((job) => job.id));
    }
    assert.equal(claimed.length, 12);
    assert.equal(new Set(claimed).size, 12, "no job claimed twice");
    assert.equal(
      rows(pair.first.sql, "SELECT * FROM jobs WHERE status = 'running'")
        .length,
      12,
    );
    const owners = new Set(
      rows(pair.first.sql, "SELECT run_token FROM jobs").map(
        (row) => row.run_token,
      ),
    );
    assert.equal(owners.size, 2, "each instance stamped its own token");
  } finally {
    pair.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Liveness, sweeper, orphans                                                  */
/* -------------------------------------------------------------------------- */

test("heartbeat keeps a job alive; a stale running job becomes needs_verification, never queued", () => {
  const w = world();
  const job = running(w);
  w.now.advance(JOB_LIMITS.heartbeatTtlMs - 1);
  assert.equal(w.jobs.heartbeat(job.id), true);
  w.now.advance(JOB_LIMITS.heartbeatTtlMs - 1);
  assert.deepEqual(
    w.jobs.sweep().interrupted,
    [],
    "a fresh heartbeat protects it",
  );
  w.now.advance(2);
  const swept = w.jobs.sweep();
  assert.deepEqual(swept.interrupted, [job.id]);
  const after = w.jobs.get(job.id);
  assert.equal(after.status, "needs_verification");
  assert.match(after.message, /nothing was re-sent/u);
  assert.equal(after.finishedAt, null, "unresolved, not finished");
  assert.deepEqual(w.jobs.claimNextBatch(10), [], "never re-queued");
  assert.equal(w.jobs.claim(job.id), undefined);
});

test("a zombie runner is refused after the sweeper declared its job unverified", () => {
  const w = world();
  const job = running(w);
  assert.equal(w.jobs.recordIntent(job.id, "step-1", "d1").state, "proceed");
  w.now.advance(JOB_LIMITS.heartbeatTtlMs + 1);
  w.jobs.sweep();
  assert.equal(w.jobs.get(job.id).status, "needs_verification");
  // Every write the slow runner attempts is refused.
  assert.equal(w.jobs.heartbeat(job.id), false);
  assert.deepEqual(w.jobs.recordIntent(job.id, "step-2", "d2"), {
    state: "refused",
    reason: "not_running",
  });
  assert.equal(
    w.jobs.finish(job.id, { status: "succeeded", message: "late" }).applied,
    false,
  );
  assert.equal(
    w.jobs.beginObserving(job.id, { deadlineAt: w.now() + 1 }).applied,
    false,
  );
  assert.equal(
    w.jobs.saveState(job.id, { a: 1 }),
    true,
    "state on an unverified job is allowed",
  );
  assert.equal(w.jobs.get(job.id).status, "needs_verification");
  // Evidence is still recorded: a late operation id schedules a recheck.
  assert.equal(w.jobs.get(job.id).nextPollAt, null);
  assert.deepEqual(w.jobs.recordOperation(job.id, "step-1", "late-op"), {
    applied: true,
  });
  const verified = w.jobs.get(job.id);
  assert.equal(verified.operationId, "late-op");
  assert.equal(verified.nextPollAt, w.now() + JOB_LIMITS.verifyFirstMs);
});

test("interruptOrphans (a new Durable Object instance) turns another instance's running jobs into needs_verification", () => {
  const pair = twoConnections();
  try {
    const job = pair.first.jobs.enqueue(seed("push", "env-live")).job;
    pair.first.jobs.claim(job.id);
    // The second instance starts up: the first is gone.
    const orphans = pair.second.jobs.interruptOrphans();
    assert.deepEqual(orphans, [job.id]);
    assert.equal(pair.second.jobs.get(job.id).status, "needs_verification");
    // Its own running jobs are not orphans.
    const mine = pair.second.jobs.enqueue(seed("push", "env-2")).job;
    pair.second.jobs.claim(mine.id);
    assert.deepEqual(pair.second.jobs.interruptOrphans(), []);
    // The dead instance's runner is refused.
    assert.equal(pair.first.jobs.heartbeat(job.id), false);
  } finally {
    pair.cleanup();
  }
});

test("heartbeatOwned refreshes only this instance's running jobs", () => {
  const pair = twoConnections();
  try {
    const a = pair.first.jobs.enqueue(seed("push", "a")).job;
    const b = pair.second.jobs.enqueue(seed("push", "b")).job;
    pair.first.jobs.claim(a.id);
    pair.second.jobs.claim(b.id);
    pair.now.advance(1000);
    assert.deepEqual(pair.first.jobs.heartbeatOwned(), [a.id]);
    assert.equal(pair.first.jobs.get(a.id).heartbeatAt, pair.now());
    assert.notEqual(pair.first.jobs.get(b.id).heartbeatAt, pair.now());
  } finally {
    pair.cleanup();
  }
});

test("an observing job past its deadline becomes needs_verification", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.beginObserving(job.id, { deadlineAt: w.now() + 86_400_000 });
  w.now.advance(86_399_999);
  assert.deepEqual(w.jobs.sweep().expired, []);
  w.now.advance(1);
  assert.deepEqual(w.jobs.sweep().expired, [job.id]);
  const after = w.jobs.get(job.id);
  assert.equal(after.status, "needs_verification");
  assert.equal(after.nextPollAt, w.now() + JOB_LIMITS.verifyFirstMs);
});

/* -------------------------------------------------------------------------- */
/* At-most-once intents                                                        */
/* -------------------------------------------------------------------------- */

test("an intent without an operation id is never re-sent: re-entry answers needs_verification", () => {
  const w = world();
  const job = running(w);
  assert.deepEqual(w.jobs.recordIntent(job.id, "install", "digest-A"), {
    state: "proceed",
  });
  assert.equal(w.jobs.hasDispatched(job.id), true);
  // The process died before recordOperation; the same step is entered again.
  const again = w.jobs.recordIntent(job.id, "install", "digest-A");
  assert.deepEqual(again, {
    state: "needs_verification",
    reason: "intent_without_operation",
  });
  const after = w.jobs.get(job.id);
  assert.equal(after.status, "needs_verification");
  assert.match(
    w.jobs.events(job.id).at(-1).message,
    /operation was never recorded/u,
  );
});

test("with an operation id, re-entry reports already_dispatched; a different digest is unverified", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "install", "digest-A");
  assert.deepEqual(w.jobs.recordOperation(job.id, "install", "op-9"), {
    applied: true,
  });
  assert.deepEqual(w.jobs.recordIntent(job.id, "install", "digest-A"), {
    state: "already_dispatched",
    operationId: "op-9",
  });
  assert.equal(
    w.jobs.get(job.id).status,
    "running",
    "observing it is the caller's move",
  );
  assert.deepEqual(w.jobs.recordIntent(job.id, "install", "digest-B"), {
    state: "needs_verification",
    reason: "digest_mismatch",
  });
  assert.equal(w.jobs.get(job.id).status, "needs_verification");
});

test("recordOperation needs an intent and records one operation per step", () => {
  const w = world();
  const job = running(w);
  assert.deepEqual(w.jobs.recordOperation(job.id, "nope", "op"), {
    applied: false,
    reason: "no_intent",
  });
  w.jobs.recordIntent(job.id, "s", "d");
  assert.deepEqual(w.jobs.recordOperation(job.id, "s", "op-1"), {
    applied: true,
  });
  assert.deepEqual(w.jobs.recordOperation(job.id, "s", "op-1"), {
    applied: true,
  });
  assert.deepEqual(w.jobs.recordOperation(job.id, "s", "op-2"), {
    applied: false,
    reason: "operation_already_recorded",
  });
  assert.equal(w.jobs.get(job.id).operationId, "op-1");
});

test("settleFailure: before any dispatch the job failed; after one it needs verification", () => {
  const w = world();
  const clean = running(w, "push", "a");
  const dirty = running(w, "push", "b");
  w.jobs.recordIntent(dirty.id, "dispatch", "d");
  assert.equal(
    w.jobs.settleFailure(clean.id, {
      message: "The push changed after planning.",
    }).job.status,
    "failed",
  );
  const unsure = w.jobs.settleFailure(dirty.id, {
    message: "Lost response",
    result: { code: "network_error", message: "Lost response" },
  });
  assert.equal(unsure.job.status, "needs_verification");
  assert.deepEqual(unsure.job.result, {
    code: "network_error",
    message: "Lost response",
  });
});

/* -------------------------------------------------------------------------- */
/* Observing, polling, verification                                            */
/* -------------------------------------------------------------------------- */

test("poll backoff is 5 s, 10 s, 20 s, 40 s, then 60 s", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 30].map(observeDelayMs),
    [5000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000],
  );
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 30].map(verifyDelayMs),
    [60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000],
  );
});

test("claimDuePolls leases a due observation so two pollers never share it", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.beginObserving(job.id, { deadlineAt: w.now() + 86_400_000 });
  assert.deepEqual(w.jobs.claimDuePolls(5), [], "not due yet");
  w.now.advance(observeDelayMs(0));
  const [claimed] = w.jobs.claimDuePolls(5);
  assert.equal(claimed.id, job.id);
  assert.deepEqual(w.jobs.claimDuePolls(5), [], "leased");
  // The lease expires if the poller dies, and the job is polled again.
  w.now.advance(JOB_LIMITS.pollLeaseMs);
  assert.equal(w.jobs.claimDuePolls(5).length, 1);
});

test("recordPoll counts, stores redacted state and backs off", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.beginObserving(job.id, { deadlineAt: w.now() + 86_400_000 });
  const expectations = [];
  for (let poll = 1; poll <= 6; poll += 1) {
    const before = w.now();
    const result = w.jobs.recordPoll(job.id, {
      state: { poll, token: "super-secret-value" },
      message: `Poll ${String(poll)}`,
    });
    assert.equal(result.applied, true);
    expectations.push(result.job.nextPollAt - before);
    assert.equal(result.job.pollCount, poll);
    assert.deepEqual(result.job.state, { poll, token: "[REDACTED]" });
    w.now.advance(1);
  }
  assert.deepEqual(
    expectations,
    [10_000, 20_000, 40_000, 60_000, 60_000, 60_000],
  );
  assert.equal(w.jobs.recordPoll("missing-job").applied, false);
});

test("an unverified push with an operation id is rechecked on a schedule that ends after 7 days", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.finish(job.id, {
    status: "needs_verification",
    message: "Lost response",
  });
  const first = w.jobs.get(job.id);
  assert.equal(first.nextPollAt, w.now() + JOB_LIMITS.verifyFirstMs);
  w.now.advance(JOB_LIMITS.verifyFirstMs);
  const [due] = w.jobs.claimDuePolls(3);
  assert.equal(due.id, job.id);
  assert.equal(due.status, "needs_verification");
  w.now.advance(JOB_LIMITS.verifyWindowMs);
  const stop = w.jobs.recordPoll(job.id, { message: "Still unknown." });
  assert.equal(stop.job.nextPollAt, null, "the platform stops rechecking");
  assert.equal(
    w.jobs.get(job.id).status,
    "needs_verification",
    "still unresolved",
  );
  assert.deepEqual(w.jobs.claimDuePolls(3), []);
  // Without an operation id there is nothing to poll at all.
  const noOp = running(w, "push", "env-2");
  w.jobs.finish(noOp.id, { status: "needs_verification", message: "?" });
  assert.equal(w.jobs.get(noOp.id).nextPollAt, null);
});

test("resolveVerification closes an unverified job and releases the target", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.finish(job.id, { status: "needs_verification", message: "?" });
  assert.equal(w.jobs.enqueue(seed("push", "env-live")).ok, false, "held");
  const resolved = w.jobs.resolveVerification(job.id, {
    outcome: "succeeded",
    message: "Push completed according to the hosting provider.",
    resolvedBy: "provider",
    result: { verified: true },
  });
  assert.equal(resolved.applied, true);
  assert.equal(resolved.job.status, "succeeded");
  assert.equal(resolved.job.finishedAt, w.now());
  assert.equal(resolved.job.nextPollAt, null);
  assert.deepEqual(resolved.job.result, { verified: true });
  assert.equal(w.jobs.enqueue(seed("push", "env-live")).ok, true, "released");
  assert.equal(
    w.jobs.resolveVerification(job.id, {
      outcome: "failed",
      message: "again",
      resolvedBy: "operator",
    }).applied,
    false,
    "a resolved job cannot be resolved again",
  );
  assert.match(
    w.jobs.events(job.id).at(-1).message,
    /Outcome resolved by provider: succeeded/u,
  );
});

/* -------------------------------------------------------------------------- */
/* Events, state, retention                                                    */
/* -------------------------------------------------------------------------- */

test("events are bounded to the newest 256 per job and redacted", () => {
  const w = world();
  const a = running(w, "setup", "env-a");
  const b = running(w, "setup", "env-b");
  for (let n = 0; n < 300; n += 1) {
    w.now.advance(1);
    assert.equal(w.jobs.appendEvent(a.id, "info", `step ${String(n)}`), true);
  }
  w.jobs.appendEvent(b.id, "info", "other job");
  const events = w.jobs.events(a.id);
  assert.equal(events.length, JOB_LIMITS.maxEventsPerJob);
  assert.equal(events[0].message, "step 44");
  assert.equal(events.at(-1).message, "step 299");
  assert.equal(
    w.jobs.events(b.id).length,
    1,
    "another job's events are untouched",
  );
  assert.equal(w.jobs.appendEvent("no-such-job", "info", "x"), false);
  w.jobs.appendEvent(
    a.id,
    "error",
    "failed with Authorization: Bearer abcdef0123456789",
  );
  assert.ok(!w.jobs.events(a.id).at(-1).message.includes("abcdef0123456789"));
  assert.deepEqual(
    w.jobs.events(a.id, events.at(-1).id).map((e) => e.level),
    ["error"],
  );
});

test("state and results are redacted before the write and rows stay under 1 MB", () => {
  const w = world();
  const job = running(w);
  assert.equal(
    w.jobs.saveState(job.id, {
      cursor: 3,
      apiKey: "sk-live-1234567890",
      nested: { password: "hunter2" },
    }),
    true,
  );
  const state = w.jobs.get(job.id).state;
  assert.equal(state.cursor, 3);
  assert.equal(state.apiKey, "[REDACTED]");
  assert.equal(state.nested.password, "[REDACTED]");
  assert.ok(
    !JSON.stringify(rows(w.sql, "SELECT state_json FROM jobs")).includes(
      "hunter2",
    ),
  );
  assert.throws(
    () => w.jobs.saveState(job.id, { blob: "x".repeat(1_000_001) }),
    StoreLimitError,
  );
  // A message with a secret-looking URL query is scrubbed too.
  w.jobs.setMessage(
    job.id,
    "Calling https://api.example.com/x?api_key=ABCDEFGH12345678",
  );
  assert.ok(!w.jobs.get(job.id).message.includes("ABCDEFGH12345678"));
  // saveState is refused for a finished job.
  w.jobs.finish(job.id, { status: "failed", message: "no" });
  assert.equal(w.jobs.saveState(job.id, { late: true }), false);
});

test("retention keeps the newest 32 finished jobs per kind and never evicts a live or blocking one", () => {
  const w = world();
  const live = running(w, "push", "live-1");
  const observing = running(w, "push", "live-2");
  w.jobs.recordIntent(observing.id, "dispatch", "d");
  w.jobs.recordOperation(observing.id, "dispatch", "op");
  w.jobs.beginObserving(observing.id, { deadlineAt: w.now() + 86_400_000 });
  const blocking = running(w, "push", "live-3");
  w.jobs.finish(blocking.id, { status: "needs_verification", message: "?" });
  const queued = w.jobs.enqueue(seed("push", "live-4")).job;
  const finished = [];
  for (let n = 0; n < 40; n += 1) {
    const job = running(w, "push", `done-${String(n)}`);
    w.jobs.appendEvent(job.id, "info", "event");
    w.jobs.recordIntent(job.id, "dispatch", "d");
    w.jobs.finish(job.id, {
      status: n % 2 === 0 ? "succeeded" : "failed",
      message: "x",
    });
    finished.push(job.id);
    w.now.advance(1);
  }
  const remaining = new Set(w.jobs.list({ limit: 500 }).map((job) => job.id));
  for (const id of [live.id, observing.id, blocking.id, queued.id])
    assert.ok(remaining.has(id), `live/blocking job ${id} survives`);
  const keptFinished = finished.filter((id) => remaining.has(id));
  assert.equal(keptFinished.length, JOB_LIMITS.retainFinishedPerKind);
  assert.deepEqual(
    keptFinished,
    finished.slice(-JOB_LIMITS.retainFinishedPerKind),
  );
  // Children of evicted jobs are gone too (no cascade, explicit deletes).
  assert.equal(
    rows(
      w.sql,
      "SELECT COUNT(*) AS n FROM job_events WHERE job_id = ?",
      finished[0],
    )[0].n,
    0,
  );
  assert.equal(
    rows(
      w.sql,
      "SELECT COUNT(*) AS n FROM job_steps WHERE job_id = ?",
      finished[0],
    )[0].n,
    0,
  );
  // Another kind's retention is independent.
  const restore = running(w, "restore", "r-1");
  w.jobs.finish(restore.id, { status: "succeeded", message: "ok" });
  assert.ok(w.jobs.get(restore.id));
});

test("a blocking needs_verification push survives any amount of traffic, so the replay guard cannot be evicted", () => {
  const w = world();
  const stuck = running(w, "push", "stuck-env");
  w.jobs.finish(stuck.id, { status: "needs_verification", message: "?" });
  for (let n = 0; n < 80; n += 1) {
    const job = running(w, "push", `churn-${String(n)}`);
    w.jobs.finish(job.id, { status: "succeeded", message: "ok" });
    w.now.advance(1);
  }
  w.now.advance(10 * 24 * 3600 * 1000);
  w.jobs.sweep();
  assert.equal(w.jobs.get(stuck.id).status, "needs_verification");
  assert.equal(w.jobs.enqueue(seed("push", "stuck-env")).ok, false);
});

test("sweep removes orphaned events and steps", () => {
  const w = world();
  w.sql.exec(
    "INSERT INTO job_events (job_id, at, level, message) VALUES ('ghost', 1, 'info', 'x')",
  );
  w.sql.exec(
    "INSERT INTO job_steps (job_id, step_id, request_digest, intent_at) VALUES ('ghost', 's', 'd', 1)",
  );
  w.jobs.sweep();
  assert.equal(rows(w.sql, "SELECT * FROM job_events").length, 0);
  assert.equal(rows(w.sql, "SELECT * FROM job_steps").length, 0);
});

/* -------------------------------------------------------------------------- */
/* Wake time                                                                   */
/* -------------------------------------------------------------------------- */

test("nextWakeAt is null when idle and tracks each kind of due work", () => {
  const w = world();
  assert.equal(w.jobs.nextWakeAt(), null);

  // A claimable queued job: now.
  const queued = w.jobs.enqueue(seed("push", "a")).job;
  assert.equal(w.jobs.nextWakeAt(), w.now());
  w.jobs.claim(queued.id);

  // A running job: its heartbeat deadline.
  assert.equal(w.jobs.nextWakeAt(), w.now() + JOB_LIMITS.heartbeatTtlMs);
  w.now.advance(1000);
  w.jobs.heartbeat(queued.id);
  assert.equal(w.jobs.nextWakeAt(), w.now() + JOB_LIMITS.heartbeatTtlMs);

  // An observing job: its next poll (earlier than its 24 h deadline).
  w.jobs.recordIntent(queued.id, "dispatch", "d");
  w.jobs.recordOperation(queued.id, "dispatch", "op");
  w.jobs.beginObserving(queued.id, { deadlineAt: w.now() + 86_400_000 });
  assert.equal(w.jobs.nextWakeAt(), w.now() + observeDelayMs(0));

  // The earliest of several: a second job observing sooner.
  const second = running(w, "push", "b");
  w.jobs.recordIntent(second.id, "dispatch", "d");
  w.jobs.recordOperation(second.id, "dispatch", "op2");
  w.jobs.beginObserving(second.id, {
    deadlineAt: w.now() + 86_400_000,
    firstPollAt: w.now() + 1000,
  });
  assert.equal(w.jobs.nextWakeAt(), w.now() + 1000);

  // Never earlier than now, even when a poll is overdue.
  w.now.advance(120_000);
  assert.equal(w.jobs.nextWakeAt(), w.now());
});

test("a queued job blocked only by a full cap does not by itself wake the alarm", () => {
  const w = world();
  for (let n = 0; n < 4; n += 1) running(w, "restore", `busy-${String(n)}`);
  w.jobs.enqueue(seed("restore", "waiting"));
  assert.equal(w.jobs.hasClaimable(), false);
  const wake = w.jobs.nextWakeAt();
  assert.notEqual(wake, w.now(), "not 'now'");
  assert.equal(
    wake,
    w.now() + JOB_LIMITS.heartbeatTtlMs,
    "the running jobs' heartbeat deadline",
  );
  // A setup job is in another pool and is claimable immediately.
  w.jobs.enqueue(seed("setup", "env-s"));
  assert.equal(w.jobs.hasClaimable(), true);
  assert.equal(w.jobs.nextWakeAt(), w.now());
});

test("an unverified job with an operation id wakes the alarm for its recheck", () => {
  const w = world();
  const job = running(w);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.finish(job.id, { status: "needs_verification", message: "?" });
  assert.equal(w.jobs.nextWakeAt(), w.now() + JOB_LIMITS.verifyFirstMs);
});

test("a queued job that never starts wakes the alarm at its queue TTL", () => {
  const w = world({ stores: { jobs: { caps: { setup: 0, others: 0 } } } });
  const queued = w.jobs.enqueue(seed("push", "a")).job;
  assert.equal(w.jobs.hasClaimable(), false);
  assert.equal(w.jobs.nextWakeAt(), queued.createdAt + JOB_LIMITS.queuedTtlMs);
});

test("counts reports every status", () => {
  const w = world();
  running(w, "push", "a");
  w.jobs.enqueue(seed("push", "b"));
  assert.deepEqual(w.jobs.counts(), {
    queued: 1,
    running: 1,
    observing: 0,
    succeeded: 0,
    failed: 0,
    needs_verification: 0,
  });
});

/* -------------------------------------------------------------------------- */
/* Schema                                                                      */
/* -------------------------------------------------------------------------- */

test("the active-job unique index is built from the exported predicate", () => {
  const w = world();
  const [index] = rows(
    w.sql,
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'jobs_one_active_per_target'",
  );
  assert.ok(index.sql.includes(JOB_ACTIVE_PREDICATE_V2));
  assert.match(index.sql, /UNIQUE INDEX/iu);
});

test("migration 2 does not depend on migration 1 and declares no foreign keys", () => {
  const w = world();
  const ddl = rows(w.sql, "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL")
    .map((row) => row.sql)
    .join("\n");
  assert.ok(!/REFERENCES|ON DELETE/iu.test(ddl), "no foreign keys, no cascade");
  const tables = rows(
    w.sql,
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).map((row) => row.name);
  for (const expected of [
    "confirmations",
    "jobs",
    "job_events",
    "job_steps",
    "cleanup_ledger",
    "operation_receipts",
    "inventory_cache",
    "inventory_state",
    "sessions",
    "principals",
    "grants_index",
    "acknowledgements",
    "audit",
  ])
    assert.ok(tables.includes(expected), expected);
});

test("a JobStore built without options works with the real clock", () => {
  const w = world();
  const store = new JobStore(w.sql);
  const job = store.enqueue(seed("push", "wall-clock")).job;
  assert.ok(Math.abs(job.createdAt - Date.now()) < 5000);
});
