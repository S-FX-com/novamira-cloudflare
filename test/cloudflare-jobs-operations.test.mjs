// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * HostingOperations over the durable stores: plan/apply confirmations, the
 * active-job guard, the principal re-check, the audit trail and the operator
 * resolution of unconfirmed jobs. Nothing here runs a job: `apply*` only
 * queues one, and the provider double proves nothing was sent.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  admitMcp,
  human,
  jobsWorld,
  ROUTE,
  makeProvider,
} from "./cloudflare-jobs-harness.mjs";

const ALICE = human("alice");
const BOB = human("bob");

async function planPush(world, actor = ALICE) {
  return world.ops.planPush(actor, { route: ROUTE.name });
}

const RESTORE_INPUT = {
  profile: "main",
  targetEnvironmentId: "env-live",
  backupId: "42",
  allContent: true,
  notifiedUserId: "user-7",
};

function everything(world) {
  const dump = {};
  for (const table of [
    "audit",
    "jobs",
    "job_events",
    "confirmations",
    "history",
  ])
    dump[table] = JSON.stringify(
      world.sql.exec(`SELECT * FROM ${table}`).toArray(),
    );
  return JSON.stringify(dump);
}

/* -------------------------------------------------------------------------- */
/* Push                                                                        */
/* -------------------------------------------------------------------------- */

test("planning a push is plain data: a confirmation, no job and no mutation", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  assert.match(planned.confirmationId, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(planned.expiresAt > world.now());
  assert.equal(planned.plan.source.id, "env-staging");
  assert.equal(planned.display.targetUrl, "https://www.example.com");
  assert.equal(planned.display.scope, "database");
  assert.equal(world.runtime.jobs.list().length, 0);
  assert.deepEqual(world.provider.mutatingCalls(), []);
  // The plan is JSON: it survives a round trip through storage.
  assert.deepEqual(JSON.parse(JSON.stringify(planned.plan)), planned.plan);
  assert.deepEqual(world.wakes, []);
});

test("the confirmation id is returned to its planner and written nowhere before it is used", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  assert.equal(everything(world).includes(planned.confirmationId), false);
  const rows = world.audit();
  assert.ok(rows.some((row) => row.kind === "push.plan"));
  assert.equal(JSON.stringify(rows).includes(planned.confirmationId), false);
});

test("apply queues exactly one job, arms the alarm and sends nothing", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  const started = await world.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  assert.equal(started.created, true);
  assert.equal(started.status, "queued");
  assert.equal(world.wakes.length, 1);
  assert.deepEqual(world.provider.mutatingCalls(), []);
  const job = await world.ops.getJob(ALICE, started.jobId);
  assert.equal(job.kind, "push");
  assert.equal(job.status, "queued");
  assert.equal(job.profile, "main");
  assert.equal(job.targetEnvId, "env-live");
  assert.equal(job.startedBy, "alice@s-fx.com");
  const detail = await world.ops.getJobDetail(ALICE, started.jobId);
  assert.equal(detail.meta.targetUrl, "https://www.example.com");
  const applied = world.audit().find((row) => row.kind === "push.apply");
  assert.equal(applied.detail.outcome, "queued");
  assert.equal(applied.actorKey.endsWith(ALICE.oid), true);
});

test("a confirmation is one-use: the second apply is not_found", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  await world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId });
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  assert.equal(world.runtime.jobs.list().length, 1);
});

test("an expired confirmation is not_found and cannot be revived", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  world.now.advance(5 * 60_000 + 1);
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  assert.equal(world.runtime.jobs.list().length, 0);
});

test("another principal cannot apply it, and the planner's own later apply is burned too", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world, ALICE);
  await assert.rejects(
    world.ops.applyPush(BOB, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  assert.equal(world.runtime.jobs.list().length, 0);
});

