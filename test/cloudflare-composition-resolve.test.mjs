// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A job that needs an operator's verdict (`needs_verification`) over time: the
 * history sweep must not make a later verdict throw or leave a succeeded
 * restore journalled as failed, and the dashboard's resolve route must exist.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALICE,
  SECRET,
  composedWorld,
  confirmationIds,
  readAll,
} from "./cloudflare-composition-support.mjs";
import { createFakeKinsta } from "./helpers/fake-kinsta.mjs";

const TARGET = "profile=kinsta-main&site=site-1&env=env-live";

async function restoreInNeedsVerification() {
  const world = await composedWorld({
    kinsta: createFakeKinsta({ secret: SECRET, pollsBeforeDone: 1000 }),
  });
  await world.acknowledge();
  await world.saveProvider();
  const plan = await readAll(
    await world.dashboard(`/_dashboard/backups/plan?${TARGET}`, {
      signals: {
        restoreForm: {
          backupId: "1111",
          notifiedUserId: "user-1",
          allContent: true,
        },
      },
    }),
  );
  const [id] = confirmationIds(plan.text);
  assert.ok(id);
  await readAll(
    await world.dashboard(
      `/_dashboard/backups/apply?${TARGET}&confirmation=${id}`,
      { signals: {} },
    ),
  );
  await world.alarm();
  const [job] = world.rows(
    "SELECT id, workflow_id, status FROM jobs WHERE kind = 'restore'",
  );
  assert.ok(job.workflow_id);
  // The operator-visible state: the provider never confirmed in time.
  world.sql.exec(
    "UPDATE jobs SET status = 'needs_verification' WHERE id = ?",
    job.id,
  );
  return { world, job };
}

test("a needs_verification restore: the sweep relabels its stale workflow failed, and the operator's later verdict still lands (no throw, succeeded stays succeeded)", async () => {
  const { world, job } = await restoreInNeedsVerification();
  const workflow = () =>
    world.rows(
      "SELECT workflow_status FROM history WHERE workflow_id = ?",
      job.workflow_id,
    )[0].workflow_status;
  assert.equal(workflow(), "running");

  world.clock.advance(31 * 60_000);
  assert.equal(await world.composition.parts.sweepHistory(true), 1);
  assert.equal(
    workflow(),
    "failed",
    "an unresolved needs_verification restore is surfaced as needing attention",
  );

  const actor = {
    oid: ALICE.oid,
    tid: ALICE.tid,
    channel: "dashboard",
    upn: ALICE.upn,
  };
  const settled =
    await world.composition.engine.operations.resolveNeedsVerification(
      actor,
      job.id,
      { outcome: "succeeded" },
    );
  assert.equal(settled.status, "succeeded");
  assert.equal(
    workflow(),
    "succeeded",
    "finishWorkflow overwrites the sweep's label: a restore that succeeded is journalled succeeded",
  );
  const entry = JSON.parse(
    world.rows(
      "SELECT json FROM history WHERE workflow_id = ?",
      job.workflow_id,
    )[0].json,
  );
  assert.equal(
    entry.workflowErrorCode,
    undefined,
    "the sweep's internal_error code does not outlive the verdict",
  );
});

test(
  "the dashboard's resolve route exists (POST /_dashboard/jobs/resolve), so the needs-verification page's buttons work",
  {
    todo: "blocked by the web package: createJobResolveHandler (src/web/handlers/job-resolve.ts) is not registered in src/web/routes.ts, so the buttons of the needs-verification pages 404",
  },
  async () => {
    const { world, job } = await restoreInNeedsVerification();
    const response = await readAll(
      await world.dashboard(
        `/_dashboard/jobs/resolve?job=${job.id}&outcome=succeeded&kind=restore`,
        { signals: {} },
      ),
    );
    assert.notEqual(response.status, 404);
    assert.equal(
      world.rows("SELECT status FROM jobs WHERE id = ?", job.id)[0].status,
      "succeeded",
    );
  },
);
