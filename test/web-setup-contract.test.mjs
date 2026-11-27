// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Novamira-setup page and its two `/_dashboard/setup/*` routes over the
 * durable job engine.
 *
 * What used to be asserted about an in-process registry (a capacity cap, a
 * reservation map, a shutdown that awaits a promise) is gone with the registry;
 * what is asserted now is what the operator sees and what is persisted: start
 * queues a durable job and returns at once, a second start reuses it, the
 * progress stream is finite and re-arms itself, every status renders, and the
 * boundary rules of the old suite still hold (no application password, no site
 * profile, the handoff is text for the developer's own computer, a failure shows
 * `code: message` and never `details`).
 *
 * Drives the handlers directly (a recording stream, a synthesized request, the
 * real services and engine over node:sqlite). The provider is a recording fake
 * keyed by WP-CLI command line; the two outbound non-provider requests go to an
 * injected `fetch` double.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createSetupJobHandler,
  createSetupStartHandler,
  parseSetupJobPath,
} from "../dist/web/handlers/setup.js";
import { renderHtml } from "../dist/web/html.js";
import {
  renderSetupWork,
  renderSetupWorkBody,
  setupViewForJob,
} from "../dist/web/views/setup.js";
import { PROTECTED_RESOURCE_PATH } from "../dist/provisioning/compatibility.js";
import { PHP_VERSION_COMMAND } from "../dist/provisioning/phpcompat.js";
import { EXISTING_NOVAMIRA_COMMAND } from "../dist/provisioning/existing.js";
import { NOVAMIRA_DOWNLOAD_URL } from "../dist/provisioning/plugin.js";
import {
  human,
  makeProvider,
  run,
  splitUrl,
  streamUrl,
  webWorld,
} from "./web-jobs-harness.mjs";

const SITE_URL = "https://example.com";
const START = Date.parse("2026-11-27T12:00:00.000Z");

/* -------------------------------------------------------------------------- */
/* Doubles                                                                     */
/* -------------------------------------------------------------------------- */

function wpAnswer(command, phpVersion) {
  if (command === EXISTING_NOVAMIRA_COMMAND) return "[]";
  if (command === PHP_VERSION_COMMAND) return phpVersion;
  if (command === "wp option get siteurl" || command === "wp option get home")
    return SITE_URL;
  if (command.startsWith("wp plugin status")) return "Status: Inactive";
  return "";
}

function wpProvider({ phpVersion = "8.2.12", onAction } = {}) {
  return makeProvider({
    onAction,
    answer: (request) =>
      request.kind === "run-wp-cli"
        ? {
            provider: "kinsta",
            action: "wp-cli.run",
            status: 200,
            raw: {
              data: { result: wpAnswer(request.body.wp_command, phpVersion) },
            },
          }
        : undefined,
  });
}

function siteFetch(status = 200) {
  const document = {
    resource: `${SITE_URL}/wp-json/mcp/novamira-oauth`,
    authorization_servers: [SITE_URL],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
    novamira: {
      plugin_version: "1.11.1",
      rest_api_version: 1,
      wordpress_version: "6.9",
      minimum_wordpress_version: "6.9",
      features: {
        abilities_bearer_auth: true,
        agent_context: true,
        rest_skills: true,
        generalized_execution_shim: true,
      },
    },
  };
  return async (url) => {
    if (url === NOVAMIRA_DOWNLOAD_URL)
      return {
        ok: false,
        status: 405,
        headers: { get: () => null },
        text: async () => "",
        json: async () => ({}),
      };
    if (url === `${SITE_URL}${PROTECTED_RESOURCE_PATH}`)
      return {
        ok: status === 200,
        status,
        headers: { get: () => null },
        text: async () => JSON.stringify(document),
        json: async () => document,
      };
    throw new Error(`unexpected fetch ${url}`);
  };
}

const startHandler = (world) => createSetupStartHandler(world.context);
const jobHandler = (world) => createSetupJobHandler(world.context);

const APPROVED = { setup: { enableAiAbilities: true } };
const TARGET = {
  profile: "main",
  env: "env-1",
  site: "Example",
  envname: "Live",
};

function runStart(world, signals = APPROVED, query = TARGET) {
  return run(startHandler(world), {
    method: "POST",
    path: "/_dashboard/setup/start",
    query,
    signals,
  });
}