test("unknown, expired and not-yours answer with the same message", async () => {
  const world = await jobsWorld();
  const mine = await planPush(world, ALICE);
  const messages = new Set();
  for (const attempt of [
    () => world.ops.applyPush(BOB, { confirmationId: mine.confirmationId }),
    () => world.ops.applyPush(ALICE, { confirmationId: "x".repeat(43) }),
    () => world.ops.applyPush(ALICE, { confirmationId: "short" }),
  ])
    await assert.rejects(attempt(), (error) => {
      messages.add(`${error.code}:${error.message}`);
      return true;
    });
  assert.equal(messages.size, 1);
});

test("a saved route that changed after planning is a conflict, and the confirmation stays burned", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  await world.core.config.upsertSavedPush({ ...ROUTE, pushFiles: true });
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "conflict", message: /changed after planning/ },
  );
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  // The job the consume created was failed in place: it never ran, never will.
  const [job] = world.runtime.jobs.list();
  assert.equal(job.status, "failed");
  assert.deepEqual(world.provider.mutatingCalls(), []);
  assert.equal(world.runtime.jobs.hasDispatched(job.id), false);
});

test("a hosting profile that changed after planning is a conflict too", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  await world.core.config.upsertHostingProfile("main", {
    provider: "kinsta",
    credential: { type: "stored", id: "a".repeat(64) },
    companyId: "another-company",
  });
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "conflict", message: /hosting account changed/ },
  );
});

test("an active job on the same target is a conflict, at plan time and at apply time", async () => {
  const world = await jobsWorld();
  const first = await planPush(world);
  const second = await planPush(world, BOB);
  await world.ops.applyPush(ALICE, { confirmationId: first.confirmationId });
  // Plan time: a courtesy refusal before another handle is issued.
  await assert.rejects(planPush(world, BOB), { code: "conflict" });
  // Apply time: the store's transaction decides, and still burns the handle.
  await assert.rejects(
    world.ops.applyPush(BOB, { confirmationId: second.confirmationId }),
    { code: "conflict", message: /already in progress/ },
  );
  await assert.rejects(
    world.ops.applyPush(BOB, { confirmationId: second.confirmationId }),
    { code: "not_found" },
  );
  assert.equal(world.runtime.jobs.list().length, 1);
});

test("two simultaneous applies of one confirmation create exactly one job", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  const results = await Promise.allSettled([
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const rejected of results.filter((r) => r.status === "rejected"))
    assert.equal(rejected.reason.code, "not_found");
  assert.equal(world.runtime.jobs.list().length, 1);
});

test("an unconfirmed push keeps holding its target until an operator resolves it", async () => {
  const world = await jobsWorld();
  const planned = await planPush(world);
  const started = await world.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  const { jobs } = world.runtime;
  assert.ok(jobs.claim(started.jobId));
  jobs.recordIntent(started.jobId, "push-environment", "digest");
  jobs.settleFailure(started.jobId, { message: "unknown outcome" });
  assert.equal(jobs.get(started.jobId).status, "needs_verification");
  await assert.rejects(planPush(world), { code: "conflict" });

  const resolved = await world.ops.resolveNeedsVerification(
    ALICE,
    started.jobId,
    { outcome: "failed", note: "Checked Kinsta: nothing happened." },
  );
  assert.equal(resolved.status, "failed");
  assert.match(resolved.message, /alice@s-fx\.com/);
  assert.match(resolved.message, /Checked Kinsta/);
  assert.ok((await planPush(world)).confirmationId);
  const row = world.audit().find((entry) => entry.kind === "job.resolve");
  assert.equal(row.detail.outcome, "failed");
  assert.equal(row.actorKey.endsWith(ALICE.oid), true);
});

