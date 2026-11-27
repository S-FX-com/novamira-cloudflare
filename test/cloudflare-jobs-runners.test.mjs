// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The push and restore runners and the at-most-once protocol, end to end over
 * the real stores: queued -> running -> (intent, provider, operation) ->
 * observing -> succeeded | failed | needs_verification.
 *
 * Fault injection: a "crash" is a promise that never settles, after which the
 * instance is abandoned and a second instance (another owner token on the same
 * database) takes over, as a Durable Object restart would. At every boundary the
 * provider's mutating-call count must never exceed one.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CliError } from "../dist/errors.js";

import {
  deferred,
  failedStatus,
  fakeSleep,
  flush,
  forever,
  human,
  jobsWorld,
  makeClock,
  makeProvider,
  ROUTE,
  runningStatus,
} from "./cloudflare-jobs-harness.mjs";

const ALICE = human("alice");

async function queuePush(world, actor = ALICE) {
  const planned = await world.ops.planPush(actor, { route: ROUTE.name });
  return world.ops.applyPush(actor, {
    confirmationId: planned.confirmationId,
  });
}

async function queueRestore(world, actor = ALICE) {
  const planned = await world.ops.planRestore(actor, {
    profile: "main",
    targetEnvironmentId: "env-live",
    backupId: "42",
    allContent: true,
    notifiedUserId: "user-7",
  });
  return world.ops.applyRestore(actor, {
    confirmationId: planned.confirmationId,
  });
}

const pushes = (provider) =>
  provider.requests.filter((request) => request.kind === "push-environment");

/**
 * Nothing about jobs needs the alarm any more. (Housekeeping for old audit rows
 * and receipts may still be armed, but only for a time far in the future.)
 */
function assertIdle(world) {
  const at = world.engine.nextWakeAt();
  assert.ok(at === null || at - world.now() > 24 * 60 * 60_000, String(at));
}

/** Move to the next time the alarm wants to run, then run it. */
async function nextAlarm(world, engine = world.engine) {
  const at = engine.nextWakeAt();
  assert.notEqual(at, null, "an alarm was expected to be pending");
  if (at > world.now()) world.now.set(at);
  await engine.runAlarm();
}

/* -------------------------------------------------------------------------- */
/* Happy paths                                                                 */
/* -------------------------------------------------------------------------- */

test("a push runs once, is verified, and the journal agrees", async () => {
  const world = await jobsWorld();
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();

  assert.equal(pushes(world.provider).length, 1);
  assert.deepEqual(pushes(world.provider)[0].body, {
    source_env_id: "env-staging",
    target_env_id: "env-live",
    push_db: true,
    push_files: false,
    run_search_and_replace: false,
  });
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "succeeded");
  assert.match(job.message, /completed according to the hosting provider/);
  assert.equal(job.operationId, "op-1");
  assert.equal(world.runtime.jobs.hasDispatched(jobId), true);
  const [entry] = await world.core.history.list("main");
  assert.equal(entry.action, "push-environment");
  assert.equal(entry.status, "succeeded");
  assert.equal(entry.pushJobId, jobId);
  assert.equal(entry.actorOid, ALICE.oid);
  assert.equal(entry.channel, "dashboard");
  assert.equal(entry.operationId, "op-1");
});

test("a pending push is observed by alarm-driven reads, never re-sent", async () => {
  const provider = makeProvider();
  const world = await jobsWorld({ provider });
  provider.queueStatus(runningStatus("op-1")); // the immediate read
  provider.queueStatus(runningStatus("op-1")); // poll 1
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();

  let job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "observing");
  assert.match(job.message, /still in progress/);
  assert.equal(pushes(provider).length, 1);
  // Observing holds no concurrency slot and arms the alarm at the poll time.
  const first = world.engine.nextWakeAt();
  assert.equal(first - world.now(), 5000);

  await nextAlarm(world); // poll 1: still running -> backoff
  job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "observing");
  assert.equal(job.pollCount, 1);
  assert.equal(world.engine.nextWakeAt() - world.now(), 10_000);

  await nextAlarm(world); // poll 2: completed
  job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "succeeded");
  assert.equal(pushes(provider).length, 1, "no re-send, ever");
  assert.equal(provider.statusReads.length, 3);
  assertIdle(world);
});

test("a failed operation fails the job without unknowns", async () => {
  const provider = makeProvider();
  const world = await jobsWorld({ provider });
  provider.queueStatus(failedStatus("op-1"));
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed");
  assert.match(job.message, /provider reported that the push failed/);
  assert.equal(job.error ?? null, null);
  const [entry] = await world.core.history.list("main");
  assert.equal(entry.status, "failed");
  assert.equal(
    (await world.ops.getJob(ALICE, jobId)).error.code,
    "provider_error",
  );
});