function jobSnapshot(job, overrides = {}) {
  return {
    id: "job",
    profile: "dev",
    envId: "env-1",
    status: "running",
    startedAt: START,
    finishedAt: null,
    message: "",
    startedBy: "alice@s-fx.com",
    events: [
      { at: START, level: "info", message: "First setup event" },
      { at: START + 1000, level: "info", message: "Latest setup event" },
    ],
    result: null,
    error: null,
    ...job,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* The view                                                                    */
/* -------------------------------------------------------------------------- */

test("setup waiting state shows elapsed time only while the job is active", () => {
  const render = (status, now) =>
    renderHtml(
      renderSetupWorkBody(setupViewForJob(jobSnapshot({ status })), now),
    );
  assert.ok(render("running", START + 30_000).includes("30 seconds elapsed"));
  assert.ok(render("running", START + 31_000).includes("31 seconds elapsed"));
  const markup = render("running", START + 31_000);
  assert.match(markup, /<time>\d{1,2}:\d{2}:\d{2} [AP]M<\/time>/);
  assert.ok(
    markup.indexOf("Latest setup event") < markup.indexOf("First setup event"),
  );
  assert.ok(
    render("running", START).includes("A step can take 30 seconds or longer"),
  );
  assert.ok(render("queued", START + 5000).includes("Setup is queued"));
  assert.ok(render("observing", START + 5000).includes("Setup in progress"));
  for (const status of ["succeeded", "failed", "needs_verification"])
    assert.ok(!render(status, START + 30_000).includes("seconds elapsed"));
});

test("every status renders its own words, and only active ones attach a stream", () => {
  const expectations = {
    queued: { pill: "queued", stream: true },
    running: { pill: "running", stream: true },
    observing: { pill: "waiting for provider", stream: true },
    succeeded: { pill: "done", stream: false },
    failed: { pill: "failed", stream: false },
    needs_verification: { pill: "check needed", stream: false },
  };
  for (const [status, expected] of Object.entries(expectations)) {
    const job = jobSnapshot(
      { status },
      status === "failed" || status === "needs_verification"
        ? {
            error: {
              code: "network_error",
              message: "The connection was reset.",
            },
          }
        : {},
    );
    const markup = renderHtml(renderSetupWork(setupViewForJob(job)));
    assert.ok(markup.includes(`>${expected.pill}</span>`), `${status}: pill`);
    assert.equal(
      markup.includes("data-init"),
      expected.stream,
      `${status}: stream`,
    );
    if (expected.stream)
      assert.match(markup, /\/_dashboard\/setup\/jobs\/job\/stream\?rev=0/);
    assert.ok(!markup.includes("application password"), status);
    assert.ok(!markup.includes("site profile"), status);
  }
});

test("a failed job shows a sentence and 'code: message', never details", () => {
  const markup = renderHtml(
    renderSetupWorkBody(
      setupViewForJob(
        jobSnapshot({
          status: "failed",
          error: {
            code: "server_unsupported",
            message: "PHP 7.4.33 is too old.",
          },
        }),
      ),
    ),
  );
  assert.match(markup, /The site isn&#39;t ready for Novamira yet/);
  assert.match(markup, /server_unsupported: PHP 7\.4\.33 is too old\./);
  assert.doesNotMatch(markup, /pluginSlug|metadataUrl|"details"/);
  const unknown = renderHtml(
    renderSetupWorkBody(
      setupViewForJob(
        jobSnapshot({
          status: "failed",
          error: { code: "totally_new_code", message: "x" },
        }),
      ),
    ),
  );
  assert.match(unknown, /Setup failed\. See the technical details below\./);
});

test("needs_verification says what to check and offers the two confirmed operator actions", () => {
  const markup = renderHtml(
    renderSetupWork(
      setupViewForJob(
        jobSnapshot({
          status: "needs_verification",
          id: "job-9",
          error: {
            code: "network_error",
            message: "The connection was reset.",
          },
        }),
      ),
    ),
  ).replaceAll("\\u0026", "&amp;");
  assert.match(markup, /Setup not confirmed/);
  assert.match(markup, /Not confirmed\./);
  assert.match(markup, /Open WordPress → Plugins/);
  assert.match(markup, /did not and will not send it again/);
  for (const outcome of ["succeeded", "failed"])
    assert.match(
      markup,
      new RegExp(
        `/_dashboard/jobs/resolve\\?job=job-9&amp;outcome=${outcome}&amp;kind=setup`,
      ),
    );
  assert.match(markup, /confirmAction/);
  assert.match(markup, /It completed/);
  assert.match(markup, /It did not happen/);
});

test("path parsing is Go's: a trailing /stream selects the stream, nested paths are nothing", () => {
  assert.deepEqual(parseSetupJobPath("/_dashboard/setup/jobs/abc"), {
    id: "abc",
    stream: false,
  });
  assert.deepEqual(parseSetupJobPath("/_dashboard/setup/jobs/abc/stream"), {
    id: "abc",
    stream: true,
  });
  for (const path of ["/_dashboard/setup/jobs/", "/_dashboard/setup/jobs/a/b"])
    assert.equal(parseSetupJobPath(path), undefined, path);
});

/* -------------------------------------------------------------------------- */
/* Start                                                                       */
/* -------------------------------------------------------------------------- */

test("3: start queues a durable job, returns at once and repaints with its progress page", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  const { stream } = await runStart(world);
  const [job] = world.runtime.jobs.list({ kind: "setup" });
  assert.equal(job.status, "queued");
  assert.equal(job.profile, "main");
  assert.equal(job.targetEnvId, "env-1");
  assert.equal(job.input.aiAbilities, true);
  assert.equal(world.wakes.length, 1, "the alarm was armed");
  assert.deepEqual(world.provider.mutatingCalls(), [], "nothing ran inline");

  assert.deepEqual(stream.signals[0], { setup: { submitting: false } });
  const main = stream.last("main");
  assert.match(main.html, /Setup is queued/);
  assert.match(
    main.html,
    new RegExp(`/_dashboard/setup/jobs/${job.id}/stream\\?rev=0`),
  );
  assert.match(main.html, />Example<\/dd>/, "the Sites link's labels are kept");
  assert.equal(stream.closed, true);
});

test("3b: a second start for an active target reuses the job and queues nothing", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  await runStart(world);
  await runStart(world);
  assert.equal(world.runtime.jobs.list({ kind: "setup" }).length, 1);
  assert.equal(world.wakes.length, 1, "armed once, for the one job created");
});

test("3c: two people starting the same setup share one job", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  await runStart(world);
  world.context.actor = human("bob");
  const second = await runStart(world);
  assert.equal(world.runtime.jobs.list({ kind: "setup" }).length, 1);
  assert.match(second.stream.last("main").html, /Setup is queued/);
});

