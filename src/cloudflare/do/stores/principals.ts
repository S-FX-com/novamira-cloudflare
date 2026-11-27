// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Principals (the humans) and the MCP grants issued on their behalf.
 *
 * A principal row is the kill switch. Sessions and MCP grants both consult it:
 *
 * - `disabled_at` set: the principal may not sign in, hold a session or use a
 *   mutating MCP tool.
 * - `revoked_after`: anything *created at or before* this instant is dead, even
 *   after the principal is re-enabled (a re-enabled user must sign in again and
 *   consent again).
 *
 * **Fail closed.** {@link PrincipalStore.isActive} is false for a principal
 * that has no row. Every successful login ({@link SessionStore.create}) and
 * every MCP grant registration ({@link GrantIndex.add}) upserts the row, so a
 * missing row means "this identity was never admitted", not "nobody blocked it".
 * The kill switch writes a row for an identity it has never seen.
 *
 * **Units.** `grantCreatedAt` and every other timestamp is milliseconds since
 * the Unix epoch. The OAuth library's `createdAt` may be in seconds; the
 * integrator must convert before calling.
 */

import { actorKey, parseActorKey } from "../../actor.js";
import type { SqlRow, SqlStore } from "../sql.js";
import {
  decodeJson,
  encodeJson,
  int,
  type Clock,
  type RuntimeStoreOptions,
  StoreLimitError,
} from "./runtime-util.js";

export interface PrincipalIdentity {
  readonly tid: string;
  readonly oid: string;
  /** Display only. */
  readonly upn?: string;
  /** Display only. */
  readonly name?: string;
}

export interface Principal {
  readonly key: string;
  readonly tid: string;
  readonly oid: string;
  readonly upn: string | null;
  readonly name: string | null;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly disabledAt: number | null;
  readonly disabledReason: string | null;
  readonly revokedAfter: number;
}

interface PrincipalRow extends SqlRow {
  principal_key: string;
  tid: string;
  oid: string;
  upn: string | null;
  name: string | null;
  first_seen_at: number;
  last_seen_at: number;
  disabled_at: number | null;
  disabled_reason: string | null;
  revoked_after: number;
}

function rowToPrincipal(row: PrincipalRow): Principal {
  return {
    key: row.principal_key,
    tid: row.tid,
    oid: row.oid,
    upn: row.upn,
    name: row.name,
    firstSeenAt: int(row.first_seen_at),
    lastSeenAt: int(row.last_seen_at),
    disabledAt: row.disabled_at === null ? null : int(row.disabled_at),
    disabledReason: row.disabled_reason,
    revokedAfter: int(row.revoked_after),
  };
}

/**
 * Insert or refresh a principal. **Never** clears `disabled_at` or
 * `revoked_after`: signing in must not re-enable anyone. One statement, so it is
 * atomic on its own and safe to call from inside another store's transaction.
 */
export function upsertPrincipalRow(
  sql: SqlStore,
  identity: PrincipalIdentity,
  now: number,
): Principal {
  const key = actorKey(identity);
  const row = sql
    .exec<PrincipalRow>(
      `INSERT INTO principals (principal_key, tid, oid, upn, name, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (principal_key) DO UPDATE SET
         last_seen_at = excluded.last_seen_at,
         upn = COALESCE(excluded.upn, principals.upn),
         name = COALESCE(excluded.name, principals.name)
       RETURNING *`,
      key,
      identity.tid.toLowerCase(),
      identity.oid.toLowerCase(),
      identity.upn ?? null,
      identity.name ?? null,
      now,
      now,
    )
    .one();
  return rowToPrincipal(row);
}

export function readPrincipalRow(
  sql: SqlStore,
  key: string,
): Principal | undefined {
  const [row] = sql
    .exec<PrincipalRow>("SELECT * FROM principals WHERE principal_key = ?", key)
    .toArray();
  return row === undefined ? undefined : rowToPrincipal(row);
}

export class PrincipalStore {
  readonly #sql: SqlStore;
  readonly #now: Clock;

