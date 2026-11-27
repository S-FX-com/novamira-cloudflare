// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared fixtures for the web-*.test.mjs contract tests. Not a test file
 * (`node --test test/*.test.mjs` does not pick it up).
 *
 * The dashboard app is built over the real Durable Object stores on an in-memory
 * `node:sqlite` database (config, history, the inventory, the per-user
 * acknowledgements): the same code that runs in production, with a controllable
 * clock. The services that other parts of the system own — providers, setup
 * jobs, push execution, restore — are injected, and here they are fakes with just
 * enough behaviour to render a page; a test that cares about one passes its own.
 *
 * `fixture().app` wraps the real `createDashboardApp` result so that a test can
 * keep writing `app.dispatch(request(path))`: the wrapper supplies the signed-in
 * actor, the CSRF token and the abort signal, which `dispatch` takes as a second
 * argument.
 */

import { randomBytes } from "node:crypto";

import { actorKey } from "../dist/cloudflare/actor.js";
import { loadKeyRing } from "../dist/cloudflare/do/crypto/key-ring.js";
import { MIGRATIONS } from "../dist/cloudflare/do/migrations/index.js";
import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { runMigrations } from "../dist/cloudflare/do/sql.js";
import { createCoreStores } from "../dist/cloudflare/do/stores/core-stores.js";
import { createRuntimeStores } from "../dist/cloudflare/do/stores/runtime-stores.js";
import { storedCredential } from "../dist/config/schema.js";
import { createDashboardApp } from "../dist/web/app.js";

export const TOKEN = "a".repeat(64);
export const TOKEN_HEADER = "x-novamira-dashboard-token";
export const SOURCE_URL = "https://source.example/novamira-hq";
export const NOW = 1_700_000_000_000;

export const TENANT = "11111111-1111-4111-8111-111111111111";
export const ADA_OID = "aaaaaaaa-1111-4222-8333-444444444444";
export const GRACE_OID = "bbbbbbbb-1111-4222-8333-444444444444";

/** A verified dashboard actor. */
export function actor(overrides = {}) {
  return {
    oid: ADA_OID,
    tid: TENANT,
    upn: "ada@s-fx.com",
    name: "Ada Lovelace",
    channel: "dashboard",
    ...overrides,
  };
}

/**
 * A `DashboardRequest` as an object literal: what a route test hands to
 * `dispatch`. Relative paths resolve against a throwaway origin; the query is
 * parsed from the path.
 */
export function request(path, options = {}) {
  const target = new URL(path, "https://hq.example");
  return {
    method: options.method ?? "GET",
    path: decodeURIComponent(target.pathname),
    query: target.searchParams,
    headers: { ...options.headers },
    // Required rather than optional, so a looping handler cannot forget it; a
    // synthesized request passes a signal that simply never aborts.
    signal: options.signal ?? new AbortController().signal,
    body: async () => options.body ?? "",
  };
}