test("4: setup refuses to start without explicit AI Abilities approval", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  const { stream } = await runStart(world, {
    setup: { enableAiAbilities: false },
  });
  assert.equal(world.runtime.jobs.list().length, 0);
  assert.match(stream.last("toast").html, /Approve enabling AI Abilities/);
  assert.deepEqual(stream.signals[0], { setup: { submitting: false } });
  assert.ok(
    world.diagnostics.some((entry) => entry.payload.code === "usage_error"),
  );
});

test("an unknown hosting profile is a start failure, not an instant failed job", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  const { stream } = await runStart(world, APPROVED, {
    ...TARGET,
    profile: "nope",
  });
  assert.equal(world.runtime.jobs.list().length, 0);
  assert.ok(stream.last("toast").html.includes("danger"));
});

test("3g: closing the dashboard does not stop a setup, the engine owns the job's lifetime", async () => {
  const provider = wpProvider();
  const world = await webWorld({ fetch: siteFetch(), provider });
  // The member starts a setup and goes away at once: the request's abort
  // signal fires and every service object of this "process" is dropped.
  const closed = new AbortController();
  const { stream } = await run(startHandler(world), {
    method: "POST",
    path: "/_dashboard/setup/start",
    query: TARGET,
    signals: APPROVED,
    signal: closed.signal,
  });
  closed.abort();
  assert.equal(stream.closed, true);
  const [queuedJob] = world.runtime.jobs.list({ kind: "setup" });
  assert.equal(
    queuedJob.status,
    "queued",
    "persisted, not held by the request",
  );
  assert.deepEqual(provider.mutatingCalls(), [], "nothing ran inline");

  // The alarm, not any request, runs it to completion. A brand-new service
  // over the same durable state (a recreated Durable Object) sees the result.
  await world.engine.runAlarm();
  const { createSetupJobService } =
    await import("../dist/web/services/setup-jobs.js");
  const reborn = createSetupJobService({ operations: world.ops });
  const finished = await reborn.getFor(world.actor, queuedJob.id);
  assert.equal(finished.status, "succeeded");
  assert.ok(finished.result !== null, "the result survived with the job");
});