  constructor(sql: SqlStore, options: RuntimeStoreOptions = {}) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
  }

  /** Record that this identity authenticated. Never re-enables. */
  upsert(identity: PrincipalIdentity): Principal {
    return upsertPrincipalRow(this.#sql, identity, this.#now());
  }

  get(key: string): Principal | undefined {
    return readPrincipalRow(this.#sql, key);
  }

  list(limit = 200): Principal[] {
    return this.#sql
      .exec<PrincipalRow>(
        "SELECT * FROM principals ORDER BY first_seen_at, principal_key LIMIT ?",
        Math.max(1, Math.min(limit, 1000)),
      )
      .toArray()
      .map(rowToPrincipal);
  }

  /**
   * The kill switch's first step. Takes effect for *every* check the moment this
   * statement commits: sessions and grants consult the row on each use. Creates
   * the row for an identity never seen. Idempotent; the original `disabled_at`
   * is kept when already disabled.
   */
  disable(key: string, reason?: string): Principal {
    const identity = parseActorKey(key);
    if (identity === undefined)
      throw new TypeError("disable() needs a canonical tid:oid principal key.");
    const now = this.#now();
    const row = this.#sql
      .exec<PrincipalRow>(
        `INSERT INTO principals (principal_key, tid, oid, first_seen_at, last_seen_at, disabled_at, disabled_reason, revoked_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (principal_key) DO UPDATE SET
           disabled_at = COALESCE(principals.disabled_at, excluded.disabled_at),
           disabled_reason = COALESCE(principals.disabled_reason, excluded.disabled_reason),
           revoked_after = MAX(principals.revoked_after, excluded.revoked_after)
         RETURNING *`,
        key,
        identity.tid,
        identity.oid,
        now,
        now,
        now,
        reason?.slice(0, 200) ?? null,
        now,
      )
      .one();
    return rowToPrincipal(row);
  }

  /**
   * Allow the principal to sign in again. `revoked_after` is kept: sessions and
   * grants from before the disable stay dead.
   */
  enable(key: string): Principal | undefined {
    const [row] = this.#sql
      .exec<PrincipalRow>(
        "UPDATE principals SET disabled_at = NULL, disabled_reason = NULL WHERE principal_key = ? RETURNING *",
        key,
      )
      .toArray();
    return row === undefined ? undefined : rowToPrincipal(row);
  }

  /**
   * The strongly-consistent check mutating MCP tools run on every call: the
   * principal has a row, is not disabled, and the grant was created *after* the
   * last revocation cut-off. `grantCreatedAt` is in **milliseconds**.
   */
  isActive(key: string, grantCreatedAt: number): boolean {
    const principal = readPrincipalRow(this.#sql, key);
    // No row (never admitted) and a disabled row both fail closed.
    return (
      principal?.disabledAt === null && grantCreatedAt > principal.revokedAfter
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Grants index                                                                */
/* -------------------------------------------------------------------------- */

export interface GrantRecord {
  readonly grantId: string;
  readonly principalKey: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number | null;
}

export type GrantAddResult =
  | { readonly ok: true; readonly grant: GrantRecord }
  | {
      readonly ok: false;
      readonly reason:
        "principal_disabled" | "too_many_grants" | "grant_id_conflict";
    };

interface GrantRow extends SqlRow {
  grant_id: string;
  principal_key: string;
  client_id: string;
  scopes_json: string;
  created_at: number;
  expires_at: number | null;
}

/** Grants per principal the index will track; beyond it `add` refuses (fail closed). */
export const MAX_GRANTS_PER_PRINCIPAL = 500;

function rowToGrant(row: GrantRow): GrantRecord {
  const scopes = decodeJson(row.scopes_json);
  return {
    grantId: row.grant_id,
    principalKey: row.principal_key,
    clientId: row.client_id,
    scopes: Array.isArray(scopes)
      ? scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    createdAt: int(row.created_at),
    expiresAt: row.expires_at === null ? null : int(row.expires_at),
  };
}

/**
 * Principal -> MCP grant ids. The OAuth library owns the grants themselves (in
 * `OAUTH_KV`); this index exists only so the kill switch can enumerate and
 * revoke *every* grant of one human, which KV cannot do by principal.
 */
export class GrantIndex {
  readonly #sql: SqlStore;
  readonly #now: Clock;

  constructor(sql: SqlStore, options: RuntimeStoreOptions = {}) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Register a grant. Also upserts the principal (an MCP-only user may never
   * have opened the dashboard, and `isActive` is fail-closed) and refuses a
   * disabled principal.
   */
  add(input: {
    readonly identity: PrincipalIdentity;
    readonly grantId: string;
    readonly clientId: string;
    readonly scopes: readonly string[];
    /** Milliseconds. Defaults to now. */
    readonly createdAt?: number;
    readonly expiresAt?: number;
  }): GrantAddResult {
    if (input.grantId === "" || input.clientId === "")
      throw new StoreLimitError("A grant needs a grant id and a client id.");
    const scopes = encodeJson([...input.scopes], "Grant scopes", 4096);
    const now = this.#now();
    const created = input.createdAt ?? now;
    return this.#sql.transactionSync((): GrantAddResult => {
      const principal = upsertPrincipalRow(this.#sql, input.identity, now);
      if (principal.disabledAt !== null)
        return { ok: false, reason: "principal_disabled" };
      const [existing] = this.#sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM grants_index WHERE principal_key = ? AND grant_id <> ?",
          principal.key,
          input.grantId,
        )
        .toArray();
      if (existing !== undefined && int(existing.n) >= MAX_GRANTS_PER_PRINCIPAL)
        return { ok: false, reason: "too_many_grants" };
      const row = this.#sql
        .exec<GrantRow>(
          `INSERT INTO grants_index (grant_id, principal_key, client_id, scopes_json, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (grant_id) DO UPDATE SET
             scopes_json = excluded.scopes_json,
             expires_at = excluded.expires_at
           WHERE grants_index.principal_key = excluded.principal_key
           RETURNING *`,
          input.grantId,
          principal.key,
          input.clientId,
          scopes,
          created,
          input.expiresAt ?? null,
        )
        .toArray()[0];
      // A grant id that already belongs to another principal is not replaced.
      if (row === undefined) return { ok: false, reason: "grant_id_conflict" };
      return { ok: true, grant: rowToGrant(row) };
    });
  }

  get(grantId: string): GrantRecord | undefined {
    const [row] = this.#sql
      .exec<GrantRow>("SELECT * FROM grants_index WHERE grant_id = ?", grantId)
      .toArray();
    return row === undefined ? undefined : rowToGrant(row);
  }

  /** Every grant of one principal, expired or not (revocation is idempotent). */
  listFor(principalKey: string): GrantRecord[] {
    return this.#sql
      .exec<GrantRow>(
        "SELECT * FROM grants_index WHERE principal_key = ? ORDER BY created_at, grant_id",
        principalKey,
      )
      .toArray()
      .map(rowToGrant);
  }

  remove(grantId: string): boolean {
    return (
      this.#sql
        .exec(
          "DELETE FROM grants_index WHERE grant_id = ? RETURNING grant_id",
          grantId,
        )
        .toArray().length > 0
    );
  }

  /** Remove and return every grant id of one principal, for revocation fan-out. */
  removeAllFor(principalKey: string): string[] {
    return this.#sql
      .exec<{ grant_id: string }>(
        "DELETE FROM grants_index WHERE principal_key = ? RETURNING grant_id",
        principalKey,
      )
      .toArray()
      .map((row) => row.grant_id);
  }

  /** Drop grants that expired more than `graceMs` ago. */
  sweepExpired(graceMs = 24 * 60 * 60 * 1000): number {
    return this.#sql
      .exec(
        "DELETE FROM grants_index WHERE expires_at IS NOT NULL AND expires_at <= ? RETURNING grant_id",
        this.#now() - graceMs,
      )
      .toArray().length;
  }

  nextSweepAt(graceMs = 24 * 60 * 60 * 1000): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>(
        "SELECT MIN(expires_at) AS t FROM grants_index WHERE expires_at IS NOT NULL",
      )
      .toArray();
    const t = row?.t;
    return t === null || t === undefined ? null : int(t) + graceMs;
  }
}
