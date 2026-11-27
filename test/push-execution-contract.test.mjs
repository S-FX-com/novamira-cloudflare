// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard's push flow over the durable job engine: plan (read-only, one
 * use), apply (returns at once with a queued job), status (a finite, re-armed
 * observer), the unresolved-push guard, and every status the job page can show.
 *
 * The rules the old in-memory suite pinned still hold and are asserted here: a
 * plan sends nothing, a confirmation is spent by one apply, the job is
 * acknowledged immediately and survives the observer going away, a pre-dispatch
 * failure is failed while an uncertain outcome is needs_verification, and a
 * second pre-approved plan cannot replay a push after an uncertain outcome.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { renderHtml } from "../dist/web/html.js";
import {
  createPushExecutionHandler,
  createPushStatusHandler,
} from "../dist/web/handlers/pushes.js";
import { renderPushConfirmation } from "../dist/web/views/push-confirmation.js";
import { renderPushJob, renderPushJobs } from "../dist/web/views/push-job.js";
import { runningStatus } from "./cloudflare-jobs-harness.mjs";
import {
  human,
  makeProvider,
  ROUTE,
  run,
  splitUrl,
  streamUrl,
  webWorld,
} from "./web-jobs-harness.mjs";

const plan = (world) =>
  run(createPushExecutionHandler(world.context, "plan"), {
    method: "POST",
    path: "/_dashboard/pushes/plan",
    query: { push: ROUTE.name },
    signals: {},
  });

const apply = (world, confirmation) =>
  run(createPushExecutionHandler(world.context, "apply"), {
    method: "POST",
    path: "/_dashboard/pushes/apply",
    query: { confirmation },
    signals: {},
  });

const status = (world, query) =>
  run(createPushStatusHandler(world.context), {
    path: "/_dashboard/pushes/status",
    query,
  });

const confirmationOf = (stream) =>
  /pushes\/apply\?confirmation=([A-Za-z0-9_-]{43})/.exec(
    stream.last("main").html.replaceAll("\\u0026", "&"),
  )?.[1];

const pushes = (provider) =>
  provider.requests.filter((request) => request.kind === "push-environment");

test("dashboard push plans are read-only, explicit and one-use", async () => {
  const world = await webWorld();
  const planned = await plan(world);
  const confirmation = confirmationOf(planned.stream);
  assert.ok(confirmation, "the review page carries the one-use handle");
  const html = planned.stream.last("main").html;
  assert.match(html, /Review push/);
  assert.match(html, /staging\.example\.com/);
  assert.match(html, /Destination — selected content will be overwritten/);
  assert.match(html, /Content to copy:<\/strong> database/);
  assert.match(html, /does not create a separate backup/);
  assert.deepEqual(world.provider.mutatingCalls(), []);
  assert.equal(world.runtime.jobs.list().length, 0);

  const applied = await apply(world, confirmation);
  assert.match(applied.stream.last("main").html, /Push queued/);
  const again = await apply(world, confirmation);
  assert.match(again.stream.last("toast").html, /already used|expired/);
  assert.equal(world.runtime.jobs.list().length, 1);
});

test("push jobs acknowledge immediately, survive the observer going away and never replay", async () => {
  const provider = makeProvider();
  const world = await webWorld({ provider });
  provider.queueStatus(runningStatus("op-1"));
  const confirmation = confirmationOf((await plan(world)).stream);

  const applied = await apply(world, confirmation);
  const html = applied.stream.last("main").html;
  assert.match(html, /Push queued/);
  assert.equal(
    streamUrl(html),
    `/_dashboard/pushes/status?job=${confirmation}&rev=0`,
  );
  assert.deepEqual(
    pushes(provider),
    [],
    "acknowledged before anything is sent",
  );

  // The browser closes: the job does not care. The alarm sends and observes.
  const gone = new AbortController();
  gone.abort();
  await run(createPushStatusHandler(world.context), {
    path: "/_dashboard/pushes/status",
    query: { job: confirmation },
    signal: gone.signal,
  });
  await world.engine.runAlarm();
  assert.equal(pushes(provider).length, 1);
  assert.equal(world.runtime.jobs.get(confirmation).status, "observing");

  world.now.set(world.engine.nextWakeAt());
  await world.engine.runAlarm();
  const done = await status(world, { job: confirmation, refresh: "1" });
  assert.match(done.stream.last("main").html, /Push completed/);
  assert.match(
    done.stream.last("toast").html,
    /completed according to the hosting provider/,
  );
  assert.equal(pushes(provider).length, 1, "observing never re-sends");
});

