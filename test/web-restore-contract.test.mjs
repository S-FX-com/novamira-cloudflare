// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard's backup-restore and Create-backup flows over the durable job
 * engine: catalog (read-only), plan, apply (returns at once), status (a finite,
 * re-armed observer), and every status the pages can show.
 *
 * The old in-memory service tests ported here keep their rules: restore is
 * one-use, a plan never sends, polling never replays, an unsupported or changed
 * target cannot mutate, a failed restore stays unverified, and a restore never
 * creates a backup. What is gone is the registry (the process-lifetime `Map`s,
 * the abort-on-shutdown): jobs belong to the alarm now.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { renderHtml } from "../dist/web/html.js";
import { createRestoreHandler } from "../dist/web/handlers/restore.js";
import { backupChoices } from "../dist/web/services/restore.js";
import { parseRestoreForm } from "../dist/web/signals-input.js";
import { renderRestore } from "../dist/web/views/restore.js";
import { failedStatus, runningStatus } from "./cloudflare-jobs-harness.mjs";
import {
  makeProvider,
  run,
  splitUrl,
  streamUrl,
  webWorld,
} from "./web-jobs-harness.mjs";

// Dates render in the computer's time zone; pin it so labels are stable.
process.env.TZ = "UTC";

const TARGET = { profile: "main", site: "site-1", env: "env-live" };
const REVIEW = {
  ...TARGET,
  id: "confirmation",
  provider: "kinsta",
  targetUrl: "https://www.example.com",
  backupId: "42",
  expiresAt: Date.now() + 60_000,
};

const handler = (world, action) => createRestoreHandler(world.context, action);

const planRestore = (world, form = {}) =>
  run(handler(world, "plan"), {
    method: "POST",
    path: "/_dashboard/backups/plan",
    query: TARGET,
    signals: {
      restoreForm: {
        backupId: "42",
        notifiedUserId: "user-7",
        allContent: true,
        ...form,
      },
    },
  });

const confirmationOf = (stream) =>
  /backups\/apply\?confirmation=([A-Za-z0-9_-]{43})/.exec(
    stream.last("main").html.replaceAll("&amp;", "&"),
  )?.[1];

const applyRestore = (world, confirmation, operation) =>
  run(handler(world, "apply"), {
    method: "POST",
    path: "/_dashboard/backups/apply",
    query: {
      ...TARGET,
      confirmation,
      ...(operation === undefined ? {} : { operation }),
    },
    signals: {},
  });

const restores = (provider) =>
  provider.requests.filter((request) => request.kind === "restore-backup");

/* -------------------------------------------------------------------------- */
/* Catalog                                                                     */
/* -------------------------------------------------------------------------- */

test("Kinsta millisecond timestamps become readable UTC dates", () => {
  assert.deepEqual(
    backupChoices({
      environment: {
        backups: [{ id: 123, created_at: Date.UTC(2026, 8, 21, 9, 4) }],
      },
    }),
    [{ id: "123", label: "21 Sept 2026, 09:04 UTC" }],
  );
});

test("dashboard restore catalog is read-only and shows only backup entries", async () => {
  const world = await webWorld();
  const catalog = await world.context.restore.catalog(TARGET);
  assert.equal(catalog.targetUrl, "https://www.example.com");
  assert.equal(catalog.backups[0].id, "42");
  assert.deepEqual(world.provider.mutatingCalls(), []);
  assert.deepEqual(backupChoices({ id: "account", backups: [] }), []);

  const { stream } = await run(handler(world, "catalog"), {
    method: "POST",
    path: "/_dashboard/backups/catalog",
    query: TARGET,
    signals: {},
  });
  assert.match(stream.last("main").html, /Backup to restore/);
  assert.match(stream.last("main").html, /<option value="42">/);
  assert.deepEqual(stream.signals[0], {
    restoreForm: {
      backupId: "",
      notifiedUserId: "",
      allContent: false,
      submitting: false,
    },
  });

  const unsupported = await webWorld({
    provider: makeProvider({
      capabilities: [{ name: "backups.create", supported: true }],
    }),
  });
  await assert.rejects(unsupported.context.restore.catalog(TARGET), {
    code: "provider_unsupported",
  });
});

/* -------------------------------------------------------------------------- */
/* Restore                                                                     */
/* -------------------------------------------------------------------------- */

