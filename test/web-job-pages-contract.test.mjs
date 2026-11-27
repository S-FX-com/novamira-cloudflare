// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The pages that show a job (`/novamira-setup?job=`, `/push?job=`,
 * `/backup-restore?job=`, `/backup-create?job=`) read it through the durable
 * services, for the signed-in member, from the real route table.
 *
 * The job services keep no state of their own and every method takes the
 * acting member: the page loaders used to read in-memory placeholders that
 * always answered "nothing", so a job page rendered "not found" for a job that
 * existed. This drives the real `createDashboardApp` over the real engine and
 * stores of the jobs harness and proves the pages find the jobs.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { actorKey } from "../dist/cloudflare/actor.js";
import { createDashboardApp } from "../dist/web/app.js";
import {
  fakeServices,
  request,
  SOURCE_URL,
  TOKEN,
} from "./web-app-support.mjs";
import { human, ROUTE, webWorld } from "./web-jobs-harness.mjs";

/** The real app over a jobs world, and a function that requests a page as a member. */
async function appOver(world, services = {}) {
  const app = createDashboardApp({
    config: world.core.config,
    history: world.core.history,
    hosting: world.hosting,
    inventory: world.runtime.inventory,
    acknowledgements: world.runtime.acknowledgements,
    version: "0.1.0-test",
    sourceUrl: SOURCE_URL,
    now: world.now,
    providers: fakeServices().providers,
    setupJobs: world.context.setupJobs,
    pushExecution: world.context.pushExecution,
    restore: world.context.restore,
    ...services,
  });
  const page = async (path, actor = world.actor) => {
    world.runtime.acknowledgements.record(actorKey(actor));
    const response = await app.dispatch(request(path), {
      actor,
      csrfToken: TOKEN,
      signal: new AbortController().signal,
    });
    assert.equal(response.kind, "html", path);
    return { status: response.status, markup: response.body.markup };
  };
  return { app, page };
}

const SETUP = { profile: "main", envId: "env-1", aiAbilities: true };

async function planAndApplyPush(world) {
  const planned = await world.ops.planPush(world.actor, { route: ROUTE.name });
  const { jobId } = await world.ops.applyPush(world.actor, {
    confirmationId: planned.confirmationId,
  });
  return jobId;
}

async function planAndApplyRestore(world) {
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
  return jobId;
}

test("the setup page finds a job by id, by target, and says when there is none", async () => {
  const world = await webWorld();
  const { page } = await appOver(world);
  const { jobId } = await world.ops.startSetup(world.actor, SETUP);

  const byId = await page(`/novamira-setup?job=${jobId}`);
  assert.equal(byId.status, 200);
  assert.match(byId.markup, /Setup is queued/);
  assert.match(
    byId.markup,
    new RegExp(`/_dashboard/setup/jobs/${jobId}/stream\\?rev=0`),
  );

  // From the Sites menu: no job id, the link's profile and environment.
  const byTarget = await page("/novamira-setup?profile=main&env=env-1");
  assert.match(byTarget.markup, /Setup is queued/);
  assert.match(byTarget.markup, new RegExp(jobId));

  // A target nobody has set up yet shows the start form, not a stale job.
  const fresh = await page("/novamira-setup?profile=main&env=env-2");
  assert.doesNotMatch(fresh.markup, /Setup is queued/);

  const missing = await page("/novamira-setup?job=does-not-exist");
  assert.match(missing.markup, /Setup job not found/);
});

test("the push page shows a job and lists the recent ones, from stored state only", async () => {
  const world = await webWorld();
  const { page } = await appOver(world);
  const jobId = await planAndApplyPush(world);
  const before = world.provider.requests.length;

  const shown = await page(`/push?job=${jobId}`);
  assert.equal(shown.status, 200);
  assert.match(shown.markup, /Push queued|queued/i);
  assert.match(shown.markup, new RegExp(jobId));
  assert.doesNotMatch(shown.markup, /was not found in saved history/);

  const listed = await page("/push?view=history");
  assert.match(listed.markup, new RegExp(jobId));

  const missing = await page("/push?job=does-not-exist");
  assert.match(missing.markup, /was not found in saved history/);

  assert.equal(
    world.provider.requests.length,
    before,
    "a push page never calls the provider",
  );
});

test("the restore and Create backup pages find their jobs", async () => {
  const world = await webWorld();
  const { page } = await appOver(world);
  const jobId = await planAndApplyRestore(world);

  const restore = await page(`/backup-restore?job=${jobId}`);
  assert.equal(restore.status, 200);
  assert.match(restore.markup, /restore/i);
  assert.match(restore.markup, new RegExp(jobId));
  assert.doesNotMatch(restore.markup, /no longer available/);

  const planned = await world.ops.planBackupCreate(world.actor, {
    profile: "main",
    siteId: "site-1",
    envId: "env-staging",
  });
  const created = await world.ops.applyBackupCreate(world.actor, {
    confirmationId: planned.confirmationId,
  });
  const backup = await page(`/backup-create?job=${created.jobId}`);
  assert.match(backup.markup, new RegExp(created.jobId));
  assert.doesNotMatch(backup.markup, /no longer available/);

  const missing = await page("/backup-restore?job=does-not-exist");
  assert.match(missing.markup, /no longer available/);
});

test("the team shares its jobs: another member sees a job the first one started", async () => {
  const world = await webWorld();
  const { page } = await appOver(world);
  const { jobId } = await world.ops.startSetup(world.actor, SETUP);
  const bob = human("bob");
  const seen = await page(`/novamira-setup?job=${jobId}`, bob);
  assert.match(seen.markup, /Setup is queued/);
});

test("a failing job list never hides the page", async () => {
  const world = await webWorld();
  const unavailable = async () => {
    throw new Error("the job list is unavailable");
  };
  const { page } = await appOver(world, {
    restore: { ...world.context.restore, listJobs: unavailable },
    pushExecution: { ...world.context.pushExecution, listJobs: unavailable },
  });
  assert.equal((await page("/push")).status, 200);
  assert.equal((await page("/backup-restore")).status, 200);
});
