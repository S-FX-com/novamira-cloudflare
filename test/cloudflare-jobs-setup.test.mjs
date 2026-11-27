// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Novamira setup as an alarm-run job: the intents around every mutating
 * subrequest, the failure rules (failed vs needs_verification), idempotent
 * start, and the cleanup ledger (written before anything is placed, encrypted,
 * cleared only on verified removal, retried after abandonment).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CliError } from "../dist/errors.js";
import {
  cleanupContext,
  placementKinds,
} from "../dist/cloudflare/jobs/runners/setup.js";
import {
  defaultCleanupExecutors,
  isSetupCleanupClient,
} from "../dist/cloudflare/jobs/runners/cleanup.js";
import { SETTLE_QUIET_MS } from "../dist/cloudflare/jobs/runners/settle.js";
import { PROTECTED_RESOURCE_PATH } from "../dist/provisioning/compatibility.js";
import { PHP_VERSION_COMMAND } from "../dist/provisioning/phpcompat.js";
import { EXISTING_NOVAMIRA_COMMAND } from "../dist/provisioning/existing.js";
import { NOVAMIRA_DOWNLOAD_URL } from "../dist/provisioning/plugin.js";
import {
  deferred,
  fakeSleep,
  flush,
  forever,
  human,
  jobsWorld,
  makeClock,
  makeProvider,
} from "./cloudflare-jobs-harness.mjs";

const ALICE = human("alice");
const SITE_URL = "https://example.com";
const INPUT = { profile: "main", envId: "env-1", aiAbilities: true };

/* -------------------------------------------------------------------------- */
/* Doubles                                                                     */
/* -------------------------------------------------------------------------- */

function wpAnswer(command, php) {
  if (command === EXISTING_NOVAMIRA_COMMAND) return "[]";
  if (command === PHP_VERSION_COMMAND) return php;
  if (command === "wp option get siteurl" || command === "wp option get home")
    return SITE_URL;
  if (command.startsWith("wp plugin status")) return "Status: Inactive";
  return "";
}

/** A generic WP-CLI provider (the Kinsta-like path of provisionNovamira). */
function wpProvider(options = {}) {
  return makeProvider({
    ...options,
    answer: (request) => {
      if (request.kind !== "run-wp-cli") return options.answer?.(request);
      return {
        provider: "kinsta",
        action: "wp-cli.run",
        status: 200,
        raw: {
          data: {
            result: wpAnswer(request.body.wp_command, options.php ?? "8.2.12"),
          },
        },
      };
    },
  });
}

function metadata(status = 200) {
  const body = {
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
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
    json: async () => body,
  };
}

