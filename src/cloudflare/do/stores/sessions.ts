// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dashboard sessions (DESIGN §3).
 *
 * The cookie carries a random session id and a MAC the Worker verifies without
 * touching the Durable Object; this store holds `sha256(sid)` and decides what
 * the session is still allowed to do.
 *
 * | rule | value |
 * |---|---|
 * | absolute lifetime | 10 h |
 * | idle timeout | 2 h since the last touch |
 * | re-validation with Entra | every 60 min |
 *
 * **Verdicts are typed.** {@link SessionStore.lookup} never returns a bare
 * boolean: the Worker answers an expired/idle/revoked session with a sign-in
 * redirect, a disabled principal with a distinct page, and `revalidation_due`
 * with the silent `prompt=none` round trip (the session is handed back for that
 * reason so the Worker can re-use its claims).
 *
 * **Login never re-enables.** {@link SessionStore.create} upserts the principal
 * through {@link upsertPrincipalRow}, which cannot clear `disabled_at` or
 * `revoked_after`, and refuses to mint a session for a disabled principal.
 */

import type { SqlRow, SqlStore } from "../sql.js";
import {
  readPrincipalRow,
  upsertPrincipalRow,
  type Principal,
  type PrincipalIdentity,
} from "./principals.js";
import {
  decodeJson,
  encodeJson,
  int,
  sha256Hex,
  type Clock,
  type RuntimeStoreOptions,
} from "./runtime-util.js";

export const SESSION_ABSOLUTE_MS = 10 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
export const SESSION_REVALIDATE_MS = 60 * 60 * 1000;
/** A session cannot be re-validated and touched more often than this writes. */
export const SESSION_TOUCH_INTERVAL_MS = 30 * 1000;
/** Live sessions one principal may hold; the oldest are dropped beyond it. */
export const MAX_SESSIONS_PER_PRINCIPAL = 20;
/** Revoked rows are kept this long so a stale cookie gets "revoked", not "unknown". */
export const REVOKED_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface SessionPolicy {
  readonly absoluteMs?: number;
  readonly idleMs?: number;
  readonly revalidateMs?: number;
}

export interface Session {
  readonly sidHash: string;
  readonly principalKey: string;
  readonly upn: string | null;
  readonly name: string | null;
  readonly roles: readonly string[];
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly expiresAt: number;
  readonly revalidateAt: number;
  readonly revokedAt: number | null;
  readonly revokedReason: string | null;
}

export type SessionDenial =
  "unknown" | "expired" | "idle" | "revoked" | "principal_disabled";

export type SessionLookup =
  | { readonly ok: true; readonly session: Session }
  | {
      readonly ok: false;
      readonly reason: SessionDenial;
    }
  | {
      readonly ok: false;
      readonly reason: "revalidation_due";
      readonly session: Session;
    };

export type SessionCreate =
  | { readonly ok: true; readonly session: Session; readonly sidHash: string }
  | { readonly ok: false; readonly reason: "principal_disabled" };

interface SessionRow extends SqlRow {
  sid_hash: string;
  principal_key: string;
  upn: string | null;
  name: string | null;
  roles_json: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revalidate_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
}

function rowToSession(row: SessionRow): Session {
  const roles = decodeJson(row.roles_json);
  return {
    sidHash: row.sid_hash,
    principalKey: row.principal_key,
    upn: row.upn,
    name: row.name,
    roles: Array.isArray(roles)
      ? roles.filter((role): role is string => typeof role === "string")
      : [],
    createdAt: int(row.created_at),
    lastSeenAt: int(row.last_seen_at),
    expiresAt: int(row.expires_at),
    revalidateAt: int(row.revalidate_at),
    revokedAt: row.revoked_at === null ? null : int(row.revoked_at),
    revokedReason: row.revoked_reason,
  };
}

const SID_HASH_PATTERN = /^[0-9a-f]{64}$/u;

/** The value stored and looked up: `sha256(sid)`, hex. The raw sid is never stored. */
export function hashSessionId(sid: string): string {
  return sha256Hex(sid);
}

export class SessionStore {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #absoluteMs: number;
  readonly #idleMs: number;
  readonly #revalidateMs: number;

