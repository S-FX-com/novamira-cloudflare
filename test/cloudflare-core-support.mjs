// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// Shared fixtures for the cloudflare-core-*.test.mjs files. Not a test itself
// (the `node --test test/*.test.mjs` glob does not pick it up).

import { randomBytes } from "node:crypto";

import { loadKeyRing } from "../dist/cloudflare/do/crypto/key-ring.js";
import { core } from "../dist/cloudflare/do/migrations/001-core.js";
import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { runMigrations } from "../dist/cloudflare/do/sql.js";
import { createCoreStores } from "../dist/cloudflare/do/stores/core-stores.js";

/**
 * The stores bind BLOBs as ArrayBuffer (the type Durable Object SQL documents).
 * `node:sqlite` silently binds an ArrayBuffer as NULL, so the test adapter must
 * convert. The schema's NOT NULL / length CHECKs on every BLOB column make a
 * missed conversion fail loudly (see the "bare adapter" test).
 */
export function convertingSql(raw, hook) {
  const convert = (value) =>
    value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  return {
    raw,
    exec(query, ...bindings) {
      hook?.(query, bindings);
      return raw.exec(query, ...bindings.map(convert));
    },
    transactionSync: (fn) => raw.transactionSync(fn),
    close: () => raw.close(),
  };
}

/** A migrated in-memory database. `hook(query, bindings)` may throw to inject faults. */
export function migratedSql(hook) {
  const sql = convertingSql(createNodeSqliteStore(), hook);
  runMigrations(sql, [core]);
  return sql;
}

/** MASTER_KEY_V<n> env record with random 32-byte keys. */
export function keyEnv(versions = [1]) {
  const env = {};
  for (const version of versions)
    env[`MASTER_KEY_V${String(version)}`] = randomBytes(32).toString("base64");
  return env;
}

export async function keyRing(versions = [1]) {
  return loadKeyRing(keyEnv(versions));
}

/** Controllable millisecond clock. */
export function clock(start = Date.parse("2026-11-27T12:00:00.000Z")) {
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

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Fake timers: nothing fires until `advance`. */
export function fakeTimers() {
  let current = 0;
  let sequence = 0;
  const pending = new Map();
  return {
    timers: {
      setTimeout(callback, ms) {
        sequence += 1;
        pending.set(sequence, { at: current + ms, callback });
        return sequence;
      },
      clearTimeout(handle) {
        pending.delete(handle);
      },
    },
    now: () => current,
    advance(ms) {
      current += ms;
      const due = [...pending]
        .filter(([, timer]) => timer.at <= current)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) {
        pending.delete(id);
        timer.callback();
      }
    },
    get pending() {
      return pending.size;
    },
  };
}

/** Let queued promise callbacks run. */
export async function flush(times = 10) {
  for (let index = 0; index < times; index += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

export const WORKSPACE = "ws-test";

/** Migrated database + all four core stores. */
export async function coreFixture(options = {}) {
  const sql = migratedSql(options.hook);
  const ring = options.keyRing ?? (await keyRing(options.versions ?? [1]));
  const now = options.now ?? clock();
  const stores = createCoreStores({
    sql,
    keyRing: ring,
    workspaceId: options.workspaceId ?? WORKSPACE,
    now,
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    ...(options.lockOptions === undefined
      ? {}
      : { lockOptions: options.lockOptions }),
    ...(options.locks === undefined ? {} : { locks: options.locks }),
    ...(options.newHistoryId === undefined
      ? {}
      : { newHistoryId: options.newHistoryId }),
  });
  return { sql, ring, now, ...stores };
}

/** Raw bytes of a BLOB column, whichever type the adapter returned. */
export function bytesOf(value) {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}
