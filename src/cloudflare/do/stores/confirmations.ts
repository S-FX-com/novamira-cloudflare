// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * One-use plan/apply handles (DESIGN §7).
 *
 * A confirmation is an unforgeable, short-lived, **one-use** handle bound to the
 * principal that planned it (and, for MCP, to the OAuth client and grant). It is
 * *not* proof of human review.
 *
 * ## Consume semantics (the part that is easy to get wrong)
 *
 * {@link ConfirmationStore.consume} is exactly one `transactionSync` whose
 * callback **never throws**. A throw rolls the transaction back, and that would
 * *restore* the confirmation row it had just deleted, silently breaking "a failed
 * apply burns the id". So the callback returns a discriminated result instead:
 *
 * 1. SELECT the row by `sha256(id)`;
 * 2. DELETE it — committed on **every** path below, success or failure;
 * 3. expired? (`expires_at <= now`)
 * 4. wrong kind? 5. wrong owner (principal; MCP: client **and** grant)?
 * 6. an active job already holds `(scope, profile, target)`? — a plain SELECT,
 *    **never** a constraint error caught as control flow (there is no `try` or
 *    `catch` in this module);
 * 7. INSERT the job (job id = confirmation id), `INSERT OR IGNORE ... RETURNING`
 *    so that even an impossible collision returns instead of throwing;
 * 8. return `{ ok: true, job }` or `{ ok: false, reason }`.
 *
 * The caller converts a failure to the uniform `not_found` / `conflict` error
 * AFTER the transaction has committed. `reason` is already that uniform public
 * value: an unknown id, an expired id, another user's id, another client's id
 * and another grant's id are *indistinguishable* in `reason` (the finer
 * `detail` exists for the audit log and tests, and must not be shown to a user).
 *
 * "Sequential-by-construction": inside a Durable Object the callback is
 * synchronous and nothing interleaves with it, so a double-apply of one id
 * succeeds exactly once because the second call finds no row. The unique
 * partial index on active jobs is a last-line integrity guard only.
 */

import { CliError } from "../../../errors.js";
import { actorKey, sameOptional, type Actor } from "../../actor.js";
import type { SqlRow, SqlStore } from "../sql.js";
import {
  assertJobTarget,
  countLiveJobs,
  findActiveJob,
  insertJobRow,
  isJobKind,
  JOB_LIMITS,
  jobOwnedBy,
  jobScope,
  ownerOf,
  pruneFinishedJobs,
  rowToJob,
  type Job,
  type JobKind,
  type JobRow,
  type PreparedJob,
} from "./jobs.js";
import {
  canonicalJson,
  decodeJson,
  encodeJson,
  int,
  randomBase64Url,
  ROW_LIMITS,
  sha256Hex,
  StoreLimitError,
  defaultRandom,
  type Clock,
  type JsonValue,
  type RandomSource,
  type RuntimeStoreOptions,
} from "./runtime-util.js";

export const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
export const MAX_CONFIRMATION_TTL_MS = 60 * 60 * 1000;
/** Pending confirmations one principal may hold. */
export const MAX_CONFIRMATIONS_PER_PRINCIPAL = 100;

const KIND = /^[a-z][a-z0-9-]{1,39}$/u;
const CONFIRMATION_ID = /^[A-Za-z0-9_-]{43}$/u;

export interface ConfirmationJobSpec {
  /** The job a successful consume creates. */
  readonly kind: JobKind;
  readonly profile: string;
  readonly targetEnvId: string;
  /** Display metadata copied onto the job. */
  readonly meta?: unknown;
}

export interface IssueInput {
  /** `push`, `restore`, `backup-create`, `provider-removal`, ... */
  readonly kind: string;
  readonly actor: Actor;
  /** Defaults to `actor.clientId`. Required for the MCP channel. */
  readonly clientId?: string;
  /** Defaults to `actor.grantId`. Required for the MCP channel. */
  readonly grantId?: string;
  /** Plain data. Never a client, never a secret. */
  readonly payload: unknown;
  readonly ttlMs?: number;
  /** Present for kinds whose apply is a job; absent for inline applies. */
  readonly job?: ConfirmationJobSpec;
}

export interface Issued {
  /** 32 random bytes, base64url. Shown to the planner once; only its sha256 is stored. */
  readonly confirmationId: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
}

export interface ConsumeInput {
  /** The raw confirmation id. */
  readonly id: string;
  readonly kind: string;
  readonly actor: Actor;
  /** Defaults to `actor.clientId`. */
  readonly clientId?: string;
  /** Defaults to `actor.grantId`. */
  readonly grantId?: string;
  /**
   * Idempotent start (the old restore `start(id)`): when the confirmation is
   * gone but a job of this kind with this id already exists and belongs to the
   * same actor, return that job with `created: false` instead of `not_found`.
   * A *failed* apply never creates a job, so retrying it still answers
   * `not_found`.
   */
  readonly replayExisting?: JobKind;
}