test("dashboard restore refuses a missing acknowledgement, notification user, wrong environment and wrong backup", async () => {
  const world = await webWorld();
  for (const [form, query] of [
    [{ allContent: false }, TARGET],
    [{ notifiedUserId: "" }, TARGET],
    [{ backupId: "wrong" }, TARGET],
    [{}, { ...TARGET, env: "other" }],
  ]) {
    const { stream } = await run(handler(world, "plan"), {
      method: "POST",
      path: "/_dashboard/backups/plan",
      query,
      signals: {
        restoreForm: {
          backupId: "42",
          notifiedUserId: "user-7",
          allContent: true,
          ...form,
        },
      },
    });
    assert.match(
      stream.last("main").html,
      /The request could not be completed/,
    );
    assert.equal(confirmationOf(stream), undefined);
  }
  assert.equal(world.runtime.jobs.list().length, 0);
  assert.deepEqual(world.provider.mutatingCalls(), []);
});

test("dashboard restore is one-use, returns at once, and polling never replays it", async () => {
  const world = await webWorld();
  const planned = await planRestore(world);
  const confirmation = confirmationOf(planned.stream);
  assert.ok(confirmation);
  assert.match(planned.stream.last("main").html, /Confirm and restore/);
  assert.match(
    planned.stream.last("main").html,
    /No new backup will be created by HQ/,
  );
  assert.deepEqual(world.provider.mutatingCalls(), []);

  const applied = await applyRestore(world, confirmation);
  const html = applied.stream.last("main").html;
  assert.match(html, /Your restore is queued/);
  assert.equal(
    streamUrl(html),
    `/_dashboard/backups/status?job=${confirmation}&operation=restore&rev=0`,
  );
  assert.deepEqual(restores(world.provider), [], "applying only queues");
  assert.equal(world.wakes.length, 1);

  const again = await applyRestore(world, confirmation);
  assert.match(again.stream.last("main").html, /could not be completed/);
  assert.equal(world.runtime.jobs.list().length, 1);

  await world.engine.runAlarm();
  assert.equal(restores(world.provider).length, 1);
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation, operation: "restore" },
  });
  assert.match(stream.last("main").html, /Restore completed/);
  assert.match(stream.last("main").html, /Your backup has been restored/);
  assert.doesNotMatch(stream.last("main").html, /data-init/);
  assert.equal(restores(world.provider).length, 1, "observing never re-sends");
  assert.equal(
    world.provider.requests.some((request) => request.kind === "create-backup"),
    false,
  );
});

test("an expired restore plan cannot mutate", async () => {
  const world = await webWorld();
  const planned = await planRestore(world);
  const confirmation = confirmationOf(planned.stream);
  world.now.advance(5 * 60_000 + 1);
  const { stream } = await applyRestore(world, confirmation);
  assert.match(stream.last("main").html, /could not be completed/);
  await world.engine.runAlarm();
  assert.deepEqual(restores(world.provider), []);
});

test("a hosting profile changed after planning cannot mutate", async () => {
  const world = await webWorld();
  const planned = await planRestore(world);
  const confirmation = confirmationOf(planned.stream);
  await world.core.config.upsertHostingProfile("main", {
    provider: "kinsta",
    credential: { type: "stored", id: "a".repeat(64) },
    companyId: "someone-else",
  });
  const { stream } = await applyRestore(world, confirmation);
  assert.match(stream.last("main").html, /could not be completed/);
  assert.deepEqual(restores(world.provider), []);
});

test("a failed restore is failed with the provider's evidence, never a silent success, and never creates a backup", async () => {
  const provider = makeProvider();
  const world = await webWorld({ provider });
  provider.queueStatus(failedStatus("op-1"));
  const confirmation = confirmationOf((await planRestore(world)).stream);
  await applyRestore(world, confirmation);
  await world.engine.runAlarm();
  const [job] = world.runtime.jobs.list({ kind: "restore" });
  assert.equal(job.status, "failed");
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation },
  });
  assert.match(stream.last("main").html, /Restore failed/);
  assert.match(stream.last("main").html, /nothing is retried automatically/);
  assert.equal(restores(provider).length, 1);
  assert.equal(
    provider.requests.some((r) => r.kind === "create-backup"),
    false,
  );
});

test("a restore the provider has not finished is observing: accepted is not completed, and the stream re-arms", async () => {
  const provider = makeProvider();
  const world = await webWorld({ provider });
  provider.queueStatus(runningStatus("op-1")); // the immediate read at dispatch
  const confirmation = confirmationOf((await planRestore(world)).stream);
  await applyRestore(world, confirmation);
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(confirmation).status, "observing");

  const first = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation, operation: "restore" },
  });
  const html = first.stream.last("main").html;
  assert.match(html, /Accepted is not completed/);
  assert.match(html, /Restoring backup…/);
  const next = streamUrl(html);
  assert.equal(
    next,
    `/_dashboard/backups/status?job=${confirmation}&operation=restore&rev=1`,
  );

  // The alarm finishes it while the browser follows the new URL.
  world.now.set(world.engine.nextWakeAt());
  await world.engine.runAlarm();
  const { path, query } = splitUrl(next);
  const second = await run(handler(world, "status"), { path, query });
  assert.match(second.stream.last("main").html, /Restore completed/);
  assert.doesNotMatch(second.stream.last("main").html, /data-init/);
  assert.equal(restores(provider).length, 1);
});

