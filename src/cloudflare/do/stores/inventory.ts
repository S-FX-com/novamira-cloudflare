// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Warm inventory cache.
 *
 * The sites service kept a 5-minute listing cache per `(includeEnvs, profile)`,
 * an unbounded "last good" snapshot used as the stale fallback when a provider
 * errors, and a generation counter that `invalidate()` bumped so a fill that
 * started before a provider edit could not poison the cache. All three become
 * rows, so a Durable Object eviction no longer flips every push page to "cold
 * inventory" (the rule is that push pages never trigger provider calls).
 *
 * - `kind = 'cache'`: expires at `expires_at`, valid only while its `epoch`
 *   equals the current epoch.
 * - `kind = 'snapshot'`: the last successful listing, no TTL; survives
 *   `invalidate()` and is the stale fallback. Dropped with {@link forget} when a
 *   profile is removed.
 * - `inventory_state.epoch`: bumped by {@link invalidate}. {@link put} refuses a
 *   fill whose epoch is stale.
 *
 * `payload` is whatever the sites service serialises (groups JSON); this store
 * does not interpret it. A payload over ~1.9 MB is not cached (the call returns
 * `too_large`) rather than throwing, because losing the cache is harmless.
 */

import type { SqlRow, SqlStore } from "../sql.js";
import {
  canonicalJson,
  decodeJson,
  int,
  ROW_LIMITS,
  utf8Length,
  type Clock,
  type JsonValue,
  type RuntimeStoreOptions,
} from "./runtime-util.js";

/** Five minutes: the old `SITES_CACHE_TTL_MS`. */
export const INVENTORY_TTL_MS = 300_000;

export interface InventoryEntry {
  readonly profile: string;
  readonly includeEnvs: boolean;
  readonly payload: JsonValue;
  readonly storedAt: number;
  /** `null` for a snapshot. */
  readonly expiresAt: number | null;
  readonly epoch: number;
}

export type InventoryPut = "stored" | "stale_epoch" | "too_large";

interface InventoryRow extends SqlRow {
  profile: string;
  include_envs: number;
  payload_json: string;
  stored_at: number;
  expires_at: number | null;
  epoch: number;
}

function rowToEntry(row: InventoryRow): InventoryEntry {
  return {
    profile: row.profile,
    includeEnvs: int(row.include_envs) === 1,
    payload: decodeJson(row.payload_json) ?? null,
    storedAt: int(row.stored_at),
    expiresAt: row.expires_at === null ? null : int(row.expires_at),
    epoch: int(row.epoch),
  };
}

export class InventoryCache {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #ttlMs: number;

  constructor(
    sql: SqlStore,
    options: RuntimeStoreOptions & { readonly ttlMs?: number } = {},
  ) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? INVENTORY_TTL_MS;
  }

  /** The current generation. A fill reads it before it starts and passes it to {@link put}. */
  epoch(): number {
    return int(
      this.#sql
        .exec<{ epoch: number }>(
          "SELECT epoch FROM inventory_state WHERE id = 1",
        )
        .one().epoch,
    );
  }

  /** A fresh listing, or `undefined` when absent, expired or from an older epoch. */
  get(
    profile: string,
    includeEnvs: boolean,
    now: number = this.#now(),
  ): InventoryEntry | undefined {
    const [row] = this.#sql
      .exec<InventoryRow>(
        `SELECT c.profile, c.include_envs, c.payload_json, c.stored_at, c.expires_at, c.epoch
         FROM inventory_cache c, inventory_state s
         WHERE c.kind = 'cache' AND c.include_envs = ? AND c.profile = ?
           AND c.expires_at > ? AND c.epoch = s.epoch AND s.id = 1`,
        includeEnvs ? 1 : 0,
        profile,
        now,
      )
      .toArray();
    return row === undefined ? undefined : rowToEntry(row);
  }

  /** The last successful listing, however old: the stale fallback. */
  snapshot(profile: string, includeEnvs: boolean): InventoryEntry | undefined {
    const [row] = this.#sql
      .exec<InventoryRow>(
        `SELECT profile, include_envs, payload_json, stored_at, expires_at, epoch
         FROM inventory_cache WHERE kind = 'snapshot' AND include_envs = ? AND profile = ?`,
        includeEnvs ? 1 : 0,
        profile,
      )
      .toArray();
    return row === undefined ? undefined : rowToEntry(row);
  }

  /**
   * Store a listing (and refresh the snapshot) iff `epoch` is still current.
   * A fill that began before an {@link invalidate} returns `stale_epoch` and
   * writes nothing.
   */
  put(
    profile: string,
    includeEnvs: boolean,
    payload: unknown,
    epoch: number,
    ttlMs: number = this.#ttlMs,
  ): InventoryPut {
    const json = canonicalJson(payload);
    if (utf8Length(json) > ROW_LIMITS.inventoryBytes) return "too_large";
    const now = this.#now();
    const flag = includeEnvs ? 1 : 0;
    return this.#sql.transactionSync((): InventoryPut => {
      if (this.epoch() !== epoch) return "stale_epoch";
      this.#sql.exec(
        `INSERT OR REPLACE INTO inventory_cache (kind, include_envs, profile, payload_json, stored_at, expires_at, epoch)
         VALUES ('cache', ?, ?, ?, ?, ?, ?)`,
        flag,
        profile,
        json,
        now,
        now + ttlMs,
        epoch,
      );
      this.#sql.exec(
        `INSERT OR REPLACE INTO inventory_cache (kind, include_envs, profile, payload_json, stored_at, expires_at, epoch)
         VALUES ('snapshot', ?, ?, ?, ?, NULL, ?)`,
        flag,
        profile,
        json,
        now,
        epoch,
      );
      return "stored";
    });
  }

  /**
   * Any provider upsert or removal: bump the generation and drop every cached
   * listing. Snapshots stay (they are the stale fallback). Returns the new epoch.
   */
  invalidate(): number {
    return this.#sql.transactionSync((): number => this.#bumpEpoch());
  }

  /** A profile was removed: drop its cache and snapshots (and bump the epoch). */
  forget(profile: string): number {
    return this.#sql.transactionSync((): number => {
      this.#sql.exec("DELETE FROM inventory_cache WHERE profile = ?", profile);
      return this.#bumpEpoch();
    });
  }

  /**
   * The epoch bump shared by {@link invalidate} and {@link forget}. Deliberately
   * not transactional: it is only called inside a transaction, and transactions
   * are never nested (nesting inside a Durable Object was not probed).
   */
  #bumpEpoch(): number {
    this.#sql.exec("DELETE FROM inventory_cache WHERE kind = 'cache'");
    return int(
      this.#sql
        .exec<{ epoch: number }>(
          "UPDATE inventory_state SET epoch = epoch + 1 WHERE id = 1 RETURNING epoch",
        )
        .one().epoch,
    );
  }

  sweepExpired(now: number = this.#now()): number {
    return this.#sql
      .exec(
        "DELETE FROM inventory_cache WHERE kind = 'cache' AND expires_at <= ? RETURNING profile",
        now,
      )
      .toArray().length;
  }

  nextSweepAt(): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>(
        "SELECT MIN(expires_at) AS t FROM inventory_cache WHERE kind = 'cache'",
      )
      .toArray();
    const t = row?.t;
    return t === null || t === undefined ? null : int(t);
  }
}
