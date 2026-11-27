// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fixtures for the cloudflare-jobs-*.test.mjs files. Not a test itself (the
 * `node --test test/*.test.mjs` glob does not pick it up).
 *
 * One SQLite database (node:sqlite), the real migrations, the real runtime and
 * core stores, a fake clock, a fake sleep that advances that clock, and a
 * provider double that COUNTS every mutating request. A "crash" is modelled the
 * only honest way: a promise that never settles, after which the instance is
 * abandoned and a second instance (a different owner token over the same
 * database) is started, exactly as a Durable Object restart would.
 */

import { randomBytes } from "node:crypto";

import { loadKeyRing } from "../dist/cloudflare/do/crypto/key-ring.js";
import { MIGRATIONS } from "../dist/cloudflare/do/migrations/index.js";
import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { runMigrations } from "../dist/cloudflare/do/sql.js";
import { createCoreStores } from "../dist/cloudflare/do/stores/core-stores.js";
import { createRuntimeStores } from "../dist/cloudflare/do/stores/runtime-stores.js";
import { currentJobActor } from "../dist/cloudflare/jobs/actor-context.js";
import { createJobEngine } from "../dist/cloudflare/jobs/engine.js";
import { storedCredential } from "../dist/config/schema.js";

export const START = Date.parse("2026-11-27T12:00:00.000Z");
export const WORKSPACE = "ws-jobs";
export const TENANT = "11111111-1111-4111-8111-111111111111";

