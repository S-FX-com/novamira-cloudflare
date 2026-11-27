// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Plan / apply / alarm / observe over the real composition: push and restore
 * through the dashboard, the at-most-once guard, the kill switch cancelling a
 * running job, the history sweep and the audit trail.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALICE,
  BOB,
  SECRET,
  composedWorld,
  confirmationIds,
  keyOf,
  readAll,
} from "./cloudflare-composition-support.mjs";
import { createFakeKinsta } from "./helpers/fake-kinsta.mjs";

const PUSH_FORM = {
  name: "acme-stg-to-live",
  hostingProfile: "kinsta-main",
  siteId: "site-1",
  siteLabel: "Acme",
  sourceEnvId: "env-stg",
  sourceEnvName: "Staging",
  targetEnvId: "env-live",
  targetEnvName: "Live",
  pushDb: true,
  pushFiles: true,
  searchReplace: false,
};

async function pushWorld(options) {
  const world = await composedWorld(options);
  await world.acknowledge();
  await world.saveProvider();
  const saved = await readAll(
    await world.dashboard("/_dashboard/pushes/save", {
      signals: { pushForm: PUSH_FORM },
    }),
  );
  assert.equal(saved.status, 200);
  return world;
}

const pushRequests = (world) =>
  world.kinsta.state.mutations.filter((line) =>
    line.startsWith("PUT /sites/site-1/environments"),
  );
const restoreRequests = (world) =>
  world.kinsta.state.mutations.filter((line) =>
    /backups\/restore$/u.test(line),
  );

async function planPush(world) {
  const plan = await readAll(
    await world.dashboard("/_dashboard/pushes/plan?push=acme-stg-to-live", {
      signals: {},
    }),
  );
  const [id] = confirmationIds(plan.text);
  assert.ok(id, "the plan page carries a confirmation");
  return id;
}

const applyPush = async (world, id, as) =>
  readAll(
    await world.dashboard(`/_dashboard/pushes/apply?confirmation=${id}`, {
      signals: {},
      ...(as === undefined ? {} : { as }),
    }),
  );

const RESTORE_TARGET = "profile=kinsta-main&site=site-1&env=env-live";

async function planRestore(world, form = {}) {
  const plan = await readAll(
    await world.dashboard(`/_dashboard/backups/plan?${RESTORE_TARGET}`, {
      signals: {
        restoreForm: {
          backupId: "1111",
          notifiedUserId: "user-1",
          allContent: true,
          ...form,
        },
      },
    }),
  );
  return { plan, id: confirmationIds(plan.text)[0] };
}

const applyRestore = async (world, id) =>
  readAll(
    await world.dashboard(
      `/_dashboard/backups/apply?${RESTORE_TARGET}&confirmation=${id}`,
      { signals: {} },
    ),
  );

async function waitUntilRunning(world) {
  for (let i = 0; i < 100; i += 1) {
    const [job] = world.rows("SELECT status FROM jobs");
    if (job?.status === "running") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the job never started running");
}

test("sites are listed through the real adapter, the real egress guard and the fake edge", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  const listed = await readAll(
    await world.dashboard("/_dashboard/sites?profile=kinsta-main&refresh=1"),
  );
  assert.equal(listed.status, 200);
  assert.match(listed.text, /Acme/u);
  assert.deepEqual(world.kinsta.state.unexpected, []);
  const requests = world.kinsta.state.requests;
  assert.ok(requests.length >= 1);
  for (const request of requests) {
    assert.equal(request.authorization, `Bearer ${SECRET}`);
  }
  // Successful egress is counted, not written row by row.
  assert.equal(
    world.rows("SELECT COUNT(*) AS n FROM audit WHERE kind = 'egress.ok'")[0].n,
    0,
  );
  world.composition.parts.flushAudit();
  const summary = world.rows(
    "SELECT detail_json FROM audit WHERE kind = 'egress.summary'",
  );
  assert.ok(summary.length >= 1);
  assert.match(summary[0].detail_json, /api\.kinsta\.com/u);
  assert.ok(!summary[0].detail_json.includes(SECRET));
});