test("a pre-dispatch failure is failed; an uncertain outcome is needs_verification", async () => {
  // Pre-dispatch: the environment vanished between plan and start.
  const gone = makeProvider();
  const world = await webWorld({ provider: gone });
  const confirmation = confirmationOf((await plan(world)).stream);
  await apply(world, confirmation);
  const original = gone.client.bind(gone);
  gone.client = () => ({ ...original(), listEnvironments: async () => [] });
  await world.engine.runAlarm();
  const failed = await status(world, { job: confirmation, refresh: "1" });
  assert.match(failed.stream.last("main").html, /Push failed/);
  assert.equal(world.runtime.jobs.get(confirmation).status, "failed");
  assert.deepEqual(world.provider.mutatingCalls(), []);

  // Uncertain: the request was sent and the connection died.
  const uncertain = makeProvider({
    onAction: (request) => {
      if (request.kind === "push-environment") throw new Error("reset by peer");
    },
  });
  const second = await webWorld({ provider: uncertain });
  const id = confirmationOf((await plan(second)).stream);
  await apply(second, id);
  await second.engine.runAlarm();
  assert.equal(second.runtime.jobs.get(id).status, "needs_verification");
  const view = await status(second, { job: id, refresh: "1" });
  const html = view.stream.last("main").html.replaceAll("\\u0026", "&amp;");
  assert.match(html, /Check previous push/);
  assert.match(html, /Not confirmed\./);
  assert.match(html, /did the push from staging\.example\.com run/);
  assert.match(html, /no other push to this destination can start/);
  assert.match(
    html,
    /resolve\?job=[A-Za-z0-9_-]+&amp;outcome=succeeded&amp;kind=push/,
  );
  assert.match(
    html,
    /resolve\?job=[A-Za-z0-9_-]+&amp;outcome=failed&amp;kind=push/,
  );
  assert.match(view.stream.last("toast").html, /warn/);
});

test("a second pre-approved plan cannot replay a push after an uncertain outcome", async () => {
  const provider = makeProvider({
    onAction: (request) => {
      if (request.kind === "push-environment") throw new Error("reset by peer");
    },
  });
  const world = await webWorld({ provider });
  const first = confirmationOf((await plan(world)).stream);
  world.context.actor = human("bob");
  const second = confirmationOf((await plan(world)).stream);
  world.context.actor = human("alice");
  await apply(world, first);
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(first).status, "needs_verification");

  world.context.actor = human("bob");
  const blocked = await apply(world, second);
  assert.match(
    blocked.stream.last("toast").html,
    /already in progress or still needs verification/,
  );
  await world.engine.runAlarm();
  assert.equal(pushes(provider).length, 1);

  // Planning again shows the unresolved push instead of a new plan.
  const planAgain = await plan(world);
  assert.equal(confirmationOf(planAgain.stream), undefined);
  assert.match(planAgain.stream.last("main").html, /Check previous push/);
  assert.match(planAgain.stream.last("toast").html, /still unresolved/);
});

test("the dashboard cannot confirm a push with a missing or ambiguous destination URL", async () => {
  const noDomain = makeProvider();
  const world = await webWorld({ provider: noDomain });
  const original = noDomain.client.bind(noDomain);
  noDomain.client = () => ({
    ...original(),
    listEnvironments: async () => [
      {
        id: "env-staging",
        name: "s",
        displayName: "S",
        isBlocked: false,
        isPremium: false,
        primaryDomain: "s.example.com",
      },
      {
        id: "env-live",
        name: "l",
        displayName: "L",
        isBlocked: false,
        isPremium: false,
      },
    ],
  });
  const missing = await plan(world);
  assert.match(
    missing.stream.last("toast").html,
    /did not supply both environment URLs/,
  );
  assert.equal(confirmationOf(missing.stream), undefined);

  const same = makeProvider();
  const sameWorld = await webWorld({ provider: same });
  const originalSame = same.client.bind(same);
  same.client = () => ({
    ...originalSame(),
    listEnvironments: async () => [
      {
        id: "env-staging",
        name: "s",
        displayName: "S",
        isBlocked: false,
        isPremium: false,
        primaryDomain: "https://x.example.com",
      },
      {
        id: "env-live",
        name: "l",
        displayName: "L",
        isBlocked: false,
        isPremium: false,
        primaryDomain: "x.example.com/",
      },
    ],
  });
  const ambiguous = await plan(sameWorld);
  assert.match(ambiguous.stream.last("toast").html, /report the same URL/);
  assert.equal(sameWorld.runtime.jobs.list().length, 0);
});

test("changed and expired push plans cannot mutate targets", async () => {
  const world = await webWorld();
  const expired = confirmationOf((await plan(world)).stream);
  world.now.advance(5 * 60_000 + 1);
  const late = await apply(world, expired);
  assert.match(late.stream.last("toast").html, /already used|expired/);

  const changed = confirmationOf((await plan(world)).stream);
  await world.core.config.upsertSavedPush({ ...ROUTE, pushFiles: true });
  const stale = await apply(world, changed);
  assert.match(stale.stream.last("toast").html, /changed after planning/);
  await world.engine.runAlarm();
  assert.deepEqual(world.provider.mutatingCalls(), []);
});