test("an unknown restore job is an error page, not a hanging stream", async () => {
  const world = await webWorld();
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: "nope" },
  });
  assert.match(stream.last("main").html, /could not be completed/);
  assert.equal(stream.closed, true);
});

test("a restore whose outcome cannot be confirmed says what to check and lets an operator record it", async () => {
  const provider = makeProvider({
    onAction: (request) => {
      if (request.kind === "restore-backup") throw new Error("reset by peer");
    },
  });
  const world = await webWorld({ provider });
  const confirmation = confirmationOf((await planRestore(world)).stream);
  await applyRestore(world, confirmation);
  await world.engine.runAlarm();
  assert.equal(
    world.runtime.jobs.get(confirmation).status,
    "needs_verification",
  );
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation },
  });
  const html = stream.last("main").html.replaceAll("\\u0026", "&amp;");
  assert.match(html, /Restore not confirmed/);
  assert.match(html, /could not confirm whether the restore completed/);
  assert.match(html, /did the restore of this backup run/);
  assert.match(
    html,
    /resolve\?job=[A-Za-z0-9_-]+&amp;outcome=succeeded&amp;kind=restore/,
  );
  assert.doesNotMatch(
    html,
    /data-init/,
    "nothing can settle it but an operator",
  );
  assert.equal(restores(provider).length, 1);
});

/* -------------------------------------------------------------------------- */
/* Create backup                                                               */
/* -------------------------------------------------------------------------- */

const createOnly = () =>
  makeProvider({ capabilities: [{ name: "backups.create", supported: true }] });

const planCreate = (world) =>
  run(handler(world, "create-plan"), {
    method: "POST",
    path: "/_dashboard/backups/create-plan",
    query: TARGET,
    signals: {},
  });

test("dashboard backup creation needs only create capability and never restores", async () => {
  const provider = createOnly();
  const world = await webWorld({ provider });
  const planned = await planCreate(world);
  assert.match(planned.stream.last("main").html, />Create backup<\/button>/);
  assert.deepEqual(provider.mutatingCalls(), [], "a plan sends nothing");
  const confirmation = confirmationOf(planned.stream);
  assert.match(
    planned.stream.last("main").html.replaceAll("\\u0026", "&"),
    /operation=create/,
  );

  const applied = await applyRestore(world, confirmation, "create");
  assert.match(applied.stream.last("main").html, /Your backup is queued/);
  assert.deepEqual(provider.mutatingCalls(), []);
  const again = await applyRestore(world, confirmation, "create");
  assert.match(again.stream.last("main").html, /could not be completed/);

  await world.engine.runAlarm();
  assert.deepEqual(
    provider.requests.map((request) => request.kind),
    ["create-backup"],
  );
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation, operation: "create" },
  });
  assert.match(stream.last("main").html, /Backup completed/);
  assert.match(stream.last("main").html, /Your backup is ready/);
});

test("backup creation rejects an unsupported target and a plan of the wrong kind burns it", async () => {
  const unsupported = await webWorld({
    provider: makeProvider({
      capabilities: [{ name: "backups.restore", supported: true }],
    }),
  });
  const { stream } = await planCreate(unsupported);
  assert.match(stream.last("main").html, /could not be completed/);
  assert.equal(confirmationOf(stream), undefined);

  const world = await webWorld({ provider: createOnly() });
  const confirmation = confirmationOf((await planCreate(world)).stream);
  // Applying it as a restore: not found, and the handle is spent.
  const wrong = await applyRestore(world, confirmation, "restore");
  assert.match(wrong.stream.last("main").html, /could not be completed/);
  const right = await applyRestore(world, confirmation, "create");
  assert.match(right.stream.last("main").html, /could not be completed/);
  assert.equal(world.runtime.jobs.list().length, 0);
});

test("backup creation does not report completion without provider evidence", async () => {
  const provider = createOnly();
  const world = await webWorld({ provider });
  provider.queueStatus(failedStatus("op-1"));
  const confirmation = confirmationOf((await planCreate(world)).stream);
  await applyRestore(world, confirmation, "create");
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(confirmation).status, "failed");
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation, operation: "create" },
  });
  assert.match(stream.last("main").html, /Backup failed/);
  assert.doesNotMatch(stream.last("main").html, /Your backup is ready/);
});

