// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The real provider-API adapters (Hostinger, cPanel installer, WHM) driven by
 * the real job engine, over node:sqlite: placement flag -> job outcome,
 * evidence -> ledger, cleanup by the alarm, settlement by READ.
 *
 * What is proven here and nowhere else: a bad API key is a plain failure; the
 * same 401 after a placement is not; an obligation is cleared only on evidence;
 * a cleanup that fails once succeeds on the next tick and one that stays
 * ambiguous never clears; a crash between the intent and the answer never
 * re-sends the setup; the outcome is settled by a read that changes nothing.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  SETTLE_QUIET_MS,
  settleSetupByRead,
} from "../dist/cloudflare/jobs/runners/settle.js";
import { CliError } from "../dist/errors.js";
import {
  cleanupHostingerSetup,
  inspectHostingerNovamira,
  setupHostingerNovamira,
} from "../dist/hosting/providers/hostinger-setup.js";
import { createCpanelClientWith } from "../dist/hosting/providers/cpanel.js";
import { PROTECTED_RESOURCE_PATH } from "../dist/provisioning/compatibility.js";
import { cpanelFixture } from "./helpers/cpanel-fixture.mjs";
import {
  RUN_ID,
  fakeHostinger,
  memoryAccount,
  networkError,
  slugFor,
  unauthorized,
  whmServer,
} from "./helpers/setup-leftovers-fixtures.mjs";
import { whmFixture } from "./helpers/whm-fixture.mjs";
import {
  flush,
  forever,
  human,
  jobsWorld,
  makeClock,
  deferred,
  fakeSleep,
} from "./cloudflare-jobs-harness.mjs";

const ALICE = human("alice");
const SITE = "https://example.com";
const HOSTINGER_INPUT = { profile: "main", envId: "123", aiAbilities: true };
const noSleep = async () => undefined;

/* -------------------------------------------------------------------------- */
/* Doubles around the REAL adapters                                            */
/* -------------------------------------------------------------------------- */

const refuse = () =>
  Promise.reject(new CliError("provider_unsupported", "not used here"));

/** A ProviderClient whose setup, cleanup and inspection are the real Hostinger code. */
function hostingerClient(account) {
  return {
    provider: "hostinger",
    validate: async () => ({ provider: "hostinger", status: "active" }),
    listSites: async () => [],
    getSite: refuse,
    listEnvironments: async () => [],
    read: refuse,
    operationStatus: refuse,
    action: (request) =>
      request.kind === "setup-novamira"
        ? setupHostingerNovamira(account.http, account.fetcher, request, {
            sleep: noSleep,
          })
        : refuse(),
    cleanupSetupLeftovers: (input) =>
      cleanupHostingerSetup(account.http, input, { sleep: noSleep }),
    inspectNovamira: (input) => inspectHostingerNovamira(account.http, input),
  };
}

/**
 * The harness's provider shape around a REAL client (a class instance with
 * private state, so it is wrapped by a proxy, never spread). `hooks` replace
 * (or, set to `undefined`, remove) individual methods.
 */