test("unreadable provider status is 'could not check', never failure, and the window ends in needs_verification", async () => {
  const provider = makeProvider({
    onStatus: () => {
      throw new Error("network down");
    },
  });
  const world = await jobsWorld({
    provider,
    engine: {
      observeWindowMs: { push: 20 * 60_000 },
    },
  });
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(jobId).status, "observing");
  assert.match(world.runtime.jobs.get(jobId).message, /could not be checked/);
  for (let index = 0; index < 3; index += 1) await nextAlarm(world);
  assert.equal(world.runtime.jobs.get(jobId).status, "observing");
  world.now.advance(21 * 60_000);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.equal(pushes(provider).length, 1);
});

test("a push the provider answers without an operation id is unconfirmed, not failed", async () => {
  const provider = makeProvider({
    answer: (request) =>
      request.kind === "push-environment"
        ? { provider: "kinsta", action: "x", status: 202, raw: {} }
        : undefined,
  });
  const world = await jobsWorld({ provider });
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.match(job.message, /did not supply a verifiable operation/);
  assert.equal(pushes(provider).length, 1);
  // Holds the target: nothing else can be pushed there.
  await assert.rejects(world.ops.planPush(ALICE, { route: ROUTE.name }), {
    code: "conflict",
  });
  // And it has no operation id to poll: no alarm is needed for it.
  assertIdle(world);
});

test("a saved route changed between apply and start fails the job before anything is sent", async () => {
  const world = await jobsWorld();
  const { jobId } = await queuePush(world);
  await world.core.config.upsertSavedPush({
    ...ROUTE,
    searchReplace: false,
    pushFiles: true,
  });
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed");
  assert.match(job.message, /push changed after planning/);
  assert.deepEqual(world.provider.mutatingCalls(), []);
  assert.equal(world.runtime.jobs.hasDispatched(jobId), false);
});

test("a prepare that no longer holds fails the job and sends nothing", async () => {
  const provider = makeProvider();
  const world = await jobsWorld({ provider });
  const { jobId } = await queuePush(world);
  provider.client = ((original) =>
    function () {
      const client = original.call(this);
      return {
        ...client,
        listEnvironments: async () => [],
      };
    })(provider.client);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed");
  assert.equal(pushes(provider).length, 0);
  assert.equal(world.runtime.jobs.hasDispatched(jobId), false);
});

test("a provider that refuses the push before sending anything is a failure, not an unknown outcome", async () => {
  const provider = makeProvider({
    onAction: (request) => {
      if (request.kind === "push-environment")
        throw new CliError(
          "provider_unsupported",
          "This plan does not include pushes.",
        );
    },
  });
  const world = await jobsWorld({ provider });
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed");
  assert.equal(job.result.code, "provider_unsupported");
  assert.match(job.message, /does not include pushes/);
  // The destination is free: nothing was applied, so nothing needs verifying.
  assert.ok((await world.ops.planPush(ALICE, { route: ROUTE.name })).plan);
  // An error that may have come after the request went out is the other kind.
  const unsure = makeProvider({
    onAction: (request) => {
      if (request.kind === "push-environment")
        throw new CliError("network_error", "The connection was reset.");
    },
  });
  const second = await jobsWorld({ provider: unsure });
  const { jobId: id } = await queuePush(second);
  await second.engine.runAlarm();
  assert.equal(second.runtime.jobs.get(id).status, "needs_verification");
});

test("a full journal ends the job failed, not holding the target", async () => {
  const world = await jobsWorld();
  const { jobId } = await queuePush(world);
  world.core.history.begin = async () => {
    throw new Error("journal full");
  };
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed", "history.begin precedes recordIntent");
  assert.equal(world.runtime.jobs.hasDispatched(jobId), false);
  assert.deepEqual(world.provider.mutatingCalls(), []);
  // The target is free again.
  assert.ok((await world.ops.planPush(ALICE, { route: ROUTE.name })).plan);
});

test("a restore keeps its journal workflow open until the provider confirms", async () => {
  const provider = makeProvider();
  const world = await jobsWorld({ provider });
  provider.queueStatus(runningStatus("op-1"));
  const { jobId } = await queueRestore(world);
  await world.engine.runAlarm();

  let job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "observing");
  assert.equal(
    provider.requests.filter((r) => r.kind === "restore-backup").length,
    1,
  );
  assert.deepEqual(
    provider.requests.find((r) => r.kind === "restore-backup").body,
    { backup_id: 42, notified_user_id: "user-7" },
  );
  let [entry] = await world.core.history.list("main");
  assert.equal(entry.workflowKind, "backup-restore");
  assert.equal(entry.workflowStatus, "running");
  assert.equal(entry.workflowId, job.workflowId);
  assert.ok(job.workflowId);

  await nextAlarm(world);
  job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "succeeded");
  assert.equal(job.message, "Your backup has been restored.");
  [entry] = await world.core.history.list("main");
  assert.equal(entry.workflowStatus, "succeeded");
  assert.equal(entry.status, "succeeded");
  assert.equal(
    provider.requests.some((r) => r.kind === "create-backup"),
    false,
  );
});