export interface ConsumedConfirmation {
  readonly kind: string;
  readonly payload: JsonValue;
  readonly payloadHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** Why a consume failed. For audit and tests only; never shown to a user. */
export type ConsumeDetail =
  | "malformed"
  | "missing"
  | "expired"
  | "kind_mismatch"
  | "not_owner"
  | "corrupt"
  | "active_job"
  | "capacity"
  | "insert_ignored";

export type ConsumeOutcome =
  | {
      readonly ok: true;
      /** `false` only for an idempotent replay of an already-started job. */
      readonly created: boolean;
      readonly confirmation: ConsumedConfirmation;
      /** `null` for kinds that apply inline (no job). */
      readonly job: Job | null;
    }
  | {
      readonly ok: false;
      /**
       * The uniform public verdict. `not_found` covers unknown, expired, wrong
       * kind, wrong user, wrong client and wrong grant identically.
       */
      readonly reason: "not_found" | "conflict";
      readonly detail: ConsumeDetail;
      readonly activeJobId?: string;
    };

interface ConfirmationRow extends SqlRow {
  id_hash: string;
  kind: string;
  actor_key: string;
  channel: string;
  client_id: string | null;
  grant_id: string | null;
  payload_json: string;
  payload_hash: string;
  job_kind: string | null;
  job_profile: string | null;
  job_target_env: string | null;
  job_meta_json: string | null;
  created_at: number;
  expires_at: number;
}

function fail(
  reason: "not_found" | "conflict",
  detail: ConsumeDetail,
  activeJobId?: string,
): ConsumeOutcome {
  return activeJobId === undefined
    ? { ok: false, reason, detail }
    : { ok: false, reason, detail, activeJobId };
}

export class ConfirmationStore {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #random: RandomSource;

  constructor(sql: SqlStore, options: RuntimeStoreOptions = {}) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? defaultRandom;
  }