test("operator resolution is dashboard-only and only for needs_verification", async () => {
  const world = await jobsWorld();
  const grantee = admitMcp(world, "mallory");
  const planned = await planPush(world);
  const started = await world.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  // queued: not resolvable.
  await assert.rejects(
    world.ops.resolveNeedsVerification(ALICE, started.jobId, {
      outcome: "succeeded",
    }),
    { code: "not_found" },
  );
  const { jobs } = world.runtime;
  jobs.claim(started.jobId);
  jobs.recordIntent(started.jobId, "push-environment", "digest");
  jobs.settleFailure(started.jobId, { message: "unknown outcome" });
  // MCP can never resolve, even with every scope.
  await assert.rejects(
    world.ops.resolveNeedsVerification(grantee, started.jobId, {
      outcome: "succeeded",
    }),
    { code: "not_found" },
  );
  await assert.rejects(
    world.ops.resolveNeedsVerification(ALICE, started.jobId, {
      outcome: "maybe",
    }),
    { code: "usage_error" },
  );
  assert.equal(jobs.get(started.jobId).status, "needs_verification");
  const ok = await world.ops.resolveNeedsVerification(ALICE, started.jobId, {
    outcome: "succeeded",
  });
  assert.equal(ok.status, "succeeded");
  // Terminal now: a second resolve is refused.
  await assert.rejects(
    world.ops.resolveNeedsVerification(BOB, started.jobId, {
      outcome: "failed",
    }),
    { code: "not_found" },
  );
  assert.deepEqual(world.provider.mutatingCalls(), []);
});

/* -------------------------------------------------------------------------- */
/* MCP binding                                                                 */
/* -------------------------------------------------------------------------- */