test("the status stream is finite: it re-arms while the push is going and stops when it is done", async () => {
  const provider = makeProvider();
  const world = await webWorld({ provider });
  provider.queueStatus(runningStatus("op-1"));
  const confirmation = confirmationOf((await plan(world)).stream);
  await apply(world, confirmation);
  await world.engine.runAlarm();

  const first = await status(world, { job: confirmation });
  const patches = first.stream.all("main");
  assert.ok(patches.length >= 2);
  for (const patch of patches.slice(0, -1))
    assert.equal(
      streamUrl(patch.html),
      `/_dashboard/pushes/status?job=${confirmation}&rev=0`,
    );
  const next = streamUrl(patches.at(-1).html);
  assert.equal(next, `/_dashboard/pushes/status?job=${confirmation}&rev=1`);
  assert.match(patches.at(-1).html, /Accepted is not completed/);

  world.now.set(world.engine.nextWakeAt());
  await world.engine.runAlarm();
  const { path, query } = splitUrl(next);
  const second = await status(world, query);
  assert.equal(path, "/_dashboard/pushes/status");
  assert.equal(second.stream.all("main").length, 1);
  assert.doesNotMatch(second.stream.last("main").html, /data-init/);
  assert.match(second.stream.last("main").html, /Push completed/);
});

test("an unknown push job is a danger notice, not a hanging stream", async () => {
  const world = await webWorld();
  const { stream } = await status(world, { job: "nope" });
  assert.match(stream.last("toast").html, /Push job not found/);
  assert.equal(stream.closed, true);
});

/* -------------------------------------------------------------------------- */
/* Views                                                                       */
/* -------------------------------------------------------------------------- */

function viewJob(statusName, extra = {}) {
  return {
    confirmation: {
      id: "job-1",
      name: "Staging to live",
      profile: "main",
      source: "Staging (env-staging)",
      target: "Live (env-live)",
      sourceUrl: "https://staging.example.com",
      targetUrl: "https://www.example.com",
      scope: "database",
      expiresAt: "2026-11-27T12:00:00.000Z",
    },
    status: statusName,
    startedAt: Date.parse("2026-11-27T12:00:00.000Z"),
    finishedAt: null,
    message: "message",
    ...extra,
  };
}

test("every push status renders its own words and only active ones attach a stream", () => {
  const expected = {
    queued: ["Push queued", true, /starts within a few seconds/],
    running: ["Push in progress", true, /sending the push/],
    observing: [
      "Push accepted, waiting for the provider",
      true,
      /Accepted is not completed/,
    ],
    succeeded: ["Push completed", false, null],
    failed: ["Push failed", false, null],
    needs_verification: ["Check previous push", false, null],
  };
  for (const [name, [title, streams, words]] of Object.entries(expected)) {
    const markup = renderHtml(
      renderPushJob(
        viewJob(
          name,
          name === "succeeded"
            ? { finishedAt: Date.parse("2026-11-27T12:05:00.000Z") }
            : {},
        ),
      ),
    );
    assert.match(markup, new RegExp(title), name);
    assert.equal(markup.includes("data-init"), streams, name);
    if (words !== null) assert.match(markup, words, name);
    if (streams)
      assert.match(markup, /pushes\/status\?job=job-1\\u0026rev=0/, name);
  }
  assert.match(
    renderHtml(
      renderPushJob(
        viewJob("needs_verification", { operationId: "op-9", streamRev: 4 }),
      ),
    ),
    /rev=4/,
    "a pollable unconfirmed job keeps watching",
  );
  const history = renderHtml(
    renderPushJobs(
      ["queued", "observing", "needs_verification", "succeeded", "failed"].map(
        (name) => viewJob(name),
      ),
    ),
  );
  assert.match(history, /Push queued/);
  assert.match(history, /Outcome not verified/);
  assert.match(history, /Push completed/);
  assert.match(history, /Push failed/);
});

test("the confirmation page is unchanged: one button, the destination called out", () => {
  const markup = renderHtml(
    renderPushConfirmation({
      ...viewJob("queued").confirmation,
      id: "x".repeat(43),
    }),
  );
  assert.match(markup, /Confirm and push/);
  assert.match(markup, /pushes\/apply\?confirmation=x{43}/);
});

test("operator resolution of a push releases the destination and says what was recorded", async () => {
  const provider = makeProvider({
    onAction: (request) => {
      if (request.kind === "push-environment") throw new Error("reset by peer");
    },
  });
  const world = await webWorld({ provider });
  const confirmation = confirmationOf((await plan(world)).stream);
  await apply(world, confirmation);
  await world.engine.runAlarm();
  assert.equal(
    world.runtime.jobs.get(confirmation).status,
    "needs_verification",
  );

  const { createJobResolveHandler } =
    await import("../dist/web/handlers/job-resolve.js");
  const resolved = await run(createJobResolveHandler(world.context), {
    method: "POST",
    path: "/_dashboard/jobs/resolve",
    query: { job: confirmation, outcome: "failed", kind: "push" },
    signals: {},
  });
  assert.equal(world.runtime.jobs.get(confirmation).status, "failed");
  assert.match(
    resolved.stream.last("toast").html,
    /did not happen at the hosting provider/,
  );
  assert.match(resolved.stream.last("main").html, /Push failed/);
  // The destination is free again.
  assert.ok(confirmationOf((await plan(world)).stream));
});
