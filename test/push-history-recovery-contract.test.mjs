// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { renderHtml } from "../dist/web/html.js";
import { pushJobOf } from "../dist/web/services/push-execution.js";
import { renderPushJob, renderPushJobs } from "../dist/web/views/push-job.js";
import { renderPushesPage } from "../dist/web/views/pushes.js";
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

test("Push history hides removed hosting profiles without deleting saved jobs", () => {
  const jobs = ["active", "removed"].map((profile) => ({
    confirmation: {
      id: profile,
      name: profile,
      profile,
      sourceUrl: `${profile}-source.example.com`,
      targetUrl: `${profile}-target.example.com`,
    },
    status: "succeeded",
    startedAt: 1000,
    finishedAt: 2000,
    message: "Push completed according to the hosting provider.",
  }));
  const view = {
    profiles: [{ name: "active", provider: "instawp" }],
    pushes: [],
    version: "test",
    configFile: "test",
  };
  const render = (profiles) =>
    renderHtml(
      renderPushesPage(
        { ...view, profiles },
        { level: "neutral", message: "" },
        undefined,
        jobs,
        true,
      ),
    );
  const markup = render(view.profiles);
  assert.match(markup, /active-source.example.com/);
  assert.match(markup, /active-target.example.com/);
  assert.ok(!markup.includes("site deleted"));
  assert.match(markup, /<article class="push-job-link">/);
  assert.match(markup, />View push<\/a>/);
  assert.ok(!markup.includes("removed-source.example.com"));
  assert.match(render([]), /No previous pushes/);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].confirmation.profile, "removed");
});

/**
 * The recovery story, on the durable job engine: a push that outlives its
 * process is picked up by whichever instance runs next, observed with read-only
 * polls for as long as the provider keeps answering, and never replayed.
 */
test("a push survives a restart, is observed for 20 minutes and never replays the write", async () => {
  const provider = makeProvider();
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const reached = deferred();
  let polls = 0;
  provider.onStatus = async () => {
    polls += 1;
    // The 3rd read is the instance's last act: it dies mid-poll.
    if (polls === 3) {
      dead.value = true;
      reached.resolve();
      await forever();
    }
  };
  provider.queueStatus(runningStatus("op-1"));
  provider.queueStatus(runningStatus("op-1"));
  const world = await jobsWorld({
    now,
    provider,
    sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
  });
  const planned = await world.ops.planPush(ALICE, { route: ROUTE.name });
  const { jobId } = await world.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  await world.engine.runAlarm(); // dispatch + immediate read: still running
  assert.equal(
    provider.requests.filter((r) => r.kind === "push-environment").length,
    1,
  );
  assert.equal(world.runtime.jobs.get(jobId).status, "observing");

  now.set(world.engine.nextWakeAt());
  await world.engine.runAlarm(); // poll 1 answers running
  now.set(world.engine.nextWakeAt());
  void world.engine.runAlarm(); // poll 2 never returns: the instance dies
  await reached.promise;
  await flush();

  // A new instance, twenty minutes into the push, finds it complete.
  const b = world.instance("instance-B", { engine: { sleep: fakeSleep(now) } });
  b.engine.interruptOrphans();
  now.advance(20 * 60_000);
  await b.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "succeeded");
  assert.equal(
    provider.requests.filter((r) => r.kind === "push-environment").length,
    1,
  );
  const [entry] = await world.core.history.list("main");
  assert.equal(entry.status, "succeeded");

  const detail = await world.ops.getJobDetail(ALICE, jobId, {
    includeEvents: true,
  });
  const markup = renderHtml(
    renderPushJob({
      ...pushJobOf(detail),
      startedAt: job.startedAt,
      finishedAt: job.startedAt + 20 * 60_000,
    }),
  );
  assert.match(markup, /Observed duration/);
  assert.match(markup, /20 min 0 s/);
  assert.doesNotMatch(markup, /data-init/);
});

test("offline status stays observing without a false finish time; failure requires provider evidence", async () => {
  const provider = makeProvider({
    onStatus: () => {
      if (provider.mode === "offline") throw new Error("network error");
    },
  });
  provider.mode = "offline";
  const world = await jobsWorld({ provider });
  const planned = await world.ops.planPush(ALICE, { route: ROUTE.name });
  const { jobId } = await world.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  await world.engine.runAlarm();
  let job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "observing");
  assert.equal(job.finishedAt, null);
  assert.equal(
    (await world.core.history.list("main"))[0].status,
    "needs_verification",
  );
  const detail = await world.ops.getJobDetail(ALICE, jobId);
  assert.match(detail.message, /could not be checked/);
  assert.doesNotMatch(
    renderHtml(renderPushJob(pushJobOf(detail))),
    /Outcome confirmed:/,
  );

  provider.mode = "failed";
  provider.queueStatus(failedStatus("op-1"));
  world.now.set(world.engine.nextWakeAt());
  await world.engine.runAlarm();
  job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed");
  assert.equal((await world.core.history.list("main"))[0].status, "failed");
  assert.equal(
    provider.requests.filter((r) => r.kind === "push-environment").length,
    1,
  );
});

test("a push with no operation id cannot be probed or replayed, and the list says to check it", async () => {
  const provider = makeProvider({
    answer: (request) =>
      request.kind === "push-environment"
        ? { provider: "kinsta", action: "push", status: 202, raw: {} }
        : undefined,
  });
  const world = await jobsWorld({ provider });
  const planned = await world.ops.planPush(ALICE, { route: ROUTE.name });
  const { jobId } = await world.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  await world.engine.runAlarm();
  world.now.advance(7 * 24 * 3600_000);
  await world.engine.runAlarm();
  assert.equal(world.runtime.jobs.get(jobId).status, "needs_verification");
  assert.equal(provider.statusReads.length, 0, "nothing to probe");
  assert.equal(
    provider.requests.filter((r) => r.kind === "push-environment").length,
    1,
  );
  const jobs = (await world.ops.listJobDetails(ALICE, { kind: "push" })).map(
    pushJobOf,
  );
  const markup = renderHtml(renderPushJobs(jobs));
  assert.match(markup, /Push history/);
  assert.match(markup, /Outcome not verified/);
  assert.match(markup, />Check result<\/a>/);
});

test("browser elapsed labels tick each second and freeze on the observed finish time", async () => {
  const source = await readFile(
    new URL("../src/web/static/relative-time.js", import.meta.url),
    "utf8",
  );
  let now = 125_000;
  const node = (end) => ({
    textContent: "",
    getAttribute: (name) => (name === "data-job-started-at" ? "1000" : end),
  });
  const running = node("");
  const finished = node("61000");
  let tick;
  runInNewContext(source, {
    Date: { now: () => now },
    document: {
      querySelectorAll: (selector) =>
        selector === "[data-job-started-at]" ? [running, finished] : [],
    },
    setInterval: (callback, ms) => {
      assert.equal(ms, 1000);
      tick = callback;
    },
  });
  assert.equal(running.textContent, "2 min 4 s");
  assert.equal(finished.textContent, "1 min 0 s");
  now += 1000;
  tick();
  assert.equal(running.textContent, "2 min 5 s");
  assert.equal(finished.textContent, "1 min 0 s");
});