/** HEAD of the download endpoint answers 405 ("not a verdict"); the site serves its document. */
function siteFetch({ metadataStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url === NOVAMIRA_DOWNLOAD_URL)
      return {
        ok: false,
        status: 405,
        headers: { get: () => null },
        text: async () => "",
        json: async () => ({}),
      };
    if (url === `${SITE_URL}${PROTECTED_RESOURCE_PATH}`)
      return metadata(metadataStatus);
    throw new Error(`unexpected fetch ${url}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const writes = (provider) =>
  provider
    .mutatingCalls()
    .map((request) => request.body?.wp_command ?? request.kind);

async function startSetup(world, input = INPUT) {
  const started = await world.ops.startSetup(ALICE, input);
  return started.jobId;
}

/* -------------------------------------------------------------------------- */
/* The generic WP-CLI path                                                     */
/* -------------------------------------------------------------------------- */

test("setup runs the whole sequence once: four intents, every write sent exactly once", async () => {
  const provider = wpProvider();
  const world = await jobsWorld({ provider, fetch: siteFetch() });
  const jobId = await startSetup(world);
  await world.engine.runAlarm();

  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "succeeded", job.message);
  assert.equal(job.message, "Setup finished.");
  assert.equal(job.result.ready, true);
  assert.equal(job.result.siteUrl, SITE_URL);
  assert.equal(
    job.result.handoff.commandLine,
    `novamira auth login ${SITE_URL}`,
  );
  assert.deepEqual(writes(provider), [
    `wp plugin install ${NOVAMIRA_DOWNLOAD_URL}`,
    "wp plugin activate novamira",
    "wp option update novamira_ai_abilities_enabled 1",
    "wp option update novamira_ai_abilities_domain example.com",
  ]);
  const steps = world.sql
    .exec(
      "SELECT step_id FROM job_steps WHERE job_id = ? ORDER BY intent_at, step_id",
      jobId,
    )
    .toArray()
    .map((row) => row.step_id)
    .sort();
  assert.deepEqual(steps, ["activate", "ai_domain", "ai_enabled", "install"]);
  const events = world.runtime.jobs.events(jobId).map((event) => event.message);
  assert.ok(events.includes("Setup job started."));
  assert.ok(events.includes("Setup finished."));
  assert.ok(
    events.some((message) => /PHP 8\.2\.12 is supported/.test(message)),
  );
  const history = await world.core.history.list("main");
  assert.ok(history.length >= 4);
  assert.ok(history.every((entry) => entry.workflowKind === "novamira-setup"));
  assert.ok(history.every((entry) => entry.workflowStatus === "succeeded"));
  assert.ok(history.every((entry) => entry.actorOid === ALICE.oid));
  assert.equal(world.runtime.ledger.count(), 0, "no placement, no obligation");
});

test("a failure after every sent request finished is failed, with a code and message only", async () => {
  const provider = wpProvider();
  const world = await jobsWorld({
    provider,
    fetch: siteFetch({ metadataStatus: 404 }),
  });
  const jobId = await startSetup(world);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(
    job.status,
    "failed",
    "the install finished; the site is simply not ready",
  );
  assert.deepEqual(Object.keys(job.result).sort(), ["code", "message"]);
  assert.match(job.message, /Novamira is installed and activated, but/);
  assert.doesNotMatch(
    JSON.stringify(job.result),
    /pluginSlug|metadataUrl|details/,
  );
  const view = await world.ops.getJob(ALICE, jobId);
  assert.equal(view.error.code, job.result.code);
  // The writes happened once and are not replayed by a later alarm.
  await world.engine.runAlarm();
  assert.equal(writes(provider).length, 4);
});

test("a failure before any write is failed and leaves no intent", async () => {
  const provider = wpProvider({ php: "7.4.33" });
  const world = await jobsWorld({ provider, fetch: siteFetch() });
  const jobId = await startSetup(world);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed");
  assert.equal(job.result.code, "server_unsupported");
  assert.deepEqual(writes(provider), []);
  assert.equal(world.runtime.jobs.hasDispatched(jobId), false);
});

test("a write that throws leaves the job needs_verification and is never re-sent", async () => {
  const provider = wpProvider({
    onAction: (request) => {
      if (/plugin install/.test(request.body?.wp_command ?? ""))
        throw new CliError(
          "network_error",
          "The provider connection was reset.",
        );
    },
  });
  const world = await jobsWorld({ provider, fetch: siteFetch() });
  const jobId = await startSetup(world);
  await world.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.equal(job.result.code, "network_error");
  assert.match(job.message, /connection was reset/);
  assert.ok(
    world.runtime.jobs
      .events(jobId)
      .some((event) => /not confirmed; check Plugins/.test(event.message)),
  );
  assert.equal(
    writes(provider).filter((command) => /plugin install/.test(command)).length,
    1,
  );
  assert.equal(
    writes(provider).length,
    1,
    "nothing after the ambiguous write was sent",
  );
  // A later alarm does not touch it: setup has nothing to observe.
  await world.engine.runAlarm();
  world.now.advance(2 * 24 * 3600_000);
  await world.engine.runAlarm();
  assert.equal(writes(provider).length, 1);
  assert.equal(world.runtime.jobs.get(jobId).status, "needs_verification");
  // An unconfirmed setup does not hold its target: starting again is the recovery path.
  const again = await world.ops.startSetup(ALICE, INPUT);
  assert.equal(again.created, true);
  assert.notEqual(again.jobId, jobId);
});

test("starting setup twice runs it once", async () => {
  const provider = wpProvider();
  const world = await jobsWorld({ provider, fetch: siteFetch() });
  const first = await startSetup(world);
  const second = await startSetup(world);
  assert.equal(second, first);
  await world.engine.runAlarm();
  assert.equal(writes(provider).length, 4);
  assert.equal(world.runtime.jobs.list({ kind: "setup" }).length, 1);
});

test("a crash in the middle of a setup is never replayed: needs_verification, one install", async () => {
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const reached = deferred();
  const provider = wpProvider({
    onAction: async (request) => {
      if (/plugin install/.test(request.body?.wp_command ?? "")) {
        dead.value = true;
        reached.resolve();
        await forever();
      }
    },
  });
  const world = await jobsWorld({
    now,
    provider,
    fetch: siteFetch(),
    sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
  });
  const jobId = await startSetup(world);
  void world.engine.runAlarm();
  await reached.promise;
  await flush();
  const b = world.instance("instance-B", { engine: { sleep: fakeSleep(now) } });
  assert.deepEqual(b.engine.interruptOrphans(), [jobId]);
  await b.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.equal(
    writes(provider).filter((command) => /plugin install/.test(command)).length,
    1,
  );
});

/* -------------------------------------------------------------------------- */
/* The cleanup ledger                                                          */
/* -------------------------------------------------------------------------- */

/**
 * What the Hostinger adapter answers: warnings plus its own evidence about the
 * helper (an obligation is cleared only on `removed_verified` / `never_placed`).
 */
function hostingerResult(warnings = [], evidence) {
  return {
    provider: "hostinger",
    action: "setup-novamira",
    status: 200,
    raw: {
      siteUrl: SITE_URL,
      version: "1.11.1",
      aiEnabled: true,
      warnings,
      temporary: {
        "hostinger-helper":
          evidence ??
          (warnings.length === 0 ? "removed_verified" : "unverified"),
      },
    },
  };
}

function placementProvider(options = {}) {
  return makeProvider({
    provider: options.provider ?? "hostinger",
    ...options,
    answer: (request) =>
      request.kind === "setup-novamira"
        ? (options.result ?? hostingerResult())
        : options.answer?.(request),
  });
}

test("placement kinds by provider", () => {
  const request = { kind: "setup-novamira", envId: "e" };
  assert.deepEqual(placementKinds("hostinger", request), ["hostinger-helper"]);
  assert.deepEqual(placementKinds("cpanel", request), []);
  assert.deepEqual(
    placementKinds("cpanel", { ...request, allowTemporaryInstaller: true }),
    ["cpanel-installer"],
  );
  // A WHM session exists only on the installer path.
  assert.deepEqual(placementKinds("whm", request), []);
  assert.deepEqual(
    placementKinds("whm", { ...request, allowTemporaryInstaller: true }),
    ["whm-session", "cpanel-installer"],
  );
  for (const provider of [
    "kinsta",
    "plesk",
    "cloudways",
    "sandywp",
    "wpengine",
  ])
    assert.deepEqual(placementKinds(provider, request), [], provider);
});

test("the obligation exists, encrypted, before the provider is asked to place anything", async () => {
  let seen;
  const world = await jobsWorld({ fetch: siteFetch() });
  const provider = placementProvider({
    onAction: (request) => {
      if (request.kind !== "setup-novamira") return;
      const [job] = world.runtime.jobs.list({ kind: "setup" });
      seen = world.runtime.ledger.listForJob(job.id);
    },
  });
  const instance = world.instance("instance-A", { provider });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, "hostinger-helper");
  assert.equal(seen[0].provider, "hostinger");
  assert.equal(seen[0].subject, "env-1");
  assert.equal(seen[0].jobId, jobId);
  // The payload is sealed: no plaintext env id, profile or run id in the bytes.
  const text = Buffer.from(seen[0].payload).toString("latin1");
  for (const secret of ["env-1", "main", jobId, "runId"])
    assert.equal(text.includes(secret), false, secret);
  // And it opens, with the right context only.
  const sealer = (
    await import("../dist/cloudflare/jobs/sealed-payload.js")
  ).createPayloadSealer(world.ring, "ws-jobs");
  assert.deepEqual(
    await sealer.open(
      cleanupContext(jobId, "hostinger-helper"),
      seen[0].payload,
    ),
    { runId: jobId, envId: "env-1", profile: "main", kind: "hostinger-helper" },
  );
  await assert.rejects(
    sealer.open(cleanupContext(jobId, "cpanel-installer"), seen[0].payload),
  );
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
  assert.equal(
    world.runtime.ledger.count(),
    0,
    "cleared: the adapter verified its own removal",
  );
});

test("the obligation survives a result with cleanup warnings and is retried with backoff until verified", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const provider = placementProvider({
    result: hostingerResult(["The temporary helper could not be removed."]),
  });
  const attempts = [];
  const instance = world.instance("instance-A", {
    provider,
    engine: {
      executors: {
        "hostinger-helper": async ({ payload, client }) => {
          attempts.push({ payload, provider: client.provider });
          if (attempts.length === 1) throw new Error("host unreachable");
        },
      },
    },
  });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();
  // The job itself finished; the first cleanup attempt ran in the same alarm and failed.
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].payload, {
    runId: jobId,
    envId: "env-1",
    profile: "main",
    kind: "hostinger-helper",
  });
  const [kept] = world.runtime.ledger.listForJob(jobId);
  assert.equal(kept.attempts, 1);
  assert.match(kept.lastError, /unexpected internal error/);
  assert.ok(
    world.runtime.jobs
      .events(jobId)
      .some((event) => /may still be on the site/.test(event.message)),
  );
  // Backoff: not due again until 30 s later; then it succeeds and is cleared.
  assert.ok(instance.engine.nextWakeAt() - world.now() <= 60_000);
  world.now.advance(61_000);
  await instance.engine.runAlarm();
  assert.equal(attempts.length, 2);
  assert.equal(world.runtime.ledger.count(), 0);
  assert.ok(world.audit().some((row) => row.kind === "cleanup.cleared"));
});

test("an abandoned setup is cleaned up by the next instance's alarm", async () => {
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const reached = deferred();
  const provider = placementProvider({
    onAction: async (request) => {
      if (request.kind !== "setup-novamira") return;
      dead.value = true;
      reached.resolve();
      await forever();
    },
  });
  const world = await jobsWorld({
    now,
    fetch: siteFetch(),
    provider,
    sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
  });
  const jobId = await startSetup(world);
  void world.engine.runAlarm();
  await reached.promise;
  await flush();
  // While the (dead) instance still "owns" the running job, nothing is due.
  assert.deepEqual(world.runtime.ledger.listDue(now() + 1000), []);

  const cleaned = [];
  const b = world.instance("instance-B", {
    engine: {
      sleep: fakeSleep(now),
      executors: {
        "hostinger-helper": ({ payload }) => {
          cleaned.push(payload.runId);
        },
      },
    },
  });
  b.engine.interruptOrphans();
  assert.equal(world.runtime.jobs.get(jobId).status, "needs_verification");
  assert.equal(world.runtime.ledger.listDue(now() + 1000).length, 1);
  await b.engine.runAlarm();
  assert.deepEqual(cleaned, [jobId], "the removal itself is not delayed");
  assert.equal(
    world.runtime.ledger.count(),
    1,
    "but a setup that just ended is not believed clean until the quiet period is over",
  );
  now.advance(SETTLE_QUIET_MS + 1000);
  await b.engine.runAlarm();
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(
    provider.requests.filter((request) => request.kind === "setup-novamira")
      .length,
    1,
    "cleaning up never re-sends the setup",
  );
});

test("the deadline aborts a setup, leaves it unconfirmed and attempts its cleanup", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const provider = placementProvider({
    onAction: (request) =>
      request.kind === "setup-novamira"
        ? new Promise((_, reject) =>
            request.signal.addEventListener("abort", () =>
              reject(request.signal.reason),
            ),
          )
        : undefined,
  });
  const cleaned = [];
  const instance = world.instance("instance-A", {
    provider,
    engine: {
      deadlineMs: 60_000,
      tickMs: 5000,
      graceMs: 4000,
      executors: {
        "hostinger-helper": ({ payload }) => cleaned.push(payload.kind),
      },
    },
  });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification");
  assert.match(job.message, /time one alarm may run/);
  assert.deepEqual(cleaned, ["hostinger-helper"]);
  assert.equal(world.runtime.ledger.count(), 1, "quiet period, then cleared");
  world.now.advance(SETTLE_QUIET_MS + 1000);
  await instance.engine.runAlarm();
  assert.equal(world.runtime.ledger.count(), 0);
});

test("without an adapter hook the cleanup fails loudly and keeps the obligation", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const provider = placementProvider({
    result: hostingerResult(["The temporary helper could not be removed."]),
  });
  const instance = world.instance("instance-A", { provider });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();
  const [kept] = world.runtime.ledger.listForJob(jobId);
  assert.equal(kept.attempts, 1);
  assert.match(
    kept.lastError,
    /cannot remove the temporary setup files from hostinger automatically/,
  );
  // Nothing can fix this by retrying, so it is looked at once a day, not every
  // few minutes: no alarm spam, and it is never swept.
  assert.ok(
    instance.engine.nextWakeAt() - world.now() >= 23 * 60 * 60_000,
    "deferred a day",
  );
  for (let index = 0; index < 8; index += 1) {
    world.now.advance(16 * 60_000);
    await instance.engine.runAlarm();
  }
  assert.equal(world.runtime.ledger.listForJob(jobId)[0].attempts, 1);
  world.now.advance(24 * 60 * 60_000);
  await instance.engine.runAlarm();
  assert.equal(world.runtime.ledger.listForJob(jobId)[0].attempts, 2);
  assert.equal(world.runtime.ledger.count(), 1, "never dropped");
  // The operator is told once, on the job and in the audit trail.
  const manual = world.runtime.jobs
    .events(jobId)
    .filter((event) =>
      /cannot remove them by itself/.test(event.message),
    );
  assert.equal(manual.length, 1);
  assert.equal(
    world.audit().filter((row) => row.kind === "cleanup.manual_required")
      .length,
    1,
  );
});

test("a refusal before anything was sent is a plain failure and leaves no obligation", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const refused = placementProvider({
    provider: "whm",
    onAction: (request) => {
      if (request.kind === "setup-novamira")
        throw new CliError(
          "confirmation_required",
          "This cPanel account has no WP Toolkit. Approve the temporary installer to continue.",
        );
    },
  });
  const instance = world.instance("instance-A", { provider: refused });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "failed", "nothing was applied");
  assert.equal(job.result.code, "confirmation_required");
  assert.match(job.message, /Approve the temporary installer/);
  assert.equal(
    world.runtime.ledger.count(),
    0,
    "the obligation recorded before the attempt is cleared: nothing was placed",
  );
  assert.equal(
    (await world.ops.getJob(ALICE, jobId)).error.code,
    "confirmation_required",
  );
  // Every definite pre-send refusal is a failure, not an unknown outcome.
  for (const code of [
    "usage_error",
    "provider_unsupported",
    "credential_missing",
    "server_unsupported",
  ]) {
    const other = await jobsWorld({ fetch: siteFetch() });
    const provider = placementProvider({
      onAction: (request) => {
        if (request.kind === "setup-novamira")
          throw new CliError(code, `refused: ${code}`);
      },
    });
    const run = other.instance("instance-A", { provider });
    const id = (await run.engine.operations.startSetup(ALICE, INPUT)).jobId;
    await run.engine.runAlarm();
    assert.equal(other.runtime.jobs.get(id).status, "failed", code);
    assert.equal(other.runtime.ledger.count(), 0, code);
  }
});

test("an error that may have come after something was placed stays unconfirmed and keeps the obligation", async () => {
  for (const code of [
    "credential_invalid",
    "timeout",
    "network_error",
    "provider_error",
  ]) {
    const world = await jobsWorld({ fetch: siteFetch() });
    const provider = placementProvider({
      onAction: (request) => {
        if (request.kind === "setup-novamira")
          throw new CliError(code, `stopped: ${code}`);
      },
    });
    const instance = world.instance("instance-A", { provider });
    const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
      .jobId;
    await instance.engine.runAlarm();
    assert.equal(
      world.runtime.jobs.get(jobId).status,
      "needs_verification",
      code,
    );
    assert.equal(world.runtime.ledger.listForJob(jobId).length, 1, code);
  }
});

test("a provider client that offers cleanupSetupLeftovers is cleaned through it", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const calls = [];
  const provider = placementProvider({
    result: hostingerResult(["The temporary helper could not be removed."]),
  });
  const original = provider.client.bind(provider);
  provider.client = () => ({
    ...original(),
    cleanupSetupLeftovers: async (input) => {
      calls.push({ envId: input.envId, runId: input.runId, kind: input.kind });
    },
  });
  assert.equal(isSetupCleanupClient(provider.client()), true);
  assert.equal(isSetupCleanupClient(original()), false);
  const instance = world.instance("instance-A", { provider });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();
  assert.deepEqual(calls, [
    { envId: "env-1", runId: jobId, kind: "hostinger-helper" },
  ]);
  assert.equal(world.runtime.ledger.count(), 0);
  assert.deepEqual(Object.keys(defaultCleanupExecutors).sort(), [
    "cpanel-installer",
    "hostinger-helper",
    "whm-session",
  ]);
});

test("a provider that places nothing records no obligation", async () => {
  const provider = placementProvider({ provider: "plesk" });
  const world = await jobsWorld({ fetch: siteFetch() });
  const instance = world.instance("instance-A", { provider });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  await instance.engine.runAlarm();
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
});

test("a crash in the middle of a cleanup attempt keeps the obligation; the next instance retries after the lease lapses", async () => {
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const reached = deferred();
  const world = await jobsWorld({
    now,
    fetch: siteFetch(),
    sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
  });
  const provider = placementProvider({
    result: hostingerResult(["The temporary helper could not be removed."]),
  });
  const a = world.instance("instance-A", {
    provider,
    engine: {
      sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
      executors: {
        "hostinger-helper": async () => {
          // The process dies while it is removing the helper.
          dead.value = true;
          reached.resolve();
          await forever();
        },
      },
    },
  });
  const jobId = (await a.engine.operations.startSetup(ALICE, INPUT)).jobId;
  void a.engine.runAlarm();
  await reached.promise;
  await flush();
  assert.equal(world.runtime.jobs.get(jobId).status, "succeeded");
  assert.equal(
    world.runtime.ledger.count(),
    1,
    "not cleared: removal was never verified",
  );
  // Leased to the dead worker: nothing else touches it yet.
  assert.deepEqual(world.runtime.ledger.listDue(now() + 60_000), []);

  const attempts = [];
  const b = world.instance("instance-B", {
    provider,
    engine: {
      sleep: fakeSleep(now),
      executors: {
        "hostinger-helper": ({ payload }) => {
          attempts.push(payload.runId);
        },
      },
    },
  });
  b.engine.interruptOrphans();
  now.advance(5 * 60_000 + 1);
  await b.engine.runAlarm();
  assert.deepEqual(attempts, [jobId]);
  assert.equal(world.runtime.ledger.count(), 0);
});

test("two simultaneous setup starts create one job", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const results = await Promise.all([
    world.ops.startSetup(ALICE, INPUT),
    world.ops.startSetup(human("bob"), INPUT),
    world.ops.startSetup(ALICE, INPUT),
  ]);
  assert.equal(new Set(results.map((result) => result.jobId)).size, 1);
  assert.equal(results.filter((result) => result.created).length, 1);
});

test("cancelJobsFor aborts the signal of a principal's running job, and only theirs", async () => {
  const world = await jobsWorld({ fetch: siteFetch() });
  const started = deferred();
  const provider = placementProvider({
    onAction: (request) => {
      if (request.kind !== "setup-novamira") return undefined;
      started.resolve();
      return new Promise((_, reject) =>
        request.signal.addEventListener("abort", () =>
          reject(request.signal.reason),
        ),
      );
    },
  });
  const instance = world.instance("instance-A", {
    provider,
    engine: {
      tickMs: 1000,
      deadlineMs: 10 * 60_000,
      executors: { "hostinger-helper": () => undefined },
    },
  });
  const jobId = (await instance.engine.operations.startSetup(ALICE, INPUT))
    .jobId;
  const run = instance.engine.runAlarm();
  await started.promise;
  const bobKey = `${human("bob").tid}:${human("bob").oid}`.toLowerCase();
  const aliceKey = `${ALICE.tid}:${ALICE.oid}`.toLowerCase();
  assert.deepEqual(instance.engine.cancelJobsFor(bobKey), []);
  assert.deepEqual(instance.engine.cancelJobsFor(aliceKey), [jobId]);
  await run;
  const job = world.runtime.jobs.get(jobId);
  assert.equal(job.status, "needs_verification", "the request had been sent");
  assert.match(job.message, /cancelled/);
  world.now.advance(SETTLE_QUIET_MS + 1000);
  await instance.engine.runAlarm();
  assert.equal(
    world.runtime.ledger.count(),
    0,
    "the cleanup ran after the cancel",
  );
});