export function makeClock(start = START) {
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

export async function flush(times = 8) {
  for (let index = 0; index < times; index += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A promise that never settles: the process died here. */
export const forever = () => new Promise(() => undefined);

/**
 * The fake sleep: advances the fake clock, and lets the event loop breathe for
 * a number of turns that grows with the duration, so work racing a long sleep
 * (the final cleanup against the grace period) gets the real-time head start it
 * would have in production.
 */
export function fakeSleep(now) {
  const sleeps = [];
  const sleep = async (ms, signal) => {
    sleeps.push(ms);
    if (signal?.aborted) return;
    now.advance(ms);
    await flush(Math.min(40, Math.max(2, Math.ceil(ms / 250))));
    // A grace period is real time for whatever races it (async crypto, SQL):
    // give it a few real milliseconds rather than a fixed number of turns.
    if (ms >= 2000) await new Promise((resolve) => setTimeout(resolve, 15));
  };
  sleep.sleeps = sleeps;
  return sleep;
}

export function human(name, overrides = {}) {
  return {
    oid: `00000000-0000-4000-8000-${name.padEnd(12, "0").slice(0, 12)}`,
    tid: TENANT,
    upn: `${name}@s-fx.com`,
    name,
    channel: "dashboard",
    ...overrides,
  };
}

export function mcpActor(name, grantId, clientId) {
  return human(name, {
    channel: "mcp",
    clientId,
    grantId,
    scopes: ["hq:read", "hq:push", "hq:restore", "hq:setup"],
  });
}

/* -------------------------------------------------------------------------- */
/* The provider double                                                         */
/* -------------------------------------------------------------------------- */

const SOURCE = {
  id: "env-staging",
  name: "staging",
  displayName: "Staging",
  isBlocked: false,
  isPremium: false,
  primaryDomain: "staging.example.com",
};
const TARGET = {
  id: "env-live",
  name: "live",
  displayName: "Live",
  isBlocked: false,
  isPremium: false,
  primaryDomain: "www.example.com",
};

/**
 * A recording provider. `mutations` lists every `action` request (reads that go
 * through `action`, like WP-CLI reads, are counted too: use `mutatingCalls()`
 * for the writes). Hooks may be async and may call `forever()` to model a crash.
 */
export function makeProvider(options = {}) {
  const kind = options.provider ?? "kinsta";
  const requests = [];
  const statuses = [];
  const provider = {
    kind,
    requests,
    reads: [],
    statusReads: [],
    /** Awaited at the start of `action`, after the request is counted. */
    onAction: options.onAction,
    /** Awaited after the provider "applied" the request, before it answers. */
    afterApplied: options.afterApplied,
    onStatus: options.onStatus,
    /** Replace the capability document (a list of `{ name, supported }`). */
    capabilities: options.capabilities,
    queueStatus: (status) => statuses.push(status),
    mutatingCalls: () =>
      requests.filter((request) => {
        if (request.kind !== "run-wp-cli") return true;
        const command = request.body?.wp_command ?? "";
        return !/^wp (cli info|plugin (list|is-installed|is-active|status)|option (get|list)|config get)\b/.test(
          command,
        );
      }),
    client() {
      const self = this;
      return {
        provider: kind,
        wpCliResultsObservable: () => true,
        validate: async () => ({ provider: kind, status: "ok" }),
        listSites: async () => [],
        getSite: async () => ({}),
        listEnvironments: async () => [SOURCE, TARGET],
        read: async (request) => {
          self.reads.push(request);
          if (request.kind === "capabilities")
            return (
              self.capabilities ?? [
                { name: "envs.push", supported: true },
                { name: "backups.list", supported: true },
                { name: "backups.create", supported: true },
                { name: "backups.restore", supported: true },
              ]
            );
          if (request.kind === "backups") return { backups: [{ id: 42 }] };
          return [];
        },
        action: async (request) => {
          requests.push(request);
          await self.onAction?.(request);
          const custom = options.answer?.(request);
          await self.afterApplied?.(request);
          if (custom !== undefined) return custom;
          return {
            provider: kind,
            action: request.kind,
            status: 200,
            operationId: `op-${String(requests.length)}`,
            raw: {},
          };
        },
        operationStatus: async (operationId) => {
          self.statusReads.push(operationId);
          await self.onStatus?.(operationId);
          const next = statuses.shift();
          if (next !== undefined)
            return typeof next === "function" ? next(operationId) : next;
          return {
            provider: kind,
            operationId,
            status: 200,
            done: true,
            failed: false,
            raw: { state: "completed" },
          };
        },
      };
    },
  };
  return provider;
}

export function runningStatus(operationId, provider = "kinsta") {
  return {
    provider,
    operationId,
    status: 200,
    done: false,
    failed: false,
    raw: { state: "running" },
  };
}

export function failedStatus(operationId, provider = "kinsta") {
  return {
    provider,
    operationId,
    status: 200,
    done: true,
    failed: true,
    message: "provider says no",
    raw: { state: "failed" },
  };
}

/* -------------------------------------------------------------------------- */
/* The world                                                                   */
/* -------------------------------------------------------------------------- */

export function migratedDatabase(path) {
  const sql = createNodeSqliteStore(path);
  runMigrations(sql, MIGRATIONS);
  return sql;
}

export async function keyRing() {
  return loadKeyRing({ MASTER_KEY_V1: randomBytes(32).toString("base64") });
}

export const ROUTE = {
  name: "staging-to-live",
  hostingProfile: "main",
  siteId: "site-1",
  siteLabel: "Example",
  sourceEnvId: "env-staging",
  sourceEnvName: "Staging",
  sourceEnvDomain: "staging.example.com",
  targetEnvId: "env-live",
  targetEnvName: "Live",
  targetEnvDomain: "www.example.com",
  pushDb: true,
  pushFiles: false,
  searchReplace: false,
};

function seedConfig(config) {
  return (async () => {
    await config.upsertHostingProfile("main", {
      provider: "kinsta",
      credential: storedCredential("a".repeat(64)),
      companyId: "company-1",
    });
    await config.upsertHostingProfile("cpanel", {
      provider: "cpanel",
      credential: storedCredential("b".repeat(64)),
      apiBaseUrl: "https://cpanel.example.com:2083",
    });
    await config.upsertSavedPush(ROUTE);
  })();
}

/**
 * Everything wired. `instance(token)` builds another engine (a "restart") over
 * the same database with the same provider double.
 */
export async function jobsWorld(options = {}) {
  const now = options.now ?? makeClock();
  const sql = options.sql ?? migratedDatabase();
  const ring = options.keyRing ?? (await keyRing());
  const core = createCoreStores({
    sql,
    keyRing: ring,
    workspaceId: WORKSPACE,
    now,
    actor: () => {
      const actor = currentJobActor();
      return actor === undefined
        ? undefined
        : {
            oid: actor.oid,
            ...(actor.upn === undefined ? {} : { upn: actor.upn }),
          };
    },
  });
  if (options.seed !== false) await seedConfig(core.config);
  const provider = options.provider ?? makeProvider();
  const wakes = [];
  const sleep = options.sleep ?? fakeSleep(now);
  const errors = [];

  function instance(token = "instance-A", extra = {}) {
    const runtime = createRuntimeStores(sql, {
      now,
      jobs: { ownerToken: token, ...(options.jobStore ?? {}) },
    });
    const hosting = {
      registry: {},
      clientFromProfile: async (name) => {
        await core.config.requireHostingProfile(name);
        return (extra.provider ?? provider).client();
      },
      clientFromEntry: async () => (extra.provider ?? provider).client(),
      contextFromEntry: async () => {
        throw new Error("not used");
      },
    };
    const engine = createJobEngine({
      config: core.config,
      hosting,
      fetch:
        options.fetch ??
        (async () => {
          throw new Error("unexpected outbound fetch");
        }),
      keyRing: ring,
      workspaceId: WORKSPACE,
      stores: {
        confirmations: runtime.confirmations,
        jobs: runtime.jobs,
        principals: runtime.principals,
        grants: runtime.grants,
        audit: runtime.audit,
        history: core.history,
        ledger: runtime.ledger,
        maintenance: runtime.maintenance,
      },
      wake: () => {
        wakes.push(now());
      },
      now,
      random: (length) => randomBytes(length),
      sleep,
      onError: (where, error) => errors.push({ where, error }),
      // Tests run short alarms; the production margin has its own test.
      claimMarginMs: 0,
      ...(options.engine ?? {}),
      ...extra.engine,
    });
    return { engine, runtime, hosting };
  }

  const first = instance("instance-A");
  return {
    now,
    sql,
    ring,
    core,
    provider,
    wakes,
    sleep,
    errors,
    instance,
    engine: first.engine,
    runtime: first.runtime,
    hosting: first.hosting,
    ops: first.engine.operations,
    audit: () => first.runtime.audit.list({ limit: 200 }),
  };
}

/** Make an MCP actor live: principal known, grant indexed. */
export function admitMcp(world, name, { grantId, clientId, scopes } = {}) {
  const actor = mcpActor(
    name,
    grantId ?? `grant-${name}`,
    clientId ?? `client-${name}`,
  );
  const added = world.runtime.grants.add({
    identity: { tid: actor.tid, oid: actor.oid, upn: actor.upn },
    grantId: actor.grantId,
    clientId: actor.clientId,
    scopes: scopes ?? actor.scopes,
    createdAt: world.now(),
  });
  if (!added.ok) throw new Error(`grant refused: ${added.reason}`);
  return actor;
}