  /**
   * Issue a confirmation. Sweeps expired rows first (so the per-principal cap
   * counts only live ones), then refuses with `conflict` at the cap.
   */
  issue(input: IssueInput): Issued {
    if (!KIND.test(input.kind))
      throw new StoreLimitError("Malformed confirmation kind.");
    const ttl = input.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_CONFIRMATION_TTL_MS)
      throw new StoreLimitError("A confirmation TTL is 1 ms to 1 hour.");
    const clientId = input.clientId ?? input.actor.clientId ?? null;
    const grantId = input.grantId ?? input.actor.grantId ?? null;
    if (input.actor.channel === "mcp") {
      if (clientId === null || grantId === null)
        throw new StoreLimitError(
          "An MCP confirmation must be bound to a client and a grant.",
        );
    } else if (clientId !== null || grantId !== null) {
      throw new StoreLimitError(
        "A dashboard confirmation cannot carry a client or grant.",
      );
    }
    const key = actorKey(input.actor);
    const payload = encodeJson(
      input.payload,
      "Confirmation payload",
      ROW_LIMITS.payloadBytes,
    );
    // Validated here so the INSERT inside consume cannot fail on a bad target.
    let jobMeta: string | null = null;
    if (input.job !== undefined) {
      assertJobTarget(input.job.kind, input.job.profile, input.job.targetEnvId);
      if (input.job.meta !== undefined)
        jobMeta = encodeJson(
          input.job.meta,
          "Job metadata",
          ROW_LIMITS.payloadBytes,
        );
    }
    const confirmationId = randomBase64Url(32, this.#random);
    const now = this.#now();
    const expiresAt = now + ttl;
    const stored = this.#sql.transactionSync((): boolean => {
      this.#sql.exec("DELETE FROM confirmations WHERE expires_at <= ?", now);
      const [count] = this.#sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM confirmations WHERE actor_key = ?",
          key,
        )
        .toArray();
      if (
        count !== undefined &&
        int(count.n) >= MAX_CONFIRMATIONS_PER_PRINCIPAL
      )
        return false;
      this.#sql.exec(
        `INSERT INTO confirmations
           (id_hash, kind, actor_key, channel, client_id, grant_id, payload_json, payload_hash,
            job_kind, job_profile, job_target_env, job_meta_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sha256Hex(confirmationId),
        input.kind,
        key,
        input.actor.channel,
        clientId,
        grantId,
        payload,
        sha256Hex(payload),
        input.job?.kind ?? null,
        input.job?.profile ?? null,
        input.job?.targetEnvId ?? null,
        jobMeta,
        now,
        expiresAt,
      );
      return true;
    });
    if (!stored)
      throw new CliError(
        "conflict",
        "Too many pending confirmations. Wait for older plans to expire.",
      );
    return { confirmationId, expiresAt };
  }

  /**
   * Consume a confirmation (and start its job). See the module comment: one
   * transaction, a callback that never throws, the row burned on every path.
   */
  consume(input: ConsumeInput): ConsumeOutcome {
    if (!CONFIRMATION_ID.test(input.id)) return fail("not_found", "malformed");
    const hash = sha256Hex(input.id);
    const owner = ownerOf(input.actor, input.clientId, input.grantId);
    const now = this.#now();
    return this.#sql.transactionSync((): ConsumeOutcome => {
      const [row] = this.#sql
        .exec<ConfirmationRow>(
          "SELECT * FROM confirmations WHERE id_hash = ?",
          hash,
        )
        .toArray();
      if (row === undefined) {
        if (input.replayExisting !== undefined) {
          const [existing] = this.#sql
            .exec<JobRow>("SELECT * FROM jobs WHERE id = ?", input.id)
            .toArray();
          const job = existing === undefined ? undefined : rowToJob(existing);
          if (job?.kind === input.replayExisting && jobOwnedBy(job, owner))
            return {
              ok: true,
              created: false,
              confirmation: {
                kind: input.kind,
                payload: job.input,
                payloadHash: sha256Hex(canonicalJson(job.input)),
                createdAt: job.createdAt,
                expiresAt: job.createdAt,
              },
              job,
            };
        }
        return fail("not_found", "missing");
      }
      // Burn it: committed on every path below, success or failure.
      this.#sql.exec("DELETE FROM confirmations WHERE id_hash = ?", hash);
      if (int(row.expires_at) <= now) return fail("not_found", "expired");
      if (row.kind !== input.kind) return fail("not_found", "kind_mismatch");
      if (
        row.actor_key !== owner.actorKey ||
        row.channel !== owner.channel ||
        !sameOptional(row.client_id, owner.clientId) ||
        !sameOptional(row.grant_id, owner.grantId)
      )
        return fail("not_found", "not_owner");
      const confirmation: ConsumedConfirmation = {
        kind: row.kind,
        payload: decodeJson(row.payload_json) ?? null,
        payloadHash: row.payload_hash,
        createdAt: int(row.created_at),
        expiresAt: int(row.expires_at),
      };
      if (row.job_kind === null)
        return { ok: true, created: true, confirmation, job: null };
      if (
        !isJobKind(row.job_kind) ||
        row.job_profile === null ||
        row.job_target_env === null
      )
        return fail("not_found", "corrupt");
      const kind = row.job_kind;
      const active = findActiveJob(
        this.#sql,
        jobScope(kind),
        row.job_profile,
        row.job_target_env,
      );
      if (active !== undefined)
        return fail("conflict", "active_job", active.id);
      if (countLiveJobs(this.#sql, kind) >= JOB_LIMITS.maxActive[kind])
        return fail("conflict", "capacity");
      const prepared: PreparedJob = {
        id: input.id,
        kind,
        profile: row.job_profile,
        targetEnvId: row.job_target_env,
        actorKey: row.actor_key,
        actorLabel: input.actor.upn ?? input.actor.name ?? null,
        channel: input.actor.channel,
        clientId: row.client_id,
        grantId: row.grant_id,
        inputJson: row.payload_json,
        metaJson: row.job_meta_json,
        workflowId: null,
        message: "",
      };
      const job = insertJobRow(this.#sql, prepared, now);
      if (job === undefined) return fail("conflict", "insert_ignored");
      pruneFinishedJobs(this.#sql, kind);
      return { ok: true, created: true, confirmation, job };
    });
  }

  /** Delete every pending confirmation of one principal (the kill switch). */
  deleteForActor(key: string): number {
    return this.#sql
      .exec(
        "DELETE FROM confirmations WHERE actor_key = ? RETURNING id_hash",
        key,
      )
      .toArray().length;
  }

  /** Pending (unexpired) confirmations of one principal. */
  pendingCount(key: string, now: number = this.#now()): number {
    return int(
      this.#sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM confirmations WHERE actor_key = ? AND expires_at > ?",
          key,
          now,
        )
        .one().n,
    );
  }

  /** Delete expired rows. Expiry is enforced at consume; this only reclaims space. */
  sweepExpired(now: number = this.#now()): number {
    return this.#sql
      .exec(
        "DELETE FROM confirmations WHERE expires_at <= ? RETURNING id_hash",
        now,
      )
      .toArray().length;
  }

  nextSweepAt(): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>(
        "SELECT MIN(expires_at) AS t FROM confirmations",
      )
      .toArray();
    const t = row?.t;
    return t === null || t === undefined ? null : int(t);
  }
}