test("a restore whose backup left the catalog never sends and closes its workflow", async () => {
  const provider = makeProvider();
  const world = await jobsWorld({ provider });
  const { jobId } = await queueRestore(world);
  const original = provider.client.bind(provider);
  provider.client = () => ({
    ...original(),
    read: async (request) =>
      request.kind === "backups"
        ? { backups: [{ id: 7 }] }
        : original().read(request),
  });
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(jobId).status, "failed");
  assert.equal(
    provider.requests.some((r) => r.kind === "restore-backup"),
    false,
  );
});

test("backup creation starts the backup without waiting and observes it", async () => {
  const provider = makeProvider();
  const world = await jobsWorld({ provider });
  const planned = await world.ops.planBackupCreate(ALICE, {
    profile: "main",
    siteId: "site-1",
    envId: "env-live",
  });
  const { jobId } = await world.ops.applyBackupCreate(ALICE, {
    confirmationId: planned.confirmationId,
  });
  await world.engine.runAlarm();
  const request = provider.requests.find((r) => r.kind === "create-backup");
  assert.equal(request.wait, false);
  assert.equal(request.body.tag, planned.plan.tag);
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
});

/* -------------------------------------------------------------------------- */
/* Fault injection: the mutating-call count never exceeds one                  */
/* -------------------------------------------------------------------------- */

/**
 * Run a push on instance A until `crash` fires (the process "dies"), then start
 * instance B over the same database, let it recover and run its alarms.
 */
async function crashRig(hooks = {}) {
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const killable = async (ms, signal) =>
    dead.value ? forever() : base(ms, signal);
  const reached = deferred();
  const crash = async () => {
    dead.value = true;
    reached.resolve();
    await forever();
  };
  const provider = makeProvider({
    onAction: hooks.onAction?.(crash),
    afterApplied: hooks.afterApplied?.(crash),
    onStatus: hooks.onStatus?.(crash),
  });
  const world = await jobsWorld({ now, provider, sleep: killable });
  return {
    world,
    provider,
    now,
    reached,
    crash,
    async restart() {
      await reached.promise;
      await flush();
      const b = world.instance("instance-B", {
        engine: { sleep: fakeSleep(now) },
      });
      return b;
    },
  };
}

function once(handler) {
  let armed = true;
  return async (...args) => {
    if (!armed) return;
    armed = false;
    await handler(...args);
  };
}

test("crash after recordIntent, before the provider saw anything: needs_verification, never re-sent", async () => {
  const rig = await crashRig({
    onAction: (crash) =>
      once((request) =>
        request.kind === "push-environment" ? crash() : undefined,
      ),
  });
  const { jobId } = await queuePush(rig.world);
  void rig.world.engine.runAlarm();
  const b = await rig.restart();
  assert.equal(rig.world.runtime.jobs.get(jobId).status, "running");
  assert.deepEqual(b.engine.interruptOrphans(), [jobId]);
  const job = rig.world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.equal(job.operationId, null);
  assert.match(job.message, /outcome is unconfirmed and nothing was re-sent/);

  await b.engine.runAlarm();
  rig.now.advance(24 * 60 * 60_000);
  await b.engine.runAlarm();
  assert.equal(
    pushes(rig.provider).length,
    1,
    "the one request that reached the provider layer",
  );
  assert.equal(
    rig.world.runtime.jobs.get(jobId).status,
    "needs_verification",
    "only an operator or an operation id can settle it",
  );
  // The same step cannot be re-entered: the store refuses a second intent.
  assert.equal(
    b.runtime.jobs.recordIntent(jobId, "push-environment", "x").state,
    "refused",
  );
});

test("crash after the provider applied it but before the operation was recorded", async () => {
  const rig = await crashRig({
    afterApplied: (crash) =>
      once((request) =>
        request.kind === "push-environment" ? crash() : undefined,
      ),
  });
  const { jobId } = await queuePush(rig.world);
  void rig.world.engine.runAlarm();
  const b = await rig.restart();
  assert.equal(pushes(rig.provider).length, 1);
  b.engine.interruptOrphans();
  await b.engine.runAlarm();
  await nextAlarm(rig.world, b.engine).catch(() => undefined);
  const job = rig.world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.equal(job.operationId, null);
  assert.equal(pushes(rig.provider).length, 1);
  // The operator, who checked the provider, settles it. Nothing is sent.
  const resolved = await b.engine.operations.resolveNeedsVerification(
    ALICE,
    jobId,
    { outcome: "succeeded", note: "Applied at Kinsta." },
  );
  assert.equal(resolved.status, "succeeded");
  assert.equal(pushes(rig.provider).length, 1);
  const [entry] = await rig.world.core.history.list("main");
  assert.equal(entry.status, "succeeded", "the journal follows the operator");
});