test("push: plan sends nothing, apply queues ONE job, the alarm runs it through the guard, a second apply fails", async () => {
  const world = await pushWorld();
  const id = await planPush(world);
  assert.equal(world.kinsta.state.mutations.length, 0, "a plan sends nothing");

  const apply = await applyPush(world, id);
  assert.equal(apply.status, 200);
  assert.equal(world.kinsta.state.mutations.length, 0, "apply is not inline");
  assert.deepEqual(world.rows("SELECT status, kind, channel FROM jobs"), [
    { status: "queued", kind: "push", channel: "dashboard" },
  ]);
  assert.ok(
    world.storage.slot.at !== null &&
      world.storage.slot.at <= world.clock.now(),
    "apply armed the alarm for right now (not just for housekeeping)",
  );

  await world.alarm();
  assert.equal(pushRequests(world).length, 1);
  const [settled] = world.rows("SELECT status, operation_id FROM jobs");
  assert.match(settled.status, /^(observing|succeeded)$/u);
  assert.match(settled.operation_id, /^op-push-/u);

  // The journal attributes the push to its starter although the alarm has no request.
  const history = world.rows("SELECT actor_oid, channel FROM history");
  assert.equal(
    history.length,
    1,
    "one journal row for the one push (not journalled twice)",
  );
  for (const row of history) {
    assert.equal(row.actor_oid, ALICE.oid);
    assert.equal(row.channel, "dashboard");
  }

  // A second apply of the spent confirmation sends and queues nothing.
  const again = await applyPush(world, id);
  assert.equal(again.status, 200);
  assert.equal(world.rows("SELECT COUNT(*) AS n FROM jobs")[0].n, 1);
  assert.equal(pushRequests(world).length, 1);

  // Observation completes later, still without a second push.
  world.clock.advance(70_000);
  await world.alarm();
  assert.equal(world.rows("SELECT status FROM jobs")[0].status, "succeeded");
  assert.equal(pushRequests(world).length, 1);
});

test("push: another signed-in user cannot apply someone else's confirmation, and the attempt burns it", async () => {
  const world = await pushWorld();
  const id = await planPush(world);
  const stolen = await applyPush(world, id, BOB);
  assert.equal(stolen.status, 200);
  assert.equal(world.rows("SELECT COUNT(*) AS n FROM jobs")[0].n, 0);
  // A confirmation is burned even on failure (DESIGN section 7).
  await applyPush(world, id);
  assert.equal(world.rows("SELECT COUNT(*) AS n FROM jobs")[0].n, 0);
  assert.equal(pushRequests(world).length, 0);
});

test("restore: plan, apply, the alarm sends ONE restore, observation completes it", async () => {
  const world = await pushWorld();
  const { plan, id } = await planRestore(world);
  assert.ok(
    id,
    `the restore plan carries a confirmation: ${plan.text.slice(0, 200)}`,
  );
  assert.equal(restoreRequests(world).length, 0);
  const apply = await applyRestore(world, id);
  assert.equal(apply.status, 200);
  assert.equal(restoreRequests(world).length, 0, "apply is not inline");
  assert.equal(
    world.rows("SELECT kind, status FROM jobs WHERE kind = 'restore'").length,
    1,
  );

  await world.alarm();
  assert.equal(restoreRequests(world).length, 1);
  // The restore keeps its journal workflow running through observation.
  const [job] = world.rows(
    "SELECT status, workflow_id FROM jobs WHERE kind = 'restore'",
  );
  assert.ok(job.workflow_id, "the runner attached its journal workflow");
  world.clock.advance(70_000);
  await world.alarm();
  assert.equal(
    world.rows("SELECT status FROM jobs WHERE kind = 'restore'")[0].status,
    "succeeded",
  );
  assert.equal(restoreRequests(world).length, 1);

  // A restore of a backup that is not in the target's catalog is refused at plan time.
  const missing = await planRestore(world, { backupId: "9999" });
  assert.equal(missing.id, undefined);
  assert.equal(restoreRequests(world).length, 1);
});