test("the temporary installer approval reaches a cPanel target only when ticked, and never another provider's", async () => {
  for (const [profile, ticked, expected] of [
    ["cpanel", true, true],
    ["cpanel", false, undefined],
    ["main", true, undefined],
  ]) {
    const world = await webWorld({
      fetch: siteFetch(),
      provider: wpProvider(),
    });
    await runStart(
      world,
      { setup: { enableAiAbilities: true, allowTemporaryInstaller: ticked } },
      { ...TARGET, profile },
    );
    const [job] = world.runtime.jobs.list({ kind: "setup" });
    assert.equal(
      job.input.temporaryInstaller,
      expected,
      `${profile}/${String(ticked)}`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* The job routes                                                              */
/* -------------------------------------------------------------------------- */

async function queued(world) {
  await runStart(world);
  return world.runtime.jobs.list({ kind: "setup" })[0];
}

test("6: the job route patches setup-work outer", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  const job = await queued(world);
  const { stream } = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}`,
  });
  assert.equal(stream.patches.length, 1);
  assert.equal(stream.patches[0].selector, "setup-work");
  assert.equal(stream.patches[0].mode, "outer");
  assert.match(stream.patches[0].html, /id="setup-work"/);
});

test("8: an unknown or malformed job path is a JSON 404, not a stream", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  for (const path of [
    "/_dashboard/setup/jobs/does-not-exist",
    "/_dashboard/setup/jobs/does-not-exist/stream",
    "/_dashboard/setup/jobs/a/b",
    "/_dashboard/setup/jobs/",
  ]) {
    const { response } = await run(jobHandler(world), { path });
    assert.equal(response.kind, "json", path);
    assert.equal(response.status, 404, path);
  }
});

test("7: the stream stops when the client goes away", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  const job = await queued(world);
  const controller = new AbortController();
  controller.abort();
  const { stream } = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}/stream`,
    signal: controller.signal,
  });
  assert.deepEqual(stream.patches, []);
  assert.equal(stream.closed, true);
});

test("the progress stream is finite and re-arms itself: stream one ends pointing at stream two", async () => {
  const world = await webWorld({ fetch: siteFetch(), provider: wpProvider() });
  const job = await queued(world);
  world.runtime.jobs.claim(job.id); // running: a long setup holds the slot
  world.runtime.jobs.appendEvent(job.id, "info", "Checking PHP version.");

  // Stream 1: paints inner while it runs, then re-arms with rev=1 and ends.
  const first = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}/stream`,
  });
  const patches = first.stream.patches;
  assert.ok(patches.length >= 2, "it painted, then re-armed");
  assert.equal(patches[0].mode, "inner");
  assert.doesNotMatch(
    patches[0].html,
    /data-init/,
    "never re-sends the wrapper mid-stream",
  );
  const rearm = patches.at(-1);
  assert.equal(rearm.mode, "outer");
  assert.equal(rearm.selector, "setup-work");
  const next = streamUrl(rearm.html);
  assert.equal(next, `/_dashboard/setup/jobs/${job.id}/stream?rev=1`);
  assert.equal(first.stream.closed, true);

  // The job finishes while the browser follows the new URL.
  world.runtime.jobs.finish(job.id, {
    status: "failed",
    message: "The site is down.",
    result: { code: "network_error", message: "The site is down." },
  });
  const { path, query } = splitUrl(next);
  const second = await run(jobHandler(world), { path, query });
  const settled = second.stream.patches.at(-1);
  assert.equal(settled.mode, "outer");
  assert.doesNotMatch(
    settled.html,
    /data-init/,
    "a settled job re-arms nothing",
  );
  assert.match(settled.html, /network_error: The site is down\./);
  assert.equal(second.stream.patches.length, 1);

  // And a third request at a higher rev with the job still going keeps counting up.
  const another = await webWorld({
    fetch: siteFetch(),
    provider: wpProvider(),
  });
  const other = await queued(another);
  another.runtime.jobs.claim(other.id);
  const third = await run(jobHandler(another), {
    path: `/_dashboard/setup/jobs/${other.id}/stream`,
    query: { rev: "7" },
  });
  assert.equal(
    streamUrl(third.stream.patches.at(-1).html),
    `/_dashboard/setup/jobs/${other.id}/stream?rev=8`,
  );
  // A hostile rev is just 0.
  const hostile = await run(jobHandler(another), {
    path: `/_dashboard/setup/jobs/${other.id}/stream`,
    query: { rev: "99999999999" },
  });
  assert.match(streamUrl(hostile.stream.patches.at(-1).html), /rev=1$/);
});

test("the stream paints only when something changed", async () => {
  const world = await webWorld({
    fetch: siteFetch(),
    provider: wpProvider(),
    stepMs: 1000,
  });
  const job = await queued(world);
  world.runtime.jobs.claim(job.id);
  let reads = 0;
  const original = world.context.setupJobs.getFor;
  world.context.setupJobs.getFor = async (...args) => {
    reads += 1;
    if (reads === 3)
      world.runtime.jobs.appendEvent(job.id, "info", "Installing.");
    return original(...args);
  };
  const { stream } = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}/stream`,
  });
  // 1 initial read in the handler + reads inside the loop; paints: first, then once on change, then the re-arm.
  const inner = stream.patches.filter((patch) => patch.mode === "inner");
  assert.equal(inner.length, 2);
  assert.match(inner[1].html, /Installing\./);
});

