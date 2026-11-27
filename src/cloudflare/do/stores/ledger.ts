// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The cleanup-obligation ledger (DESIGN §6).
 *
 * Three providers place temporary executable code on a customer's WordPress (the
 * cPanel must-use installer, the Hostinger helper plugin, a WHM-created cPanel
 * session) and used to rely on a `finally` in the same process to remove it. A
 * Durable Object can be evicted or redeployed mid-job, so the rule is:
 *
 * 1. **Record the obligation BEFORE placing anything** ({@link CleanupLedger.record}).
 * 2. Clear it only on **verified removal** ({@link CleanupLedger.clear}).
 * 3. The alarm retries every obligation whose owning job is no longer running
 *    ({@link CleanupLedger.leaseDue}) with backoff, forever, until cleared.
 *
 * The `payload` is opaque bytes: the caller encrypts whatever it needs to finish
 * the cleanup (a WHM session cookie, the slug and paths) *before* handing it
 * over; this store never sees a plaintext secret. **No sweep ever deletes an
 * uncleared obligation**, not even one past `expiresAt` (that field is only a
 * hint that the placed artefact removes itself).
 */

import { randomHex } from "./runtime-util.js";
import type { SqlRow, SqlStore } from "../sql.js";
import { toBytes } from "../sql.js";
import {
  defaultRandom,
  earliest,
  int,
  ROW_LIMITS,
  safeMessage,
  StoreLimitError,
  type Clock,
  type RandomSource,
  type RuntimeStoreOptions,
} from "./runtime-util.js";

export interface Obligation {
  readonly id: string;
  readonly jobId: string | null;
  readonly provider: string;
  readonly kind: string;
  readonly profile: string;
  /** Plain description of what to remove (a slug, a path). Never a secret. */
  readonly subject: string;
  /** Opaque, caller-encrypted bytes; `null` when the subject is enough. */
  readonly payload: Uint8Array | null;
  readonly createdAt: number;
  readonly dueAt: number;
  readonly expiresAt: number | null;
  readonly attempts: number;
  readonly lastAttemptAt: number | null;
  readonly lastError: string | null;
}

export interface ObligationInput {
  readonly jobId?: string;
  readonly provider: string;
  /** `cpanel-installer`, `hostinger-helper`, `whm-session`, ... */
  readonly kind: string;
  readonly profile?: string;
  readonly subject: string;
  readonly payload?: Uint8Array;
  /** Defaults to now: due as soon as the owning job is no longer running. */
  readonly dueAt?: number;
  readonly expiresAt?: number;
}

interface ObligationRow extends SqlRow {
  id: string;
  job_id: string | null;
  provider: string;
  kind: string;
  profile: string;
  subject: string;
  payload: ArrayBuffer | Uint8Array | null;
  created_at: number;
  due_at: number;
  expires_at: number | null;
  attempts: number;
  last_attempt_at: number | null;
  last_error: string | null;
}

function rowToObligation(row: ObligationRow): Obligation {
  return {
    id: row.id,
    jobId: row.job_id,
    provider: row.provider,
    kind: row.kind,
    profile: row.profile,
    subject: row.subject,
    payload: row.payload === null ? null : toBytes(row.payload),
    createdAt: int(row.created_at),
    dueAt: int(row.due_at),
    expiresAt: row.expires_at === null ? null : int(row.expires_at),
    attempts: int(row.attempts),
    lastAttemptAt:
      row.last_attempt_at === null ? null : int(row.last_attempt_at),
    lastError: row.last_error,
  };
}

/** Retry delay after the Nth failed cleanup attempt: 30 s doubling to 15 min. */
export function cleanupRetryDelayMs(attempts: number): number {
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.min(attempts, 10));
}

/**
 * An obligation is eligible unless its owning job is still `running` (cleaning
 * up under a live runner would race it; the runner clears its own obligation).
 */
const ELIGIBLE =
  "(job_id IS NULL OR NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = cleanup_ledger.job_id AND j.status = 'running'))";

export class CleanupLedger {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #random: RandomSource;

