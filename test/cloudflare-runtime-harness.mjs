// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared fixtures for the runtime-store contract tests. Not a test file
 * (`node --test test/*.test.mjs` does not pick it up).
 *
 * Migration 1 is a stub on purpose: the runtime schema (migration 2) must not
 * depend on the core schema, and these tests prove it.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runtime } from "../dist/cloudflare/do/migrations/002-runtime.js";
import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { runMigrations } from "../dist/cloudflare/do/sql.js";
import { createRuntimeStores } from "../dist/cloudflare/do/stores/runtime-stores.js";

export const START = 1_700_000_000_000;

/** A controllable clock. `clock()` reads it; `clock.advance(ms)` moves it. */
export function makeClock(start = START) {
  let time = start;
  const now = () => time;
  now.advance = (ms) => {
    time += ms;
    return time;
  };
  now.set = (value) => {
    time = value;
  };
  return now;
}

const STUB_CORE = { id: 1, name: "core", up: () => undefined };

export function migratedDb(path) {
  const sql = createNodeSqliteStore(path);
  runMigrations(sql, [STUB_CORE, runtime]);
  return sql;
}

/** All runtime stores over a fresh in-memory database and a manual clock. */
export function world(options = {}) {
  const now = options.now ?? makeClock();
  const sql = options.sql ?? migratedDb();
  const stores = createRuntimeStores(sql, {
    now,
    ...(options.stores ?? {}),
  });
  return { sql, now, ...stores };
}

/** Two stores over the same file database: two connections, as two instances would be. */
export function twoConnections(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hq-runtime-"));
  const path = join(dir, "db.sqlite");
  const now = options.now ?? makeClock();
  const first = migratedDb(path);
  const second = createNodeSqliteStore(path);
  return {
    now,
    first: {
      sql: first,
      ...createRuntimeStores(first, { now, ...(options.first ?? {}) }),
    },
    second: {
      sql: second,
      ...createRuntimeStores(second, { now, ...(options.second ?? {}) }),
    },
    cleanup() {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const TID = "11111111-1111-4111-8111-111111111111";

export function actor(name = "alice", overrides = {}) {
  return {
    tid: TID,
    oid: `00000000-0000-4000-8000-${name.padEnd(12, "0").slice(0, 12)}`,
    upn: `${name}@s-fx.com`,
    name,
    channel: "dashboard",
    ...overrides,
  };
}

export function mcpActor(
  name = "alice",
  clientId = "client-1",
  grantId = "grant-1",
) {
  return actor(name, { channel: "mcp", clientId, grantId });
}

export function identityOf(who) {
  return { tid: who.tid, oid: who.oid, upn: who.upn, name: who.name };
}

export function keyOf(who) {
  return `${who.tid}:${who.oid}`.toLowerCase();
}

/** Issue a push confirmation that starts a push job on (profile, target). */
export function pushConfirmation(
  world,
  who,
  target = "env-live",
  profile = "kinsta-main",
  extra = {},
) {
  return world.confirmations.issue({
    kind: "push",
    actor: who,
    payload: { source: "env-stage", target, scope: "database" },
    job: {
      kind: "push",
      profile,
      targetEnvId: target,
      meta: { name: "stage-live" },
    },
    ...extra,
  });
}

export function rows(sql, query, ...bindings) {
  return sql.exec(query, ...bindings).toArray();
}