test("crash during the first status read: the new instance verifies by a READ", async () => {
  const rig = await crashRig({
    onStatus: (crash) => once(() => crash()),
  });
  const { jobId } = await queuePush(rig.world);
  void rig.world.engine.runAlarm();
  const b = await rig.restart();
  assert.equal(pushes(rig.provider).length, 1);
  assert.equal(rig.world.runtime.jobs.get(jobId).operationId, "op-1");
  b.engine.interruptOrphans();
  assert.equal(rig.world.runtime.jobs.get(jobId).status, "needs_verification");
  await nextAlarm(rig.world, b.engine);
  const job = rig.world.runtime.jobs.get(jobId);
  assert.equal(
    job.status,
    "succeeded",
    "resolved by the provider's own answer",
  );
  assert.equal(
    pushes(rig.provider).length,
    1,
    "verified by a read, not a re-send",
  );
  assert.deepEqual(rig.provider.statusReads.slice(0, 2), ["op-1", "op-1"]);
  const events = b.runtime.jobs.events(jobId).map((e) => e.message);
  assert.ok(events.some((message) => /resolved by provider/.test(message)));
});

test("crash mid-observe: the observer resumes on the next instance and finishes", async () => {
  const provider = makeProvider();
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const killable = async (ms, signal) =>
    dead.value ? forever() : base(ms, signal);
  const reached = deferred();
  let polls = 0;
  provider.onStatus = async () => {
    polls += 1;
    if (polls === 2) {
      dead.value = true;
      reached.resolve();
      await forever();
    }
  };
  provider.queueStatus(runningStatus("op-1"));
  const world = await jobsWorld({ now, provider, sleep: killable });
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm(); // dispatch + immediate read (pending) -> observing
  assert.equal(world.runtime.jobs.get(jobId).status, "observing");
  now.set(world.engine.nextWakeAt());
  void world.engine.runAlarm(); // the poll that never returns
  await reached.promise;
  await flush();
  const b = world.instance("instance-B", { engine: { sleep: fakeSleep(now) } });
  b.engine.interruptOrphans();
  assert.equal(
    world.runtime.jobs.get(jobId).status,
    "observing",
    "an observing job is not an orphan: it holds no run token",
  );
  // The poll lease (60 s) lapses, then the new instance polls.
  now.advance(61_000);
  await b.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
  assert.equal(pushes(provider).length, 1);
});

test("a long provider call keeps its heartbeat: the sweeper never declares a live runner dead", async () => {
  const provider = makeProvider();
  const gate = deferred();
  provider.onAction = async (request) => {
    if (request.kind === "push-environment") await gate.promise;
  };
  const now = makeClock();
  const world = await jobsWorld({
    now,
    provider,
    sleep: fakeSleep(now),
    engine: { tickMs: 5000, heartbeatMs: 10_000, deadlineMs: 14 * 60_000 },
  });
  const { jobId } = await queuePush(world);
  const run = world.engine.runAlarm();
  await flush();
  // Five simulated minutes pass in one provider call: far beyond the 120 s TTL.
  const start = now();
  while (now() - start < 5 * 60_000) await flush(1);
  assert.equal(world.runtime.jobs.get(jobId).status, "running");
  gate.resolve();
  await run;
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
  assert.equal(pushes(provider).length, 1);
});

test("deadline: a runner that outlives the alarm is settled needs_verification, never re-queued", async () => {
  const provider = makeProvider();
  provider.onAction = async (request) => {
    if (request.kind === "push-environment") await forever();
  };
  const now = makeClock();
  const world = await jobsWorld({
    now,
    provider,
    sleep: fakeSleep(now),
    engine: { deadlineMs: 60_000, tickMs: 5000, graceMs: 3000 },
  });
  const { jobId } = await queuePush(world);
  await world.engine.runAlarm();
  const report = world.engine.lastReport();
  assert.equal(report.deadlineReached, true);
  assert.deepEqual(report.forceSettled, [jobId]);
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.match(job.message, /time one alarm may run/);
  assert.equal(pushes(provider).length, 1);
  await world.engine.runAlarm();
  assert.equal(pushes(provider).length, 1);
});