const around = (client, hooks = {}) => ({
  kind: client.provider,
  requests: [],
  reads: [],
  statusReads: [],
  client: () =>
    new Proxy(client, {
      get(target, key) {
        if (key in hooks) return hooks[key];
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
});

/** The site's public readiness document, served or not. */
function site({ served = true, host = "example.com" } = {}) {
  const state = { served, requests: [] };
  const body = {
    resource: `https://${host}/wp-json/mcp/novamira-oauth`,
    authorization_servers: [`https://${host}`],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
    novamira: {
      plugin_version: "1.12.4",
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
  state.fetch = async (url, init = {}) => {
    state.requests.push({ url: String(url), method: init.method ?? "GET" });
    const ok = String(url) === `https://${host}${PROTECTED_RESOURCE_PATH}`;
    const status = ok && state.served ? 200 : 404;
    return {
      ok: status === 200,
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
  return state;
}

async function runSetup(world, input = HOSTINGER_INPUT) {
  const started = await world.ops.startSetup(ALICE, input);
  await world.engine.runAlarm();
  return started.jobId;
}
const job = (world, id) => world.runtime.jobs.get(id);
const eventsOf = (world, id) =>
  world.runtime.jobs.events(id).map((event) => event.message);
const auditKinds = (world) => world.audit().map((row) => row.kind);
const onlyReads = (calls) => calls.every((call) => call.method === "GET");
/** A job as one line, for assertion messages. */
const why = (world, id) =>
  `${job(world, id).status}: ${job(world, id).message} | ${eventsOf(world, id).join(" / ")}`;

/* -------------------------------------------------------------------------- */
/* A rejected credential                                                       */
/* -------------------------------------------------------------------------- */

test("an intent the job store refuses leaves no phantom obligation: the obligation was recorded, the provider was never asked", async () => {
  const account = fakeHostinger();
  const base = around(hostingerClient(account));
  let world;
  let interrupted = false;
  const provider = {
    ...base,
    client: () => {
      // Another instance declares the running job orphaned just before the
      // runner's first mutating request: its intent is then refused.
      if (!interrupted) {
        interrupted = true;
        world.instance("instance-B").runtime.jobs.interruptOrphans();
      }
      return base.client();
    },
  };
  world = await jobsWorld({ provider, fetch: site().fetch });
  const id = await runSetup(world);
  assert.equal(job(world, id).status, "needs_verification");
  assert.equal(account.transfers.filter((t) => t.method).length, 0);
  assert.equal(account.requestsTo("/activate").length, 0);
  assert.equal(
    world.runtime.ledger.count(),
    0,
    "nothing was sent, so nothing is owed",
  );
});

test("a bad API key before anything was placed is a plain failure that clears the obligation", async () => {
  const account = fakeHostinger({
    on: (step) => {
      if (step === "installations") throw unauthorized();
    },
  });
  const web = site();
  const world = await jobsWorld({
    provider: around(hostingerClient(account)),
    fetch: web.fetch,
  });
  const id = await runSetup(world);
  const row = job(world, id);
  assert.equal(row.status, "failed", "not 'setup not confirmed'");
  assert.equal(row.result.code, "credential_invalid");
  assert.match(row.message, /Nothing was changed on the site/);
  assert.match(row.message, /update the credential/);
  assert.equal(world.runtime.ledger.count(), 0, "nothing to clean up");
  assert.equal(account.transfers.filter((t) => t.method).length, 0);
  // No cleanup was ever attempted, and the journal says failed.
  assert.ok(!auditKinds(world).includes("cleanup.attempt"));
  const history = await world.core.history.list("main");
  assert.ok(history.every((entry) => entry.status !== "needs_verification"));
});

test("the same 401 AFTER a placement is not a plain failure: the job stays unconfirmed until the artefact is verified gone", async () => {
  let armed = false;
  const account = fakeHostinger({
    on: (step) => {
      if (step === "tus-patch") armed = true;
      // Every read and write after the upload is refused, cleanup included.
      if (armed && step !== "tus-patch") throw unauthorized();
    },
  });
  const web = site({ served: false });
  const world = await jobsWorld({
    provider: around(hostingerClient(account)),
    fetch: web.fetch,
  });
  const id = await runSetup(world);
  const row = job(world, id);
  assert.equal(row.status, "needs_verification");
  assert.equal(row.result.code, "provider_error");
  assert.equal(world.runtime.ledger.listForJob(id).length, 1, "kept");
  // The alarm's own cleanup tried (the job is no longer running) and failed.
  const [kept] = world.runtime.ledger.listForJob(id);
  assert.ok(kept.attempts >= 1);
  assert.match(kept.lastError, /rejected the credential/);
  assert.equal(job(world, id).status, "needs_verification", "never settled");
});

/* -------------------------------------------------------------------------- */
/* Evidence, cleanup, settlement                                               */
/* -------------------------------------------------------------------------- */

test("a setup whose adapter verified its own removal clears its obligation and succeeds", async () => {
  const account = fakeHostinger();
  const web = site();
  const world = await jobsWorld({
    provider: around(hostingerClient(account)),
    fetch: web.fetch,
  });
  const id = await runSetup(world);
  assert.equal(job(world, id).status, "succeeded", why(world, id));
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(account.dirOf(id), undefined);
});

test("every placing request carries the job id as its run id, and the obligation is sealed under it", async () => {
  const account = fakeHostinger();
  const seen = [];
  const client = hostingerClient(account);
  const world = await jobsWorld({
    provider: around(client, {
      action: (request) => {
        seen.push(request);
        return client.action(request);
      },
    }),
    fetch: site().fetch,
  });
  const id = await runSetup(world);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].runId, id);
  // The helper of this run is named by it (a later cleanup can recompute it).
  assert.ok(
    account.transfers
      .filter((t) => t.method)
      .every((t) => t.url.includes("novamira-hq-setup-")),
  );
});

test("a result without evidence, or with 'unverified', keeps the obligation (never cleared on a claim)", async () => {
  for (const temporary of [
    undefined,
    { "hostinger-helper": "unverified" },
    {},
  ]) {
    const attempts = [];
    const world = await jobsWorld({
      fetch: site().fetch,
      provider: around(hostingerClient(fakeHostinger()), {
        action: async () => ({
          provider: "hostinger",
          action: "setup-novamira",
          status: 200,
          // No warnings at all: the OLD rule would have cleared on this alone.
          raw: {
            siteUrl: SITE,
            version: "1.12.4",
            aiEnabled: true,
            warnings: [],
            ...(temporary === undefined ? {} : { temporary }),
          },
        }),
        // The alarm's own cleanup cannot verify anything either.
        cleanupSetupLeftovers: async (input) => {
          attempts.push(input.runId);
          throw networkError();
        },
      }),
    });
    const id = await runSetup(world);
    assert.equal(job(world, id).status, "succeeded", why(world, id));
    assert.equal(
      world.runtime.ledger.listForJob(id).length,
      1,
      JSON.stringify(temporary),
    );
    assert.deepEqual(attempts, [id], "retried by the alarm, with the run id");
  }
  // And with evidence the same result clears at once, with no cleanup needed.
  const attempts = [];
  const cleared = await jobsWorld({
    fetch: site().fetch,
    provider: around(hostingerClient(fakeHostinger()), {
      action: async () => ({
        provider: "hostinger",
        action: "setup-novamira",
        status: 200,
        raw: {
          siteUrl: SITE,
          version: "1.12.4",
          aiEnabled: true,
          warnings: [],
          temporary: { "hostinger-helper": "removed_verified" },
        },
      }),
      cleanupSetupLeftovers: async (input) => {
        attempts.push(input.runId);
      },
    }),
  });
  await runSetup(cleared);
  assert.equal(cleared.runtime.ledger.count(), 0);
  assert.deepEqual(attempts, []);
});

test("an interrupted setup: the next instance's alarm removes the helper by run id, believes it after the quiet period, and settles by a read", async () => {
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const reached = deferred();
  let patches = 0;
  const account = fakeHostinger({
    on: async (step) => {
      // The helper is whole; the process dies while the ZIP goes up.
      if (step === "tus-patch" && ++patches === 2) {
        dead.value = true;
        reached.resolve();
        await forever();
      }
    },
  });
  const web = site({ served: false });
  const world = await jobsWorld({
    now,
    fetch: web.fetch,
    provider: around(hostingerClient(account)),
    sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
  });
  const started = await world.ops.startSetup(ALICE, HOSTINGER_INPUT);
  void world.engine.runAlarm();
  await reached.promise;
  await flush();
  const id = started.jobId;
  assert.equal(world.runtime.ledger.listForJob(id).length, 1);
  assert.ok(account.dirOf(id), "the helper is on the site");
  const sentBefore = account.transfers.filter((t) => t.method).length;

  const b = world.instance("instance-B", { engine: { sleep: fakeSleep(now) } });
  b.engine.interruptOrphans();
  assert.equal(job(world, id).status, "needs_verification");
  await b.engine.runAlarm();
  // The helper is gone at once; the obligation waits out the quiet period.
  assert.equal(account.dirOf(id), undefined, "removed by the run id alone");
  assert.equal(world.runtime.ledger.listForJob(id).length, 1);
  assert.equal(job(world, id).status, "needs_verification");
  // Nothing was re-sent: no new upload, no activation.
  assert.equal(account.transfers.filter((t) => t.method).length, sentBefore);
  assert.equal(account.requestsTo("/activate").length, 0);

  now.advance(SETTLE_QUIET_MS + 1000);
  await b.engine.runAlarm();
  assert.equal(world.runtime.ledger.count(), 0);
  // Novamira is not installed and the site serves nothing: proven absent.
  assert.equal(job(world, id).status, "failed", why(world, id));
  assert.match(job(world, id).message, /not installed/);
  assert.ok(auditKinds(world).includes("job.settled"));
  assert.ok(auditKinds(world).includes("cleanup.cleared"));
});

test("a cleanup that fails once succeeds on the next tick; the job is settled only after that", async () => {
  const now = makeClock();
  // Reads fail three times: the run's size check, the run's own cleanup, and
  // the alarm's first cleanup attempt. The second attempt works.
  let failures = 3;
  const account = fakeHostinger({
    on: (step, info) => {
      if (
        failures > 0 &&
        ["plugins", "files"].includes(step) &&
        info.state.dirs.size > 0
      ) {
        failures -= 1;
        throw networkError();
      }
    },
  });
  const web = site({ served: false });
  const world = await jobsWorld({
    now,
    fetch: web.fetch,
    provider: around(hostingerClient(account)),
  });
  const id = await runSetup(world);
  // The run's own cleanup read failed, so the obligation stays; the alarm's
  // first attempt failed as well.
  assert.equal(job(world, id).status, "needs_verification");
  const [kept] = world.runtime.ledger.listForJob(id);
  assert.ok(kept);
  assert.equal(kept.attempts, 1);
  assert.ok(account.dirOf(id), "the helper is still there");
  // Tick 2 (30 s backoff): the removal works; the quiet period then applies.
  now.advance(61_000);
  await world.engine.runAlarm();
  assert.equal(account.dirOf(id), undefined);
  assert.equal(job(world, id).status, "needs_verification");
  assert.equal(world.runtime.ledger.count(), 1, "removed, not yet believed");
  now.advance(SETTLE_QUIET_MS + 1000);
  await world.engine.runAlarm();
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(job(world, id).status, "failed", why(world, id));
});

test("a cleanup that stays ambiguous never clears and never settles the job", async () => {
  const now = makeClock();
  const slugKept = { value: undefined };
  const account = fakeHostinger({
    on: (step) => {
      if (step === "activate") throw networkError();
      // Every removal fails after the first reads.
      if (step === "uninstall" || step === "deactivate") throw networkError();
    },
  });
  const world = await jobsWorld({
    now,
    fetch: site({ served: false }).fetch,
    provider: around(hostingerClient(account)),
  });
  const id = await runSetup(world);
  for (let tick = 0; tick < 5; tick += 1) {
    now.advance(16 * 60_000);
    await world.engine.runAlarm();
  }
  assert.equal(job(world, id).status, "needs_verification");
  const [kept] = world.runtime.ledger.listForJob(id);
  assert.ok(kept, "the obligation is still there");
  assert.ok(kept.attempts >= 3);
  assert.ok(account.dirOf(id), "and so is the helper");
  assert.equal(slugKept.value, undefined);
  assert.ok(!auditKinds(world).includes("job.settled"));
});

/* -------------------------------------------------------------------------- */
/* Settlement by read                                                          */
/* -------------------------------------------------------------------------- */

async function settleScenario({ account, web, aiAbilities = true }) {
  const now = makeClock();
  const world = await jobsWorld({
    now,
    fetch: web.fetch,
    provider: around(hostingerClient(account)),
  });
  const id = await runSetup(world, { ...HOSTINGER_INPUT, aiAbilities });
  return { world, id, now };
}

test("settled by read: active and ready on the site => succeeded, with a result the setup page can render", async () => {
  // The activation took effect, then the answer was lost.
  const account = fakeHostinger({ activationHalf: true });
  const { world, id } = await settleScenario({ account, web: site() });
  const row = job(world, id);
  assert.equal(row.status, "succeeded");
  assert.equal(row.result.ready, true);
  assert.equal(row.result.siteUrl, SITE);
  assert.equal(row.result.plugin.activated, true);
  assert.match(row.result.handoff.commandLine, /novamira auth login/);
  assert.ok(eventsOf(world, id).some((m) => /Confirmed by a read/.test(m)));
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(account.dirOf(id), undefined, "the helper is gone too");
  const settled = world.audit().find((r) => r.kind === "job.settled");
  assert.equal(settled.detail.via, "read");
});

/**
 * Settlement on its own, against a `needs_verification` setup with no
 * obligations left, through a client that records every method it is asked to
 * run and refuses everything but the read-only look.
 */
async function standaloneSettlement({ account, web, inspect }) {
  const calls = [];
  const real = hostingerClient(account);
  const watched = new Proxy(real, {
    get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      return (...args) => {
        calls.push(String(key));
        if (String(key) !== "inspectNovamira")
          throw new Error(`settlement must not call ${String(key)}`);
        return inspect === undefined
          ? value.apply(target, args)
          : inspect(...args);
      };
    },
  });
  const world = await jobsWorld({
    fetch: web.fetch,
    provider: around(watched),
  });
  const started = await world.ops.startSetup(ALICE, HOSTINGER_INPUT);
  assert.ok(world.runtime.jobs.claim(started.jobId));
  world.runtime.jobs.finish(started.jobId, {
    status: "needs_verification",
    message: "unconfirmed",
  });
  const before = account.calls.length;
  const settled = await settleSetupByRead(
    {
      jobs: world.runtime.jobs,
      ledger: world.runtime.ledger,
      audit: world.runtime.audit,
      hosting: world.hosting,
      fetch: web.fetch,
    },
    started.jobId,
    new AbortController().signal,
  );
  return {
    world,
    id: started.jobId,
    settled,
    calls,
    added: account.calls.slice(before),
  };
}

test("settled by read: nothing is sent to prove it (the client is asked to inspect and nothing else; every request is a GET)", async () => {
  for (const [served, plugin, expected] of [
    [true, "active", "succeeded"],
    [false, "absent", "failed"],
  ]) {
    const account = fakeHostinger(
      plugin === "active"
        ? { existing: { version: "1.12.4", status: "active" } }
        : {},
    );
    const web = site({ served });
    const run = await standaloneSettlement({ account, web });
    assert.equal(run.settled.outcome, expected, plugin);
    assert.deepEqual(run.calls, ["inspectNovamira"]);
    assert.ok(run.added.length > 0, "it did read");
    assert.ok(onlyReads(run.added), "every provider request is a GET");
    assert.ok(
      web.requests.every(
        (request) =>
          request.method === "GET" &&
          request.url === `${SITE}${PROTECTED_RESOURCE_PATH}`,
      ),
      "the only site request is the public readiness document",
    );
    assert.equal(job(run.world, run.id).status, expected);
  }
});

test("settled by read: it never settles a job that is not waiting, nor one with obligations left", async () => {
  const account = fakeHostinger({
    existing: { version: "1.12.4", status: "active" },
  });
  const web = site();
  const run = await standaloneSettlement({ account, web });
  assert.equal(run.settled.outcome, "succeeded");
  const again = await settleSetupByRead(
    {
      jobs: run.world.runtime.jobs,
      ledger: run.world.runtime.ledger,
      audit: run.world.runtime.audit,
      hosting: run.world.hosting,
      fetch: web.fetch,
    },
    run.id,
    new AbortController().signal,
  );
  assert.equal(again.outcome, "not_waiting", "already settled");

  const pending = await jobsWorld({
    fetch: web.fetch,
    provider: around(hostingerClient(fakeHostinger())),
  });
  const started = await pending.ops.startSetup(ALICE, HOSTINGER_INPUT);
  pending.runtime.jobs.claim(started.jobId);
  pending.runtime.ledger.record({
    jobId: started.jobId,
    provider: "hostinger",
    kind: "hostinger-helper",
    profile: "main",
    subject: "123",
  });
  pending.runtime.jobs.finish(started.jobId, {
    status: "needs_verification",
    message: "unconfirmed",
  });
  const blocked = await settleSetupByRead(
    {
      jobs: pending.runtime.jobs,
      ledger: pending.runtime.ledger,
      audit: pending.runtime.audit,
      hosting: pending.hosting,
      fetch: web.fetch,
    },
    started.jobId,
    new AbortController().signal,
  );
  assert.equal(blocked.outcome, "unproven");
  assert.match(blocked.message, /not yet confirmed removed/);
  assert.equal(job(pending, started.jobId).status, "needs_verification");
});

test("settled by read: active with AI Abilities requested but no readiness document is NOT proven; the operator is told precisely", async () => {
  const account = fakeHostinger({ activationHalf: true });
  const { world, id } = await settleScenario({
    account,
    web: site({ served: false }),
  });
  assert.equal(job(world, id).status, "needs_verification");
  assert.ok(
    eventsOf(world, id).some(
      (m) => /readiness document/.test(m) && /confirm the outcome/.test(m),
    ),
  );
  assert.ok(!auditKinds(world).includes("job.settled"));
});

test("settled by read: the provider saying 'active' is not enough without the site's readiness document, whatever AI Abilities were asked for", async () => {
  for (const aiAbilities of [true, false]) {
    const account = fakeHostinger({
      existing: { version: "1.12.4", status: "active" },
    });
    const { world, id } = await settleScenario({
      account,
      web: site({ served: false }),
      aiAbilities,
    });
    // (The run's own readiness check failed, so the job is `failed` outright;
    // settlement only ever concerns a job whose outcome was unknown.)
    assert.equal(job(world, id).status, "failed", String(aiAbilities));
  }
  const account = fakeHostinger({
    existing: { version: "1.12.4", status: "active" },
  });
  const run = await standaloneSettlement({
    account,
    web: site({ served: false }),
  });
  assert.equal(run.settled.outcome, "unproven");
  assert.match(run.settled.message, /does not serve its readiness document/);
  assert.equal(job(run.world, run.id).status, "needs_verification");
});

test("settled by read: a provider that says 'inactive' is never called active, even when the site serves the document", async () => {
  const account = fakeHostinger({
    existing: { version: "1.12.4", status: "inactive" },
  });
  const run = await standaloneSettlement({
    account,
    web: site({ served: true }),
  });
  assert.equal(run.settled.outcome, "unproven");
  assert.equal(job(run.world, run.id).status, "needs_verification");
});

test("settled by read: installed but inactive stays with the operator and says so", async () => {
  const account = fakeHostinger({ activationHalf: true });
  const client = hostingerClient(account);
  const world = await jobsWorld({
    fetch: site({ served: false }).fetch,
    provider: around(client, {
      inspectNovamira: async () => ({
        plugin: "inactive",
        version: "1.12.4",
        siteUrl: `${SITE}/`,
      }),
    }),
  });
  const id = await runSetup(world);
  assert.equal(job(world, id).status, "needs_verification");
  assert.ok(eventsOf(world, id).some((m) => /not active/.test(m)));
  assert.ok(!auditKinds(world).includes("job.settled"));
});

test("settled by read: a provider that says 'absent' while the site serves Novamira is a contradiction, never a verdict", async () => {
  const account = fakeHostinger({ activationHalf: true });
  const client = hostingerClient(account);
  const { world, id } = await (async () => {
    const world = await jobsWorld({
      fetch: site().fetch,
      provider: around(client, {
        inspectNovamira: async () => ({
          plugin: "absent",
          siteUrl: `${SITE}/`,
        }),
      }),
    });
    return { world, id: await runSetup(world) };
  })();
  assert.equal(job(world, id).status, "needs_verification");
  assert.ok(eventsOf(world, id).some((m) => /disagree/.test(m)));
});

test("settled by read: a provider with no read at all is operator-settled, and the job says so", async () => {
  const account = fakeHostinger({ activationHalf: true });
  const client = hostingerClient(account);
  const world = await jobsWorld({
    fetch: site({ served: false }).fetch,
    provider: around(client, { inspectNovamira: undefined }),
  });
  const id = await runSetup(world);
  assert.equal(job(world, id).status, "needs_verification");
  assert.ok(
    eventsOf(world, id).some(
      (m) => /offers no read/.test(m) && /confirm the outcome/.test(m),
    ),
  );
});

test("settled by read: a read that fails changes nothing and is not an outcome", async () => {
  const account = fakeHostinger({ activationHalf: true });
  const client = hostingerClient(account);
  const world = await jobsWorld({
    fetch: site({ served: false }).fetch,
    provider: around(client, {
      inspectNovamira: async () => {
        throw networkError();
      },
    }),
  });
  const id = await runSetup(world);
  assert.equal(job(world, id).status, "needs_verification");
  assert.ok(eventsOf(world, id).some((m) => /could not be read/.test(m)));
});

test("the operator can still settle a job the alarm could not (the existing resolve path is untouched)", async () => {
  const account = fakeHostinger({ activationHalf: true });
  const { world, id } = await settleScenario({
    account,
    web: site({ served: false }),
  });
  assert.equal(job(world, id).status, "needs_verification");
  const view = await world.ops.resolveNeedsVerification(ALICE, id, {
    outcome: "succeeded",
    note: "checked Plugins by hand",
  });
  assert.equal(view.status, "succeeded");
});

/* -------------------------------------------------------------------------- */
/* cPanel installer, end to end                                                */
/* -------------------------------------------------------------------------- */

const CPANEL_INPUT = {
  profile: "cpanel",
  envId: "domain:wp.example.test",
  aiAbilities: true,
  temporaryInstaller: true,
};

function cpanelProvider(account, sleep = noSleep) {
  const { client } = cpanelFixture(account.routes, {
    transferFetch: account.site,
    sleep,
  });
  return around(client);
}

test("cPanel installer: a known installer failure is cleaned, verified, and settled by a read as not installed", async () => {
  const account = memoryAccount({ installer: "fail:zip" });
  const world = await jobsWorld({
    fetch: site({ served: false, host: "wp.example.test" }).fetch,
    provider: cpanelProvider(account),
  });
  const id = await runSetup(world, CPANEL_INPUT);
  assert.equal(job(world, id).status, "failed", why(world, id));
  assert.match(job(world, id).message, /not installed/);
  assert.equal(world.runtime.ledger.count(), 0);
  assert.deepEqual(account.leftovers(), []);
});

test("cPanel installer: success clears its obligation on the adapter's own read-back", async () => {
  const account = memoryAccount();
  const world = await jobsWorld({
    fetch: site({ host: "wp.example.test" }).fetch,
    provider: cpanelProvider(account),
  });
  const id = await runSetup(world, CPANEL_INPUT);
  assert.equal(job(world, id).status, "succeeded", why(world, id));
  assert.equal(world.runtime.ledger.count(), 0);
  assert.deepEqual(account.leftovers(), []);
});

test("cPanel installer: a crash with the installer placed is cleaned up by run id, never re-sent", async () => {
  const now = makeClock();
  const dead = { value: false };
  const base = fakeSleep(now);
  const reached = deferred();
  // The installer is placed and triggered; the process dies while the adapter
  // waits for its report (its sleep never returns).
  const account = memoryAccount({ installer: "silent" });
  const world = await jobsWorld({
    now,
    fetch: site({ served: false, host: "wp.example.test" }).fetch,
    provider: cpanelProvider(account, async () => {
      dead.value = true;
      reached.resolve();
      await forever();
    }),
    sleep: async (ms, signal) => (dead.value ? forever() : base(ms, signal)),
  });
  const started = await world.ops.startSetup(ALICE, CPANEL_INPUT);
  void world.engine.runAlarm();
  await reached.promise;
  await flush();
  const id = started.jobId;
  assert.ok(
    account.files.has(`public_html/wp-content/mu-plugins/${slugFor(id)}.php`),
  );
  assert.ok(
    account.leftovers(id).length >= 2,
    "the installer and its directory",
  );
  const before = account.files.size; // files only ever shrink from here

  const b = world.instance("instance-B", { engine: { sleep: fakeSleep(now) } });
  b.engine.interruptOrphans();
  now.advance(5 * 60_000);
  await b.engine.runAlarm();
  assert.deepEqual(account.leftovers(id), [], "removed by the run id alone");
  assert.ok(account.files.size < before, "files were removed, none added");
  assert.equal(
    account.triggers.length,
    1,
    "the site was never asked to run it again",
  );
  now.advance(SETTLE_QUIET_MS + 1000);
  await b.engine.runAlarm();
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(job(world, id).status, "failed", why(world, id));
});

/* -------------------------------------------------------------------------- */
/* WHM: the session is the operator's                                          */
/* -------------------------------------------------------------------------- */

function whmProvider(server) {
  const { client } = whmFixture(server.routes, {
    transferFetch: server.account.site,
    sleep: noSleep,
  });
  return around(client);
}

test("WHM: a session that cannot be confirmed closed keeps its obligation as an operator task; the audited resolve ends it", async () => {
  const now = makeClock();
  const server = whmServer(
    {},
    {
      logout: () => {
        throw new Error("socket hang up");
      },
    },
  );
  const world = await jobsWorld({
    now,
    fetch: site({ host: "wp.example.test" }).fetch,
    provider: whmProvider(server),
  });
  const id = await runSetup(world, {
    ...CPANEL_INPUT,
    envId: "wptest:wp.example.test",
  });
  assert.equal(job(world, id).status, "succeeded", "Novamira is active");
  const [obligation] = world.runtime.ledger.listForJob(id);
  assert.equal(obligation.kind, "whm-session");
  // The alarm already tried once: HQ cannot do it, says so once, and looks again in a day.
  assert.equal(obligation.attempts, 1);
  assert.equal(
    auditKinds(world).filter((kind) => kind === "cleanup.manual_required")
      .length,
    1,
  );
  const detail = await world.ops.getJobDetail(ALICE, id, {
    includeEvents: true,
  });
  assert.equal(detail.cleanup.length, 1);
  assert.equal(detail.cleanup[0].id, obligation.id);
  assert.equal(detail.cleanup[0].manual, true);
  assert.equal(JSON.stringify(detail).includes("COOKIEVALUE"), false);

  const resolved = await world.ops.resolveCleanupObligation(
    ALICE,
    obligation.id,
    { note: "Checked WHM > List sessions: none open." },
  );
  assert.equal(resolved.remaining, 0);
  assert.equal(world.runtime.ledger.count(), 0);
  const after = await world.ops.getJobDetail(ALICE, id, {
    includeEvents: true,
  });
  assert.equal(after.cleanup.length, 0);
  assert.ok(
    after.events.some((event) =>
      /marked resolved by alice@s-fx\.com/.test(event.message),
    ),
  );
  const row = world.audit().find((r) => r.kind === "cleanup.resolve");
  assert.equal(row.detail.outcome, "resolved");
  assert.match(row.detail.note, /none open/);
});

test("WHM: a verified logout leaves no operator task at all", async () => {
  const server = whmServer();
  const world = await jobsWorld({
    fetch: site({ host: "wp.example.test" }).fetch,
    provider: whmProvider(server),
  });
  const id = await runSetup(world, {
    ...CPANEL_INPUT,
    envId: "wptest:wp.example.test",
  });
  assert.equal(job(world, id).status, "succeeded", why(world, id));
  assert.equal(world.runtime.ledger.count(), 0);
});

test("WHM without the installer approval records no session obligation (no session can open)", async () => {
  const server = whmServer();
  const world = await jobsWorld({
    fetch: site({ host: "wp.example.test" }).fetch,
    provider: whmProvider(server),
  });
  const id = await runSetup(world, {
    profile: "cpanel",
    envId: "wptest:wp.example.test",
    aiAbilities: true,
  });
  // Without WP Toolkit and without approval the setup is refused, nothing sent.
  assert.equal(job(world, id).status, "failed", why(world, id));
  assert.equal(job(world, id).result.code, "confirmation_required");
  assert.equal(world.runtime.ledger.count(), 0);
  assert.equal(server.session.logins, 0);
});