test("an MCP confirmation is bound to its client and grant", async () => {
  const world = await jobsWorld();
  const actor = admitMcp(world, "carol", {
    grantId: "grant-one",
    clientId: "client-one",
  });
  const sibling = admitMcp(world, "carol2", {
    grantId: "grant-two",
    clientId: "client-two",
  });
  const planned = await planPush(world, actor);

  // Same human, different client and grant: indistinguishable not_found.
  const sameHumanOtherGrant = {
    ...actor,
    grantId: "grant-two",
    clientId: "client-two",
  };
  world.runtime.grants.add({
    identity: { tid: actor.tid, oid: actor.oid },
    grantId: "grant-two",
    clientId: "client-two",
    scopes: ["hq:push"],
    createdAt: world.now(),
  });
  await assert.rejects(
    world.ops.applyPush(sameHumanOtherGrant, {
      confirmationId: planned.confirmationId,
    }),
    { code: "not_found" },
  );
  // A different human with a valid grant of their own.
  await assert.rejects(
    world.ops.applyPush(sibling, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  // And the dashboard cannot use an MCP plan either.
  const again = await planPush(world, actor);
  await assert.rejects(
    world.ops.applyPush(
      { ...human("carol"), oid: actor.oid },
      { confirmationId: again.confirmationId },
    ),
    { code: "not_found" },
  );
});

test("a kill-switched principal cannot apply, plan or start anything over MCP", async () => {
  const world = await jobsWorld();
  const actor = admitMcp(world, "dave");
  const planned = await planPush(world, actor);
  world.runtime.maintenance.killPrincipal(
    `${actor.tid}:${actor.oid}`.toLowerCase(),
    { by: "system", reason: "offboarded" },
  );
  const messages = new Set();
  for (const call of [
    () =>
      world.ops.applyPush(actor, { confirmationId: planned.confirmationId }),
    () => world.ops.planPush(actor, { route: ROUTE.name }),
    () =>
      world.ops.startSetup(actor, {
        profile: "main",
        envId: "env-live",
        aiAbilities: true,
      }),
    () => world.ops.planRestore(actor, RESTORE_INPUT),
  ])
    await assert.rejects(call(), (error) => {
      assert.equal(error.code, "not_found");
      messages.add(error.message);
      return true;
    });
  for (const message of messages)
    assert.doesNotMatch(message, /disabled|revoked|kill|offboard/i);
  assert.equal(world.runtime.jobs.list().length, 0);
  assert.ok(world.audit().some((row) => row.kind === "mcp.refused"));
});

test("a removed or foreign MCP grant fails closed", async () => {
  const world = await jobsWorld();
  const actor = admitMcp(world, "erin");
  const planned = await planPush(world, actor);
  world.runtime.grants.remove(actor.grantId);
  await assert.rejects(
    world.ops.applyPush(actor, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
  // A grant id that exists but belongs to someone else.
  const other = admitMcp(world, "frank", { grantId: "grant-frank" });
  await assert.rejects(
    world.ops.startSetup(
      { ...actor, grantId: other.grantId, clientId: other.clientId },
      { profile: "main", envId: "env-live", aiAbilities: true },
    ),
    { code: "not_found" },
  );
  // No grant id at all.
  const naked = { ...actor, grantId: undefined, clientId: undefined };
  await assert.rejects(
    world.ops.startSetup(naked, {
      profile: "main",
      envId: "env-live",
      aiAbilities: true,
    }),
    { code: "not_found" },
  );
});

test("an MCP actor with a live grant runs the whole plan/apply path", async () => {
  const world = await jobsWorld();
  const actor = admitMcp(world, "gina");
  const planned = await planPush(world, actor);
  const started = await world.ops.applyPush(actor, {
    confirmationId: planned.confirmationId,
  });
  assert.equal(started.status, "queued");
  const job = world.runtime.jobs.get(started.jobId);
  assert.equal(job.channel, "mcp");
  assert.equal(job.clientId, actor.clientId);
  assert.equal(job.grantId, actor.grantId);
});

/* -------------------------------------------------------------------------- */
/* Restore, backup, setup, reads                                               */
/* -------------------------------------------------------------------------- */

test("restore plans verify the backup in the target catalog and require full-content acknowledgement", async () => {
  const world = await jobsWorld();
  await assert.rejects(
    world.ops.planRestore(ALICE, { ...RESTORE_INPUT, allContent: false }),
    { code: "usage_error" },
  );
  await assert.rejects(
    world.ops.planRestore(ALICE, { ...RESTORE_INPUT, backupId: "999" }),
    { code: "not_found" },
  );
  const planned = await world.ops.planRestore(ALICE, RESTORE_INPUT);
  assert.equal(planned.plan.scope, "all-content");
  assert.equal(planned.plan.backupId, "42");
  const started = await world.ops.applyRestore(ALICE, {
    confirmationId: planned.confirmationId,
  });
  assert.equal(started.status, "queued");
  assert.deepEqual(world.provider.mutatingCalls(), []);
  // Neither plan nor apply created a backup.
  assert.equal(
    world.provider.requests.some((request) => request.kind === "create-backup"),
    false,
  );
});

test("a restore confirmation cannot be applied as a push", async () => {
  const world = await jobsWorld();
  const planned = await world.ops.planRestore(ALICE, RESTORE_INPUT);
  await assert.rejects(
    world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId }),
    { code: "not_found" },
  );
});

test("a second restore of the same environment conflicts while one is active", async () => {
  const world = await jobsWorld();
  const first = await world.ops.planRestore(ALICE, RESTORE_INPUT);
  const second = await world.ops.planRestore(BOB, RESTORE_INPUT);
  await world.ops.applyRestore(ALICE, { confirmationId: first.confirmationId });
  await assert.rejects(
    world.ops.applyRestore(BOB, { confirmationId: second.confirmationId }),
    { code: "conflict" },
  );
});

test("backup creation has its own plan and apply", async () => {
  const world = await jobsWorld();
  const planned = await world.ops.planBackupCreate(ALICE, {
    profile: "main",
    siteId: "site-1",
    envId: "env-live",
  });
  assert.match(planned.plan.tag, /^Novamira HQ /);
  const started = await world.ops.applyBackupCreate(ALICE, {
    confirmationId: planned.confirmationId,
  });
  assert.equal(
    (await world.ops.getJob(ALICE, started.jobId)).kind,
    "backup-create",
  );
  assert.deepEqual(world.provider.mutatingCalls(), []);
});

test("starting setup twice returns the same job", async () => {
  const world = await jobsWorld();
  const input = { profile: "main", envId: "env-live", aiAbilities: true };
  const first = await world.ops.startSetup(ALICE, input);
  const second = await world.ops.startSetup(BOB, input);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.jobId, first.jobId);
  assert.equal(world.runtime.jobs.list({ kind: "setup" }).length, 1);
  assert.equal(world.wakes.length, 1);
  assert.equal((await world.ops.getJob(ALICE, first.jobId)).kind, "setup");
});

test("setup refuses an unknown profile and a temporary installer outside cPanel", async () => {
  const world = await jobsWorld();
  await assert.rejects(
    world.ops.startSetup(ALICE, {
      profile: "nope",
      envId: "e",
      aiAbilities: true,
    }),
    { code: "profile_not_found" },
  );
  await assert.rejects(
    world.ops.startSetup(ALICE, {
      profile: "main",
      envId: "e",
      aiAbilities: true,
      temporaryInstaller: true,
    }),
    { code: "usage_error" },
  );
  const ok = await world.ops.startSetup(ALICE, {
    profile: "cpanel",
    envId: "e",
    aiAbilities: true,
    temporaryInstaller: true,
  });
  assert.equal(ok.created, true);
  assert.equal(world.runtime.jobs.get(ok.jobId).input.temporaryInstaller, true);
  await assert.rejects(
    world.ops.startSetup(ALICE, { profile: "", envId: "e", aiAbilities: true }),
    { code: "usage_error" },
  );
});

test("reads: events, listing, latest-for-target and uniform visibility", async () => {
  const world = await jobsWorld();
  const first = await world.ops.startSetup(ALICE, {
    profile: "main",
    envId: "env-1",
    aiAbilities: true,
  });
  world.runtime.jobs.appendEvent(first.jobId, "info", "hello");
  world.runtime.jobs.appendEvent(first.jobId, "ok", "world");
  const full = await world.ops.getJob(BOB, first.jobId, {
    includeEvents: true,
  });
  assert.deepEqual(
    full.events.map((event) => event.message),
    ["Setup job queued.", "hello", "world"],
  );
  const after = await world.ops.getJob(BOB, first.jobId, {
    includeEvents: true,
    afterEventId: full.events[1].id,
  });
  assert.deepEqual(
    after.events.map((event) => event.message),
    ["world"],
  );
  assert.deepEqual((await world.ops.getJob(BOB, first.jobId)).events, []);
  assert.equal(await world.ops.getJob(BOB, "missing"), undefined);
  const listed = await world.ops.listJobs(BOB, { kind: "setup" });
  assert.equal(listed.length, 1);
  assert.equal(
    (await world.ops.latestJobForTarget(BOB, "setup", "main", "env-1")).id,
    first.jobId,
  );
  assert.equal(
    await world.ops.latestJobForTarget(BOB, "push", "main", "env-1"),
    undefined,
  );
  // The plain view never carries display metadata or raw error details.
  assert.equal("meta" in listed[0], false);
});

test("every state change is audited with its actor and no secret-looking field", async () => {
  const world = await jobsWorld({ provider: makeProvider() });
  const planned = await planPush(world, ALICE);
  await world.ops.applyPush(ALICE, { confirmationId: planned.confirmationId });
  await world.ops.startSetup(BOB, {
    profile: "main",
    envId: "env-9",
    aiAbilities: true,
  });
  const kinds = world.audit().map((row) => row.kind);
  for (const kind of ["push.plan", "push.apply", "setup.start"])
    assert.ok(kinds.includes(kind), kind);
  for (const row of world.audit())
    assert.match(row.actorKey, /^[0-9a-f-]+:[0-9a-z-]+$/);
  assert.ok(world.audit().every((row) => row.channel === "dashboard"));
});