  constructor(
    sql: SqlStore,
    options: RuntimeStoreOptions & { readonly policy?: SessionPolicy } = {},
  ) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#absoluteMs = options.policy?.absoluteMs ?? SESSION_ABSOLUTE_MS;
    this.#idleMs = options.policy?.idleMs ?? SESSION_IDLE_MS;
    this.#revalidateMs = options.policy?.revalidateMs ?? SESSION_REVALIDATE_MS;
  }

  /**
   * Mint a session for an authenticated identity. Upserts the principal;
   * refuses a disabled one.
   *
   * The key is either the raw `sid` (hashed here with {@link hashSessionId} and
   * discarded) or an already-computed `sidHash`. The Workspace passes the
   * second form: the Worker and the Durable Object agree on
   * `sessionIdDigest(sid)` (the SHA-256 of the 32 raw id bytes, see
   * `auth/session.ts`), which is NOT the hash of the id's text, so the Durable
   * Object computes the digest once and uses it for every create/lookup/touch/
   * revoke.
   */
  create(
    input: (
      | { readonly sid: string; readonly sidHash?: never }
      | { readonly sidHash: string; readonly sid?: never }
    ) & {
      readonly identity: PrincipalIdentity;
      readonly roles?: readonly string[];
    },
  ): SessionCreate {
    let sidHash: string;
    if (input.sidHash !== undefined) {
      if (!SID_HASH_PATTERN.test(input.sidHash))
        throw new TypeError("A session key must be 64 lower-case hex digits.");
      sidHash = input.sidHash;
    } else {
      if (input.sid.length < 16)
        throw new TypeError("A session id needs at least 16 characters.");
      sidHash = hashSessionId(input.sid);
    }
    const roles = encodeJson([...(input.roles ?? [])], "Session roles", 4096);
    const now = this.#now();
    return this.#sql.transactionSync((): SessionCreate => {
      const principal = upsertPrincipalRow(this.#sql, input.identity, now);
      if (principal.disabledAt !== null)
        return { ok: false, reason: "principal_disabled" };
      // Make room: drop the oldest live sessions beyond the per-principal cap.
      this.#sql.exec(
        `DELETE FROM sessions WHERE principal_key = ? AND sid_hash IN (
           SELECT sid_hash FROM sessions WHERE principal_key = ?
           ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
         )`,
        principal.key,
        principal.key,
        MAX_SESSIONS_PER_PRINCIPAL - 1,
      );
      const row = this.#sql
        .exec<SessionRow>(
          `INSERT OR REPLACE INTO sessions
             (sid_hash, principal_key, upn, name, roles_json, created_at, last_seen_at, expires_at, revalidate_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING *`,
          sidHash,
          principal.key,
          input.identity.upn ?? null,
          input.identity.name ?? null,
          roles,
          now,
          now,
          now + this.#absoluteMs,
          now + this.#revalidateMs,
        )
        .one();
      return { ok: true, session: rowToSession(row), sidHash };
    });
  }

  /**
   * The stored row, whatever its state (live, expired, revoked) until the sweep
   * deletes it. Applies no policy; use {@link SessionStore.lookup} to decide
   * whether a session may be used.
   */
  peek(sidHash: string): Session | undefined {
    const [row] = this.#sql
      .exec<SessionRow>("SELECT * FROM sessions WHERE sid_hash = ?", sidHash)
      .toArray();
    return row === undefined ? undefined : rowToSession(row);
  }

  /** The verdict for one session. Read-only: it never extends anything. */
  lookup(sidHash: string, now: number = this.#now()): SessionLookup {
    const [row] = this.#sql
      .exec<SessionRow>("SELECT * FROM sessions WHERE sid_hash = ?", sidHash)
      .toArray();
    if (row === undefined) return { ok: false, reason: "unknown" };
    const session = rowToSession(row);
    if (session.revokedAt !== null) return { ok: false, reason: "revoked" };
    if (now >= session.expiresAt) return { ok: false, reason: "expired" };
    if (now - session.lastSeenAt >= this.#idleMs)
      return { ok: false, reason: "idle" };
    const principal = readPrincipalRow(this.#sql, session.principalKey);
    // No row (never admitted) and a disabled row both deny.
    if (principal?.disabledAt !== null)
      return { ok: false, reason: "principal_disabled" };
    // Created at or before the cut-off: cut by a past kill switch.
    if (session.createdAt <= principal.revokedAfter)
      return { ok: false, reason: "revoked" };
    if (now >= session.revalidateAt)
      return { ok: false, reason: "revalidation_due", session };
    return { ok: true, session };
  }

  /**
   * Extend the idle window. Applies only to a session that is still live, and is
   * skipped (returns `true`) when the last touch was moments ago, so a page of
   * parallel requests writes once.
   */
  touch(sidHash: string, now: number = this.#now()): boolean {
    const [row] = this.#sql
      .exec<{ last_seen_at: number }>(
        `UPDATE sessions SET last_seen_at = ?
         WHERE sid_hash = ? AND revoked_at IS NULL AND expires_at > ?
           AND last_seen_at > ? AND last_seen_at <= ?
         RETURNING last_seen_at`,
        now,
        sidHash,
        now,
        now - this.#idleMs,
        now - SESSION_TOUCH_INTERVAL_MS,
      )
      .toArray();
    if (row !== undefined) return true;
    // Not written: either recently touched (fine) or no longer live.
    const [live] = this.#sql
      .exec<{ sid_hash: string }>(
        `SELECT sid_hash FROM sessions
         WHERE sid_hash = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?`,
        sidHash,
        now,
        now - this.#idleMs,
      )
      .toArray();
    return live !== undefined;
  }

  /**
   * Record that Entra confirmed the user is still valid (silent `prompt=none`
   * succeeded). Applies only to a session that is otherwise live and whose
   * principal is active; refreshes display claims and the idle window.
   */
  markRevalidated(
    sidHash: string,
    claims: {
      readonly upn?: string;
      readonly name?: string;
      readonly roles?: readonly string[];
    } = {},
    now: number = this.#now(),
  ): Session | undefined {
    const roles =
      claims.roles === undefined
        ? null
        : encodeJson([...claims.roles], "Session roles", 4096);
    return this.#sql.transactionSync((): Session | undefined => {
      const verdict = this.lookup(sidHash, now);
      if (!verdict.ok && verdict.reason !== "revalidation_due")
        return undefined;
      const [row] = this.#sql
        .exec<SessionRow>(
          `UPDATE sessions SET
             revalidate_at = ?, last_seen_at = ?,
             upn = COALESCE(?, upn), name = COALESCE(?, name),
             roles_json = COALESCE(?, roles_json)
           WHERE sid_hash = ? AND revoked_at IS NULL
           RETURNING *`,
          now + this.#revalidateMs,
          now,
          claims.upn ?? null,
          claims.name ?? null,
          roles,
          sidHash,
        )
        .toArray();
      return row === undefined ? undefined : rowToSession(row);
    });
  }

  /** End one session (sign-out). The row is kept briefly so the reason stays typed. */
  revoke(sidHash: string, reason = "revoked"): boolean {
    return (
      this.#sql
        .exec(
          "UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE sid_hash = ? AND revoked_at IS NULL RETURNING sid_hash",
          this.#now(),
          reason.slice(0, 100),
          sidHash,
        )
        .toArray().length > 0
    );
  }

  /** End every session of one principal. Returns how many were live. */
  revokeAllFor(principalKey: string, reason = "revoked"): number {
    return this.#sql
      .exec(
        "UPDATE sessions SET revoked_at = ?, revoked_reason = ? WHERE principal_key = ? AND revoked_at IS NULL RETURNING sid_hash",
        this.#now(),
        reason.slice(0, 100),
        principalKey,
      )
      .toArray().length;
  }

  listFor(principalKey: string): Session[] {
    return this.#sql
      .exec<SessionRow>(
        "SELECT * FROM sessions WHERE principal_key = ? ORDER BY created_at, sid_hash",
        principalKey,
      )
      .toArray()
      .map(rowToSession);
  }

  principalOf(sidHash: string): Principal | undefined {
    const [row] = this.#sql
      .exec<{ principal_key: string }>(
        "SELECT principal_key FROM sessions WHERE sid_hash = ?",
        sidHash,
      )
      .toArray();
    return row === undefined
      ? undefined
      : readPrincipalRow(this.#sql, row.principal_key);
  }

  /** Delete sessions that can never be used again. */
  sweepExpired(now: number = this.#now()): number {
    return this.#sql
      .exec(
        `DELETE FROM sessions WHERE
           (revoked_at IS NULL AND (expires_at <= ? OR last_seen_at <= ?))
           OR (revoked_at IS NOT NULL AND revoked_at <= ?)
         RETURNING sid_hash`,
        now,
        now - this.#idleMs,
        now - REVOKED_SESSION_RETENTION_MS,
      )
      .toArray().length;
  }

  /** When the first row becomes deletable, or `null`. */
  nextSweepAt(): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>(
        `SELECT MIN(CASE WHEN revoked_at IS NULL
                         THEN MIN(expires_at, last_seen_at + ?)
                         ELSE revoked_at + ? END) AS t
         FROM sessions`,
        this.#idleMs,
        REVOKED_SESSION_RETENTION_MS,
      )
      .toArray();
    const t = row?.t;
    return t === null || t === undefined ? null : int(t);
  }
}