  constructor(sql: SqlStore, options: RuntimeStoreOptions = {}) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? defaultRandom;
  }

  /** Record the obligation. Call this BEFORE placing the temporary artefact. */
  record(input: ObligationInput): Obligation {
    for (const [label, value, max] of [
      ["provider", input.provider, 128],
      ["kind", input.kind, 128],
      ["subject", input.subject, 1024],
    ] as const)
      if (value === "" || value.length > max)
        throw new StoreLimitError(`An obligation needs a ${label}.`);
    if ((input.payload?.byteLength ?? 0) > ROW_LIMITS.ledgerPayloadBytes)
      throw new StoreLimitError("An obligation payload is at most 64 KiB.");
    const now = this.#now();
    const row = this.#sql
      .exec<ObligationRow>(
        `INSERT INTO cleanup_ledger (id, job_id, provider, kind, profile, subject, payload, created_at, due_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        randomHex(16, this.#random),
        input.jobId ?? null,
        input.provider,
        input.kind,
        input.profile ?? "",
        input.subject,
        input.payload ?? null,
        now,
        input.dueAt ?? now,
        input.expiresAt ?? null,
      )
      .one();
    return rowToObligation(row);
  }

  /** Verified removal: delete the obligation. `false` when it was already gone. */
  clear(id: string): boolean {
    return (
      this.#sql
        .exec("DELETE FROM cleanup_ledger WHERE id = ? RETURNING id", id)
        .toArray().length > 0
    );
  }

  get(id: string): Obligation | undefined {
    const [row] = this.#sql
      .exec<ObligationRow>("SELECT * FROM cleanup_ledger WHERE id = ?", id)
      .toArray();
    return row === undefined ? undefined : rowToObligation(row);
  }

  listForJob(jobId: string): Obligation[] {
    return this.#sql
      .exec<ObligationRow>(
        "SELECT * FROM cleanup_ledger WHERE job_id = ? ORDER BY created_at, rowid",
        jobId,
      )
      .toArray()
      .map(rowToObligation);
  }

  count(): number {
    return int(
      this.#sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM cleanup_ledger")
        .one().n,
    );
  }

  /** Obligations that could be worked now. Read-only. */
  listDue(now: number = this.#now(), limit = 50): Obligation[] {
    return this.#sql
      .exec<ObligationRow>(
        `SELECT * FROM cleanup_ledger WHERE due_at <= ? AND ${ELIGIBLE}
         ORDER BY due_at, rowid LIMIT ?`,
        now,
        Math.max(1, Math.min(limit, 200)),
      )
      .toArray()
      .map(rowToObligation);
  }

  /**
   * Claim due obligations for one worker: pushes `due_at` out by `leaseMs` so
   * two workers never clean the same obligation, then returns them. The worker
   * calls {@link clear} on verified removal or {@link recordAttempt} on failure.
   */
  leaseDue(
    limit: number,
    leaseMs = 5 * 60_000,
    now: number = this.#now(),
  ): Obligation[] {
    return this.#sql.transactionSync((): Obligation[] => {
      const due = this.listDue(now, limit);
      const leased: Obligation[] = [];
      for (const obligation of due) {
        const [row] = this.#sql
          .exec<ObligationRow>(
            "UPDATE cleanup_ledger SET due_at = ? WHERE id = ? AND due_at <= ? RETURNING *",
            now + leaseMs,
            obligation.id,
            now,
          )
          .toArray();
        if (row !== undefined) leased.push(rowToObligation(row));
      }
      return leased;
    });
  }

  /** A cleanup attempt failed: count it, keep the (redacted) error, back off. */
  recordAttempt(id: string, error?: string): Obligation | undefined {
    const now = this.#now();
    return this.#sql.transactionSync((): Obligation | undefined => {
      const [current] = this.#sql
        .exec<{ attempts: number }>(
          "SELECT attempts FROM cleanup_ledger WHERE id = ?",
          id,
        )
        .toArray();
      if (current === undefined) return undefined;
      const attempts = int(current.attempts) + 1;
      const [row] = this.#sql
        .exec<ObligationRow>(
          `UPDATE cleanup_ledger SET attempts = ?, last_attempt_at = ?, last_error = ?, due_at = ?
           WHERE id = ? RETURNING *`,
          attempts,
          now,
          error === undefined ? null : safeMessage(error, 500),
          now + cleanupRetryDelayMs(attempts),
          id,
        )
        .toArray();
      return row === undefined ? undefined : rowToObligation(row);
    });
  }

  /**
   * Automatic removal is not possible right now (no provider hook): keep the
   * obligation, record why (redacted), count it as an attempt and look again
   * after `delayMs`. Never deletes anything.
   */
  defer(id: string, delayMs: number, reason: string): Obligation | undefined {
    const now = this.#now();
    const [row] = this.#sql
      .exec<ObligationRow>(
        `UPDATE cleanup_ledger SET attempts = attempts + 1, last_attempt_at = ?, last_error = ?, due_at = ?
         WHERE id = ? RETURNING *`,
        now,
        safeMessage(reason, 500),
        now + Math.max(0, delayMs),
        id,
      )
      .toArray();
    return row === undefined ? undefined : rowToObligation(row);
  }

  /** When the alarm next needs to work an obligation, or `null`. */
  nextDueAt(now: number = this.#now()): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>(
        `SELECT MIN(due_at) AS t FROM cleanup_ledger WHERE ${ELIGIBLE}`,
      )
      .toArray();
    const t = row?.t;
    return earliest(
      t === null || t === undefined ? null : Math.max(int(t), now),
    );
  }
}