/* -------------------------------------------------------------------------- */
/* End to end through the engine                                               */
/* -------------------------------------------------------------------------- */

test("5/9: a finished job renders the handoff and no site credential", async () => {
  const provider = wpProvider();
  const world = await webWorld({ fetch: siteFetch(), provider });
  await runStart(world);
  await world.engine.runAlarm();
  const [job] = world.runtime.jobs.list({ kind: "setup" });
  assert.equal(job.status, "succeeded");

  const { stream } = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}`,
  });
  const markup = stream.patches[0].html;
  assert.match(markup, /Novamira is ready/);
  assert.match(markup, /novamira auth login https:\/\/example\.com/);
  assert.match(markup, /Setup does not authorize your AI client/);
  for (const forbidden of [
    "application password",
    "Application Password",
    "site profile",
    "rest_url",
    "username",
    "credential",
  ])
    assert.ok(!markup.includes(forbidden), forbidden);
  assert.doesNotMatch(markup, /data-init/);
});

test("a PHP-too-old run is a failed job with a humanized sentence", async () => {
  const world = await webWorld({
    fetch: siteFetch(),
    provider: wpProvider({ phpVersion: "7.4.33" }),
  });
  await runStart(world);
  await world.engine.runAlarm();
  const [job] = world.runtime.jobs.list({ kind: "setup" });
  assert.equal(job.status, "failed");
  const { stream } = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}`,
  });
  const markup = stream.patches[0].html;
  assert.match(markup, /The site isn&#39;t ready for Novamira yet/);
  assert.match(markup, /server_unsupported: /);
  assert.match(markup, /7\.4\.33/);
});

test("a setup interrupted after a write shows the not-confirmed block, and the operator can record the outcome", async () => {
  const provider = wpProvider({
    onAction: (request) => {
      if (/plugin install/.test(request.body?.wp_command ?? ""))
        throw Object.assign(new Error("reset"), {});
    },
  });
  const world = await webWorld({ fetch: siteFetch(), provider });
  await runStart(world);
  await world.engine.runAlarm();
  const [job] = world.runtime.jobs.list({ kind: "setup" });
  assert.equal(job.status, "needs_verification");
  const { stream } = await run(jobHandler(world), {
    path: `/_dashboard/setup/jobs/${job.id}`,
  });
  assert.match(stream.patches[0].html, /Setup not confirmed/);
  assert.match(stream.patches[0].html, /resolve\?job=/);
  assert.equal(
    provider.mutatingCalls().length,
    1,
    "the ambiguous write was not repeated",
  );
});