test("a backup the provider cannot track stays unconfirmed", async () => {
  const provider = makeProvider({
    capabilities: [{ name: "backups.create", supported: true }],
    answer: (request) =>
      request.kind === "create-backup"
        ? { provider: "kinsta", action: "backup", status: 202, raw: {} }
        : undefined,
  });
  const world = await webWorld({ provider });
  const confirmation = confirmationOf((await planCreate(world)).stream);
  await applyRestore(world, confirmation, "create");
  await world.engine.runAlarm();
  assert.equal(
    world.runtime.jobs.get(confirmation).status,
    "needs_verification",
  );
  const { stream } = await run(handler(world, "status"), {
    path: "/_dashboard/backups/status",
    query: { ...TARGET, job: confirmation, operation: "create" },
  });
  assert.match(stream.last("main").html, /Backup not confirmed/);
  assert.match(stream.last("main").html, /Open the backup list/);
});

/* -------------------------------------------------------------------------- */
/* Views                                                                       */
/* -------------------------------------------------------------------------- */

test("restore form uses an explicit boolean acknowledgement and escaped labels", async () => {
  assert.equal(
    parseRestoreForm({ restoreForm: { allContent: "true" } }).allContent,
    false,
  );
  const world = await webWorld();
  const catalog = await world.context.restore.catalog(TARGET);
  const markup = renderHtml(renderRestore({ target: TARGET, catalog }));
  assert.match(markup, /Kinsta user ID/);
  assert.match(markup, /restoreForm.allContent/);
  assert.match(markup, /!\$restoreForm.allContent/);
  assert.match(markup, /!\$restoreForm.backupId/);
  assert.match(markup, /!\$restoreForm.notifiedUserId/);
  assert.match(markup, /Continue/);
  assert.match(
    renderHtml(renderRestore({ target: TARGET, review: REVIEW })),
    /Confirm and restore/,
  );
  assert.match(
    renderHtml(
      renderRestore({
        target: TARGET,
        review: { ...REVIEW, targetUrl: "<script>" },
      }),
    ),
    /&lt;script&gt;/,
  );
});

test("every status renders on the restore and backup pages with its own words", () => {
  const expectations = {
    queued: { title: "Restoring backup…", words: /is queued/, stream: true },
    running: {
      title: "Restoring backup…",
      words: /Sending the restore/,
      stream: true,
    },
    observing: {
      title: "Restoring backup…",
      words: /Accepted is not completed/,
      stream: true,
    },
    succeeded: {
      title: "Restore completed",
      words: /Your backup has been restored/,
      stream: false,
    },
    failed: {
      title: "Restore failed",
      words: /did not complete/,
      stream: false,
    },
    needs_verification: {
      title: "Restore not confirmed",
      words: /could not confirm whether/,
      stream: false,
    },
  };
  for (const operation of [undefined, "create"]) {
    const review = {
      ...REVIEW,
      ...(operation === undefined ? {} : { operation }),
    };
    for (const [status, expected] of Object.entries(expectations)) {
      const markup = renderHtml(
        renderRestore({
          target: TARGET,
          job: {
            review,
            status,
            message: "msg",
            startedAt: 1000,
            finishedAt: null,
            ...(status === "needs_verification" ? {} : {}),
          },
        }),
      );
      const create = operation === "create";
      assert.equal(
        markup.includes("data-init"),
        expected.stream,
        `${status}/${String(operation)}`,
      );
      if (!create) {
        assert.match(markup, new RegExp(expected.title), status);
        assert.match(markup, expected.words, status);
      } else {
        assert.match(
          markup,
          status === "succeeded"
            ? /Backup completed/
            : status === "failed"
              ? /Backup failed/
              : status === "needs_verification"
                ? /Backup not confirmed/
                : /Creating backup…/,
          status,
        );
      }
      assert.doesNotMatch(markup, /\/_dashboard\/backups\/apply/, status);
    }
  }
  // A job the alarm can still read keeps its stream even while unconfirmed.
  const pollable = renderHtml(
    renderRestore({
      target: TARGET,
      job: {
        review: REVIEW,
        status: "needs_verification",
        message: "msg",
        startedAt: 1000,
        finishedAt: null,
        operationId: "op-1",
        streamRev: 3,
      },
    }),
  );
  assert.match(pollable, /rev=3/);
  assert.match(pollable, /Provider operation: op-1/);
});