test("a deploy or eviction mid-push never replays it: the new instance interrupts the job", async () => {
  const world = await pushWorld();
  const id = await planPush(world);
  await applyPush(world, id);
  const hold = world.kinsta.hold(/^GET \/sites\/site-1\/environments$/u);
  const running = world.alarm();
  await waitUntilRunning(world);

  // A second instance over the same database: orphan recovery, audited once.
  await world.restart("owner-2");
  assert.equal(
    world.rows("SELECT status FROM jobs")[0].status,
    "needs_verification",
  );
  assert.equal(
    world.rows(
      "SELECT COUNT(*) AS n FROM audit WHERE kind = 'job.interrupted'",
    )[0].n,
    1,
    "the engine's job.interrupted row exists exactly once",
  );
  hold.release();
  await running;
  // Nothing sends it again, from any instance.
  await world.alarm();
  assert.ok(pushRequests(world).length <= 1, "at most the one original send");
});

test("the kill switch cancels the running job of the disabled principal before it sends", async () => {
  const world = await pushWorld();
  const id = await planPush(world);
  await applyPush(world, id);
  const hold = world.kinsta.hold(/^GET \/sites\/site-1\/environments$/u);
  const running = world.alarm();
  await waitUntilRunning(world);

  const report = await world.workspace.killPrincipal({
    principalKey: keyOf(ALICE),
    by: { ...BOB, channel: "dashboard" },
    reason: "offboarding",
  });
  assert.equal(report.runningJobsCancelled, 1);
  hold.release();
  await running;
  assert.equal(world.rows("SELECT status FROM jobs")[0].status, "failed");
  assert.equal(
    pushRequests(world).length,
    0,
    "nothing was sent after the kill",
  );
  // Her session is dead at once.
  const dashboard = await world.dashboard("/sites");
  assert.ok([401, 403].includes(dashboard.status), String(dashboard.status));
  await dashboard.text();
});

test("the history sweep relabels a stale workflow, never a live job's, and writes one audit row", async () => {
  const world = await pushWorld({
    kinsta: createFakeKinsta({ secret: SECRET, pollsBeforeDone: 50 }),
  });
  const { id } = await planRestore(world);
  await applyRestore(world, id);
  await world.alarm();
  const [job] = world.rows(
    "SELECT workflow_id, status FROM jobs WHERE kind = 'restore'",
  );
  assert.ok(job.workflow_id);
  assert.match(job.status, /^(observing|running)$/u);

  // 40 minutes later the workflow row is stale, but its job is still observing.
  world.clock.advance(40 * 60_000);
  assert.equal(await world.composition.parts.sweepHistory(true), 0);
  assert.equal(
    world.rows(
      "SELECT workflow_status FROM history WHERE workflow_id = ?",
      job.workflow_id,
    )[0].workflow_status,
    "running",
    "the live (observing) job's workflow is untouched",
  );

  // Once the job is terminal (settled by an operator) nothing keeps it live.
  const operator = await world.signIn(ALICE);
  assert.ok(operator);
  world.sql.exec(
    "UPDATE jobs SET status = 'failed', finished_at = ? WHERE kind = 'restore'",
    world.clock.now(),
  );
  assert.equal(await world.composition.parts.sweepHistory(true), 1);
  assert.equal(
    world.rows(
      "SELECT workflow_status FROM history WHERE workflow_id = ?",
      job.workflow_id,
    )[0].workflow_status,
    "failed",
  );
  assert.equal(
    world.rows(
      "SELECT COUNT(*) AS n FROM audit WHERE kind = 'history.swept'",
    )[0].n,
    1,
  );
});
