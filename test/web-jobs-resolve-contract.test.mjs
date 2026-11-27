// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `POST /_dashboard/jobs/resolve`: the operator records what they found at the
 * hosting provider for a job stuck in needs_verification. It sends nothing; it
 * settles the record. The rules live in the operations layer (dashboard only,
 * only for a job currently needs_verification, audit-logged); these tests pin
 * the handler: validation, kind checking, the repaint per kind, and that a
 * refused verdict changes nothing.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createJobResolveHandler } from "../dist/web/handlers/job-resolve.js";
import { human, makeProvider, run, webWorld } from "./web-jobs-harness.mjs";

const resolve = (world, query) =>
  run(createJobResolveHandler(world.context), {
    method: "POST",
    path: "/_dashboard/jobs/resolve",
    query,
    signals: {},
  });

/** A setup job parked in needs_verification (an intent, then the process died). */
async function unverifiedSetup(world) {
  const { jobId } = await world.ops.startSetup(world.actor, {
    profile: "main",
    envId: "env-1",
    aiAbilities: true,
  });
  world.runtime.jobs.claim(jobId);
  world.runtime.jobs.recordIntent(jobId, "install", "digest");
  world.runtime.jobs.finish(jobId, {
    status: "needs_verification",
    message: "The connection was reset.",
    result: { code: "network_error", message: "The connection was reset." },
  });
  return jobId;
}

test("an operator records a setup outcome and the page shows it", async () => {
  const world = await webWorld();
  const id = await unverifiedSetup(world);
  const { stream } = await resolve(world, {
    job: id,
    outcome: "succeeded",
    kind: "setup",
  });
  assert.equal(world.runtime.jobs.get(id).status, "succeeded");
  assert.match(stream.last("toast").html, /completed at the hosting provider/);
  assert.match(stream.last("main").html, /Technical details|Novamira/);
  assert.deepEqual(stream.signals[0], { setup: { submitting: false } });
  const audit = world.audit().find((row) => row.kind === "job.resolve");
  assert.equal(audit.detail.outcome, "succeeded");
  assert.equal(audit.detail.kind, "setup");
  assert.deepEqual(world.provider.mutatingCalls(), [], "it sent nothing");
});

test("a refused verdict changes nothing and says why in a toast", async () => {
  const world = await webWorld();
  const id = await unverifiedSetup(world);
  const cases = [
    [
      { job: id, outcome: "maybe", kind: "setup" },
      /must be succeeded or failed/,
    ],
    [{ job: id, outcome: "failed", kind: "bogus" }, /Unknown job kind/],
    // A setup id presented as a push is not found, and is NOT settled.
    [{ job: id, outcome: "failed", kind: "push" }, /not found/i],
    [{ job: id, outcome: "failed", kind: "restore" }, /not found/i],
    [{ job: "does-not-exist", outcome: "failed", kind: "setup" }, /Not found/],
  ];
  for (const [query, message] of cases) {
    const { stream } = await resolve(world, query);
    assert.match(stream.last("toast").html, message, JSON.stringify(query));
    assert.match(stream.last("toast").html, /danger/);
    assert.equal(world.runtime.jobs.get(id).status, "needs_verification");
  }
  assert.ok(world.diagnostics.length >= cases.length);
});

test("only a job that is currently needs_verification can be resolved, and only once", async () => {
  const world = await webWorld();
  const id = await unverifiedSetup(world);
  await resolve(world, { job: id, outcome: "failed", kind: "setup" });
  assert.equal(world.runtime.jobs.get(id).status, "failed");
  const again = await resolve(world, {
    job: id,
    outcome: "succeeded",
    kind: "setup",
  });
  assert.match(again.stream.last("toast").html, /danger/);
  assert.equal(
    world.runtime.jobs.get(id).status,
    "failed",
    "terminal stays terminal",
  );

  const { jobId } = await world.ops.startSetup(world.actor, {
    profile: "main",
    envId: "env-2",
    aiAbilities: true,
  });
  const queued = await resolve(world, {
    job: jobId,
    outcome: "succeeded",
    kind: "setup",
  });
  assert.match(queued.stream.last("toast").html, /danger/);
  assert.equal(world.runtime.jobs.get(jobId).status, "queued");
});

test("a restore and a backup are resolved through their own page", async () => {
  const provider = makeProvider({
    onAction: (request) => {
      if (request.kind === "restore-backup") throw new Error("reset by peer");
    },
  });
  const world = await webWorld({ provider });
  const planned = await world.ops.planRestore(world.actor, {
    profile: "main",
    siteId: "site-1",
    targetEnvironmentId: "env-live",
    backupId: "42",
    allContent: true,
    notifiedUserId: "user-7",
  });
  const { jobId } = await world.ops.applyRestore(world.actor, {
    confirmationId: planned.confirmationId,
  });
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(jobId).status, "needs_verification");
  const { stream } = await resolve(world, {
    job: jobId,
    outcome: "failed",
    kind: "restore",
  });
  assert.equal(world.runtime.jobs.get(jobId).status, "failed");
  assert.match(stream.last("main").html, /Restore failed/);
  assert.match(stream.last("toast").html, /did not happen/);
  assert.deepEqual(
    provider.requests.filter((r) => r.kind === "restore-backup").length,
    1,
    "recording an outcome never re-sends",
  );
});

test("an MCP actor can never resolve a job that needs verification", async () => {
  const world = await webWorld();
  const id = await unverifiedSetup(world);
  world.context.actor = human("mallory", {
    channel: "mcp",
    clientId: "client",
    grantId: "grant",
  });
  const mcp = await resolve(world, {
    job: id,
    outcome: "succeeded",
    kind: "setup",
  });
  assert.match(mcp.stream.last("toast").html, /danger/);
  assert.equal(world.runtime.jobs.get(id).status, "needs_verification");
  // The same member over the dashboard channel can: it is the channel, not the
  // job, that was refused.
  world.context.actor = world.actor;
  await resolve(world, { job: id, outcome: "succeeded", kind: "setup" });
  assert.equal(world.runtime.jobs.get(id).status, "succeeded");
});