/** A Web `Request` for `app.handle`. */
export function webRequest(path, options = {}) {
  return new Request(new URL(path, "https://hq.example"), {
    method: options.method ?? "GET",
    headers: options.headers,
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(options.duplex === undefined ? {} : { duplex: options.duplex }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

export const GLOBAL_SIGNAL = new AbortController().signal;

/** The default fakes for the services this app does not build. */
export function fakeServices(overrides = {}) {
  return {
    providers: {
      upsert: async () => ({ name: "x" }),
      remove: async () => ({ name: "x" }),
      validate: async () => ({}),
      capabilities: async () => [],
      recordChecked: () => undefined,
      clearChecked: () => undefined,
      lastChecked: () => null,
      ...overrides.providers,
    },
    // The job services take the signed-in actor first; these fakes know of no
    // job at all.
    setupJobs: {
      getFor: async () => undefined,
      latestFor: async () => undefined,
      ...overrides.setupJobs,
    },
    pushExecution: {
      getJob: async () => undefined,
      listJobs: async () => [],
      ...overrides.pushExecution,
    },
    restore: {
      getJob: async () => undefined,
      listJobs: async () => [],
      ...overrides.restore,
    },
  };
}

/**
 * A real `InventoryCache` on its own in-memory database, for tests that build a
 * sites service directly.
 */
export function inventoryStore(now = () => NOW, options = {}) {
  const sql = createNodeSqliteStore();
  runMigrations(sql, MIGRATIONS);
  return createRuntimeStores(sql, { now, ...options }).inventory;
}

/** A controllable millisecond clock. */
export function clock(start = NOW) {
  let current = start;
  const now = () => current;
  now.advance = (ms) => {
    current += ms;
  };
  now.set = (value) => {
    current = value;
  };
  return now;
}

/**
 * The default configuration: one Kinsta hosting account, `dev`, with a stored
 * credential reference (the only kind the hosted build accepts).
 */
export const DEFAULT_PROFILES = {
  dev: {
    provider: "kinsta",
    credential: storedCredential("d".repeat(64)),
    companyId: "company-1",
  },
};

/** An option that may be a value, or a function of what the fixture has built. */
function resolveOption(option, context) {
  return typeof option === "function" ? option(context) : option;
}

/**
 * Build the app over real stores.
 *
 * options: `profiles` (name → profile, default one account; `{}` for none),
 * `pushes` (saved pushes to seed: an array, or an object of name → push),
 * `hosting`, `services` (overrides for the four injected fakes), `now`,
 * `sourceUrl`, `publicOrigin`, `extraRoutes`, `setupPollMs`, `sseMaxDurationMs`,
 * `onDiagnostic`, `sites` (a prebuilt sites service), `removalPlans` (replaces
 * the app's own in-isolate one), `token`, `actor`, `acknowledged` (record the
 * default actor's first-run acknowledgement, so pages render instead of the
 * warning).
 *
 * `hosting`, `sites`, `services` and `removalPlans` may each be a function of
 * `{ sql, now, core, runtime, hosting, sites }`: what the fixture has built so
 * far, in that order. That is how a test wires a hosting factory or a providers
 * service to the same config repository and credential store the app uses.
 */
export async function fixture(options = {}) {
  const sql = createNodeSqliteStore();
  runMigrations(sql, MIGRATIONS);
  const now = options.now ?? clock();
  const keyRing = await loadKeyRing({
    MASTER_KEY_V1: randomBytes(32).toString("base64"),
  });
  const core = createCoreStores({
    sql,
    keyRing,
    workspaceId: "ws-web-test",
    now,
  });
  const runtime = createRuntimeStores(sql, { now });

  for (const [name, profile] of Object.entries(
    options.profiles ?? DEFAULT_PROFILES,
  ))
    await core.config.upsertHostingProfile(name, profile);
  const seeded = options.pushes ?? [];
  for (const push of Array.isArray(seeded) ? seeded : Object.values(seeded))
    await core.config.upsertSavedPush(push);

  const built = { sql, now, core, runtime };
  built.hosting = resolveOption(options.hosting, built) ?? {};
  built.sites = resolveOption(options.sites, built);
  const services = fakeServices(resolveOption(options.services, built));
  const removalPlans = resolveOption(options.removalPlans, built);
  const diagnostics = [];
  const dependencies = {
    config: core.config,
    history: core.history,
    hosting: built.hosting,
    inventory: runtime.inventory,
    acknowledgements: runtime.acknowledgements,
    version: "0.1.0-test",
    sourceUrl: options.sourceUrl ?? SOURCE_URL,
    ...(options.publicOrigin === undefined
      ? {}
      : { publicOrigin: options.publicOrigin }),
    now,
    ...services,
    ...(removalPlans === undefined ? {} : { removalPlans }),
    ...(built.sites === undefined ? {} : { sites: built.sites }),
    ...(options.setupPollMs === undefined
      ? {}
      : { setupPollMs: options.setupPollMs }),
    ...(options.sseMaxDurationMs === undefined
      ? {}
      : { sseMaxDurationMs: options.sseMaxDurationMs }),
    ...(options.waitUntil === undefined
      ? {}
      : { waitUntil: options.waitUntil }),
    onDiagnostic:
      options.onDiagnostic ??
      ((label, payload) => {
        diagnostics.push({ label, payload });
      }),
    ...(options.extraRoutes === undefined
      ? {}
      : { extraRoutes: options.extraRoutes }),
  };
  const real = createDashboardApp(dependencies);
  const token = options.token ?? TOKEN;
  const defaultActor = options.actor ?? actor();
  if (options.acknowledged === true)
    runtime.acknowledgements.record(actorKey(defaultActor));
  const context = (overrides = {}) => ({
    actor: defaultActor,
    csrfToken: token,
    signal: GLOBAL_SIGNAL,
    ...overrides,
  });

  const app = {
    real,
    token,
    actor: defaultActor,
    sites: real.sites,
    dispatch: (incoming, overrides) =>
      real.dispatch(incoming, context(overrides)),
    handle: (incoming, overrides) => real.handle(incoming, context(overrides)),
  };
  return {
    app,
    sql,
    now,
    core,
    runtime,
    services,
    diagnostics,
    dependencies,
    cleanup: async () => {
      sql.close();
    },
  };
}

/**
 * Every row of every table of the database as one string, BLOBs read as raw
 * bytes. A test that must prove a secret is stored nowhere in the clear scans
 * this; it replaces "config.json does not hold the secret".
 */
export function databaseText(sql) {
  const tables = sql
    .exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .toArray();
  const parts = [];
  for (const { name } of tables) {
    for (const row of sql.exec(`SELECT * FROM "${name}"`).toArray()) {
      parts.push(
        name,
        ...Object.values(row).map((value) =>
          value instanceof Uint8Array || value instanceof ArrayBuffer
            ? Buffer.from(value).toString("latin1")
            : String(value),
        ),
      );
    }
  }
  return parts.join("\n");
}

/** Un-escape an HTML attribute value. */
export function unescapeHtml(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
