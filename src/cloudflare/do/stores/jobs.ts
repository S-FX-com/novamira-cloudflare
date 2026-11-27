// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Durable jobs (DESIGN §6): setup, push, restore and backup creation.
 *
 * ```text
 *   queued ──► running ──► observing ──► succeeded
 *      │          │            │    ╲──► failed
 *      ▼          ▼            ▼     ╲─► needs_verification ──► succeeded | failed
 *    failed   needs_verification
 * ```
 *
 * - **Nothing is ever re-queued.** A `running` job found stale, or orphaned by a
 *   new Durable Object instance, becomes `needs_verification`: the outcome is
 *   unknown and the only way forward is a *read* of the provider, never a
 *   re-send.
 * - **Every write is a compare-and-set** (`UPDATE ... WHERE status ... RETURNING`)
 *   with a typed applied/refused result, never a blind overwrite. A runner whose
 *   job the sweeper already declared `needs_verification` gets `refused` from its
 *   next `recordIntent`/`heartbeat`/`finish` and must stop.
 * - **At-most-once.** `recordIntent` is called BEFORE a mutating provider call and
 *   `recordOperation` right after. Re-entering a step that has an intent but no
 *   operation id answers `needs_verification`: verify with a read, never re-send.
 * - **Concurrency counts `running` only.** A push that is merely `observing`
 *   holds no slot, so four 24-hour pushes cannot starve restores. Caps: setup <= 2,
 *   everything else <= 4 in total.
 * - **The unique partial index is a backstop.** The conflict path everywhere
 *   (enqueue, `ConfirmationStore.consume`) is a plain SELECT over
 *   {@link JOB_ACTIVE_PREDICATE_V2}; the index only fires if a code path skipped it.
 *
 * Everything is synchronous. There is no `await` anywhere in this module, and no
 * public method opens a transaction inside another store's transaction.
 */

import {
  actorKey,
  sameOptional,
  type Actor,
  type ActorChannel,
} from "../../actor.js";
import { JOB_ACTIVE_PREDICATE_V2 } from "../migrations/002-runtime.js";
import type { SqlRow, SqlStore } from "../sql.js";
import {
  decodeJson,
  earliest,
  encodeJson,
  encodeRedactedJson,
  int,
  randomHex,
  ROW_LIMITS,
  safeMessage,
  StoreLimitError,
  type Clock,
  type JsonValue,
  type RandomSource,
  type RuntimeStoreOptions,
  defaultRandom,
} from "./runtime-util.js";

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

export const JOB_KINDS = ["setup", "push", "restore", "backup-create"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const JOB_STATUSES = [
  "queued",
  "running",
  "observing",
  "succeeded",
  "failed",
  "needs_verification",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * What conflicts with what. Restore and backup creation share one scope (the old
 * restore service kept one `[profile, env]` active set for both); push and setup
 * each have their own.
 */
export type JobScope = "setup" | "push" | "restore";

export type JobPool = "setup" | "others";

export interface JobCaps {
  /** Concurrent `running` setup jobs. */
  readonly setup: number;
  /** Concurrent `running` push + restore + backup jobs, in total. */
  readonly others: number;
}

export const DEFAULT_JOB_CAPS: JobCaps = { setup: 2, others: 4 };

export const JOB_LIMITS = {
  maxEventsPerJob: 256,
  /** Finished (terminal, non-blocking) jobs kept per kind. */
  retainFinishedPerKind: 32,
  /** Live (queued/running/observing) jobs per kind before `capacity`. */
  maxActive: { setup: 32, push: 100, restore: 100, "backup-create": 100 },
  /** A `running` job without a heartbeat for this long is interrupted. */
  heartbeatTtlMs: 120_000,
  /** A job still `queued` after this long never started; nothing was sent. */
  queuedTtlMs: 30 * 60_000,
  /** First recheck of a `needs_verification` job that has an operation id. */
  verifyFirstMs: 60_000,
  verifyMaxMs: 10 * 60_000,
  /** After this the platform stops rechecking a `needs_verification` job. */
  verifyWindowMs: 7 * 24 * 60 * 60_000,
  observeMaxMs: 60_000,
  /** Lease a poll claim holds so two pollers never poll one job. */
  pollLeaseMs: 60_000,
} as const;

export function isJobKind(value: unknown): value is JobKind {
  return JOB_KINDS.includes(value as JobKind);
}

export function jobScope(kind: JobKind): JobScope {
  if (kind === "setup") return "setup";
  if (kind === "push") return "push";
  return "restore";
}

export function jobPool(kind: JobKind): JobPool {
  return kind === "setup" ? "setup" : "others";
}

const TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  queued: ["running", "failed"],
  running: ["observing", "succeeded", "failed", "needs_verification"],
  observing: ["succeeded", "failed", "needs_verification"],
  needs_verification: ["succeeded", "failed"],
  succeeded: [],
  failed: [],
};

/** The status machine as data, for tests and for callers that want to pre-check. */
export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Delay before the next provider poll of an `observing` job: 5 s, 10 s, 20 s,
 * 40 s, then 60 s. Read-only polls only; never a re-send.
 */
export function observeDelayMs(pollCount: number): number {
  return Math.min(JOB_LIMITS.observeMaxMs, 5000 * 2 ** Math.min(pollCount, 10));
}

/** Delay before the next recheck of a `needs_verification` job: 60 s doubling to 10 min. */
export function verifyDelayMs(pollCount: number): number {
  return Math.min(
    JOB_LIMITS.verifyMaxMs,
    JOB_LIMITS.verifyFirstMs * 2 ** Math.min(pollCount, 10),
  );
}

/* -------------------------------------------------------------------------- */
/* Rows                                                                        */
/* -------------------------------------------------------------------------- */

export interface Job {
  readonly id: string;
  readonly kind: JobKind;
  readonly scope: JobScope;
  readonly status: JobStatus;
  readonly profile: string;
  readonly targetEnvId: string;
  readonly actorKey: string;
  readonly actorLabel: string | null;
  readonly channel: ActorChannel;
  readonly clientId: string | null;
  readonly grantId: string | null;
  /** The plan or request the job was created from. */
  readonly input: JsonValue;
  /** Display metadata (push names and URLs, and the like). */
  readonly meta: JsonValue | null;
  /** Resumable observer state (redacted before it was written). */
  readonly state: JsonValue | null;
  /** Terminal outcome (`{ code, message }` for failures; never `details`). */
  readonly result: JsonValue | null;
  readonly message: string;
  readonly operationId: string | null;
  readonly workflowId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly heartbeatAt: number | null;
  readonly deadlineAt: number | null;
  readonly nextPollAt: number | null;
  readonly pollCount: number;
}

export interface JobEvent {
  readonly id: number;
  readonly at: number;
  readonly level: JobEventLevel;
  readonly message: string;
}

export type JobEventLevel = "info" | "ok" | "warn" | "error";

export interface JobRow extends SqlRow {
  id: string;
  kind: string;
  scope: string;
  status: string;
  profile: string;
  target_env_id: string;
  actor_key: string;
  actor_label: string | null;
  channel: string;
  client_id: string | null;
  grant_id: string | null;
  input_json: string;
  meta_json: string | null;
  state_json: string | null;
  result_json: string | null;
  message: string;
  operation_id: string | null;
  workflow_id: string | null;
  run_token: string | null;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  heartbeat_at: number | null;
  deadline_at: number | null;
  next_poll_at: number | null;
  poll_count: number;
}

function nullableInt(value: number | null): number | null {
  return value === null ? null : int(value);
}

export function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    kind: row.kind as JobKind,
    scope: row.scope as JobScope,
    status: row.status as JobStatus,
    profile: row.profile,
    targetEnvId: row.target_env_id,
    actorKey: row.actor_key,
    actorLabel: row.actor_label,
    channel: row.channel as ActorChannel,
    clientId: row.client_id,
    grantId: row.grant_id,
    input: decodeJson(row.input_json) ?? null,
    meta: decodeJson(row.meta_json),
    state: decodeJson(row.state_json),
    result: decodeJson(row.result_json),
    message: row.message,
    operationId: row.operation_id,
    workflowId: row.workflow_id,
    createdAt: int(row.created_at),
    updatedAt: int(row.updated_at),
    startedAt: nullableInt(row.started_at),
    finishedAt: nullableInt(row.finished_at),
    heartbeatAt: nullableInt(row.heartbeat_at),
    deadlineAt: nullableInt(row.deadline_at),
    nextPollAt: nullableInt(row.next_poll_at),
    pollCount: int(row.poll_count),
  };
}

/* -------------------------------------------------------------------------- */
/* Insert and conflict primitives (shared with ConfirmationStore.consume)      */
/* -------------------------------------------------------------------------- */

const JOB_ID = /^[A-Za-z0-9_-]{8,128}$/u;

/** A job row that has been validated and is ready for {@link insertJobRow}. */
export interface PreparedJob {
  readonly id: string;
  readonly kind: JobKind;
  readonly profile: string;
  readonly targetEnvId: string;
  readonly actorKey: string;
  readonly actorLabel: string | null;
  readonly channel: ActorChannel;
  readonly clientId: string | null;
  readonly grantId: string | null;
  readonly inputJson: string;
  readonly metaJson: string | null;
  readonly workflowId: string | null;
  readonly message: string;
}

export interface JobSeed {
  /** Defaults to a random id. A confirmed job uses its confirmation id. */
  readonly id?: string;
  readonly kind: JobKind;
  readonly profile: string;
  /** Every job has a target environment; it scopes the active-job conflict. */
  readonly targetEnvId: string;
  readonly actor: Actor;
  readonly input: unknown;
  readonly meta?: unknown;
  readonly workflowId?: string;
  readonly message?: string;
}

/**
 * Validate the fields the active-job guard keys on. Throws (a programming
 * error, caught at `issue`/`enqueue` time) so that the INSERT in `consume`
 * can never fail on a NOT NULL or a malformed target.
 */
export function assertJobTarget(
  kind: string,
  profile: string,
  targetEnvId: string,
): asserts kind is JobKind {
  if (!isJobKind(kind)) throw new StoreLimitError("Unknown job kind.");
  for (const [label, value] of [
    ["profile", profile],
    ["target environment", targetEnvId],
  ] as const)
    if (value.trim() === "" || value.length > 256)
      throw new StoreLimitError(
        `A job needs a ${label} of 1 to 256 characters.`,
      );
}

export function prepareJob(
  seed: JobSeed,
  random: RandomSource = defaultRandom,
): PreparedJob {
  assertJobTarget(seed.kind, seed.profile, seed.targetEnvId);
  const id = seed.id ?? randomHex(16, random);
  if (!JOB_ID.test(id)) throw new StoreLimitError("Malformed job id.");
  return {
    id,
    kind: seed.kind,
    profile: seed.profile,
    targetEnvId: seed.targetEnvId,
    actorKey: actorKey(seed.actor),
    actorLabel: seed.actor.upn ?? seed.actor.name ?? null,
    channel: seed.actor.channel,
    clientId: seed.actor.clientId ?? null,
    grantId: seed.actor.grantId ?? null,
    inputJson: encodeJson(seed.input, "Job input", ROW_LIMITS.payloadBytes),
    metaJson:
      seed.meta === undefined
        ? null
        : encodeJson(seed.meta, "Job metadata", ROW_LIMITS.payloadBytes),
    workflowId: seed.workflowId ?? null,
    message: seed.message === undefined ? "" : safeMessage(seed.message),
  };
}

/**
 * Insert a `queued` job. `INSERT OR IGNORE ... RETURNING` so that it can never
 * throw: an ignored row (an id or index collision that the preceding SELECT
 * should have made impossible) returns `undefined` and the caller reports a
 * conflict. Synchronous, no transaction of its own: call it inside one.
 */
export function insertJobRow(
  sql: SqlStore,
  job: PreparedJob,
  now: number,
): Job | undefined {
  const [row] = sql
    .exec<JobRow>(
      `INSERT OR IGNORE INTO jobs
         (id, kind, scope, status, profile, target_env_id, actor_key, actor_label, channel, client_id, grant_id,
          input_json, meta_json, message, workflow_id, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      job.id,
      job.kind,
      jobScope(job.kind),
      job.profile,
      job.targetEnvId,
      job.actorKey,
      job.actorLabel,
      job.channel,
      job.clientId,
      job.grantId,
      job.inputJson,
      job.metaJson,
      job.message,
      job.workflowId,
      now,
      now,
    )
    .toArray();
  return row === undefined ? undefined : rowToJob(row);
}

/**
 * The job (if any) currently holding `(scope, profile, target)`. A plain SELECT
 * over the same predicate the unique index was built from.
 */
export function findActiveJob(
  sql: SqlStore,
  scope: JobScope,
  profile: string,
  targetEnvId: string,
): { readonly id: string; readonly status: JobStatus } | undefined {
  const [row] = sql
    .exec<{ id: string; status: string }>(
      `SELECT id, status FROM jobs
       WHERE scope = ? AND profile = ? AND target_env_id = ? AND ${JOB_ACTIVE_PREDICATE_V2}
       ORDER BY created_at, rowid LIMIT 1`,
      scope,
      profile,
      targetEnvId,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { id: row.id, status: row.status as JobStatus };
}

/** Live (queued/running/observing) jobs of one kind. */
export function countLiveJobs(sql: SqlStore, kind: JobKind): number {
  return int(
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM jobs WHERE kind = ? AND status IN ('queued', 'running', 'observing')",
        kind,
      )
      .one().n,
  );
}

const PRUNABLE = `kind = ? AND NOT ${JOB_ACTIVE_PREDICATE_V2} AND status IN ('succeeded', 'failed', 'needs_verification')`;

/**
 * Keep the newest `retain` finished jobs of a kind and delete the rest, with
 * their events and steps (explicitly: no cascade). **Never** deletes a row the
 * active predicate matches, so an unconfirmed push (the replay guard) cannot be
 * evicted by traffic. Uses subqueries, not id lists (100 bound-parameter cap).
 */
export function pruneFinishedJobs(
  sql: SqlStore,
  kind: JobKind,
  retain: number = JOB_LIMITS.retainFinishedPerKind,
): void {
  const doomed = `SELECT id FROM jobs WHERE ${PRUNABLE} AND id NOT IN (
    SELECT id FROM jobs WHERE ${PRUNABLE}
    ORDER BY COALESCE(finished_at, updated_at) DESC, rowid DESC LIMIT ?)`;
  sql.exec(
    `DELETE FROM job_events WHERE job_id IN (${doomed})`,
    kind,
    kind,
    retain,
  );
  sql.exec(
    `DELETE FROM job_steps WHERE job_id IN (${doomed})`,
    kind,
    kind,
    retain,
  );
  sql.exec(`DELETE FROM jobs WHERE id IN (${doomed})`, kind, kind, retain);
}

/* -------------------------------------------------------------------------- */
/* Result types                                                                */
/* -------------------------------------------------------------------------- */

export type EnqueueResult =
  | { readonly ok: true; readonly created: boolean; readonly job: Job }
  | {
      readonly ok: false;
      readonly reason: "conflict" | "capacity";
      readonly activeJobId?: string;
    };

export type Transition =
  | { readonly applied: true; readonly job: Job }
  | {
      readonly applied: false;
      readonly reason:
        "not_running" | "not_observing" | "not_found" | "not_unverified";
    };

export type IntentResult =
  | { readonly state: "proceed" }
  | { readonly state: "already_dispatched"; readonly operationId: string }
  | {
      readonly state: "needs_verification";
      readonly reason: "intent_without_operation" | "digest_mismatch";
    }
  | { readonly state: "refused"; readonly reason: "not_running" };

export type OperationRecord =
  | { readonly applied: true }
  | {
      readonly applied: false;
      readonly reason: "no_intent" | "operation_already_recorded";
    };

export interface SweepResult {
  /** `running` jobs with no heartbeat, now `needs_verification`. */
  readonly interrupted: readonly string[];
  /** `observing` jobs past their deadline, now `needs_verification`. */
  readonly expired: readonly string[];
  /** `queued` jobs that never started, now `failed`. */
  readonly neverStarted: readonly string[];
}

export interface JobStoreOptions extends RuntimeStoreOptions {
  /**
   * Identifies this Durable Object instance. `running` rows carrying another
   * token belong to a dead instance. Defaults to a random value.
   */
  readonly ownerToken?: string;
  readonly caps?: JobCaps;
  readonly heartbeatTtlMs?: number;
  readonly queuedTtlMs?: number;
  readonly retainFinishedPerKind?: number;
}

export interface JobFilter {
  readonly kind?: JobKind;
  readonly status?: readonly JobStatus[];
  readonly profile?: string;
  readonly limit?: number;
}

const INTERRUPTED_MESSAGE =
  "This job stopped before it finished. Its outcome is unconfirmed and nothing was re-sent. Check your hosting account before starting it again.";

/* -------------------------------------------------------------------------- */
/* The store                                                                   */
/* -------------------------------------------------------------------------- */

export class JobStore {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #random: RandomSource;
  readonly #owner: string;
  readonly #caps: JobCaps;
  readonly #heartbeatTtl: number;
  readonly #queuedTtl: number;
  readonly #retain: number;

  constructor(sql: SqlStore, options: JobStoreOptions = {}) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? defaultRandom;
    this.#owner = options.ownerToken ?? randomHex(16, this.#random);
    this.#caps = options.caps ?? DEFAULT_JOB_CAPS;
    this.#heartbeatTtl = options.heartbeatTtlMs ?? JOB_LIMITS.heartbeatTtlMs;
    this.#queuedTtl = options.queuedTtlMs ?? JOB_LIMITS.queuedTtlMs;
    this.#retain =
      options.retainFinishedPerKind ?? JOB_LIMITS.retainFinishedPerKind;
  }

  /** This instance's token; exposed for tests and diagnostics. */
  get ownerToken(): string {
    return this.#owner;
  }

  /* ---- reads ---------------------------------------------------------- */

  get(id: string): Job | undefined {
    const [row] = this.#sql
      .exec<JobRow>("SELECT * FROM jobs WHERE id = ?", id)
      .toArray();
    return row === undefined ? undefined : rowToJob(row);
  }

  list(filter: JobFilter = {}): Job[] {
    const where: string[] = [];
    const bindings: (string | number)[] = [];
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      bindings.push(filter.kind);
    }
    if (filter.profile !== undefined) {
      where.push("profile = ?");
      bindings.push(filter.profile);
    }
    if (filter.status !== undefined && filter.status.length > 0) {
      where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
      bindings.push(...filter.status);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));
    return this.#sql
      .exec<JobRow>(
        `SELECT * FROM jobs ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        ...bindings,
        limit,
      )
      .toArray()
      .map(rowToJob);
  }

  /** The most recently created job of a scope for one target, whatever its status. */
  latestForTarget(
    scope: JobScope,
    profile: string,
    targetEnvId: string,
  ): Job | undefined {
    const [row] = this.#sql
      .exec<JobRow>(
        `SELECT * FROM jobs WHERE scope = ? AND profile = ? AND target_env_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        scope,
        profile,
        targetEnvId,
      )
      .toArray();
    return row === undefined ? undefined : rowToJob(row);
  }

  /** The active-conflict query: the job holding `(scope, profile, target)`, if any. */
  findActive(
    scope: JobScope,
    profile: string,
    targetEnvId: string,
  ): Job | undefined {
    const active = findActiveJob(this.#sql, scope, profile, targetEnvId);
    return active === undefined ? undefined : this.get(active.id);
  }

  /** Whether a job of this kind has been dispatched (any step has an intent). */
  hasDispatched(jobId: string): boolean {
    return (
      this.#sql
        .exec("SELECT 1 AS x FROM job_steps WHERE job_id = ? LIMIT 1", jobId)
        .toArray().length > 0
    );
  }

  events(jobId: string, afterId = 0): JobEvent[] {
    return this.#sql
      .exec<{ id: number; at: number; level: string; message: string }>(
        "SELECT id, at, level, message FROM job_events WHERE job_id = ? AND id > ? ORDER BY id",
        jobId,
        afterId,
      )
      .toArray()
      .map((row) => ({
        id: int(row.id),
        at: int(row.at),
        level: row.level as JobEventLevel,
        message: row.message,
      }));
  }

  /* ---- create --------------------------------------------------------- */

  /**
   * Create a `queued` job. With `onActive: "return-existing"` (setup's double-
   * click guard) a second request for a busy target returns the job that holds
   * it with `created: false`; otherwise that is a `conflict`.
   */
  enqueue(
    seed: JobSeed,
    options: { readonly onActive?: "conflict" | "return-existing" } = {},
  ): EnqueueResult {
    const prepared = prepareJob(seed, this.#random);
    const now = this.#now();
    return this.#sql.transactionSync((): EnqueueResult => {
      const active = findActiveJob(
        this.#sql,
        jobScope(prepared.kind),
        prepared.profile,
        prepared.targetEnvId,
      );
      if (active !== undefined) {
        const existing = this.get(active.id);
        if (options.onActive === "return-existing" && existing !== undefined)
          return { ok: true, created: false, job: existing };
        return { ok: false, reason: "conflict", activeJobId: active.id };
      }
      if (
        countLiveJobs(this.#sql, prepared.kind) >=
        JOB_LIMITS.maxActive[prepared.kind]
      )
        return { ok: false, reason: "capacity" };
      const job = insertJobRow(this.#sql, prepared, now);
      if (job === undefined) return { ok: false, reason: "conflict" };
      pruneFinishedJobs(this.#sql, prepared.kind, this.#retain);
      return { ok: true, created: true, job };
    });
  }

  /* ---- claim ---------------------------------------------------------- */

  /** Claim one specific `queued` job. `undefined` when it is not `queued`. */
  claim(id: string): Job | undefined {
    const now = this.#now();
    const [row] = this.#sql
      .exec<JobRow>(
        `UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, ?), heartbeat_at = ?,
           updated_at = ?, run_token = ?
         WHERE id = ? AND status = 'queued' RETURNING *`,
        now,
        now,
        now,
        this.#owner,
        id,
      )
      .toArray();
    return row === undefined ? undefined : rowToJob(row);
  }

  /**
   * Claim up to `limit` queued jobs, oldest first, respecting the per-pool caps
   * on jobs that are currently `running`. One transaction: no job is claimed
   * twice, and a cap can never be overshot by a racing claim.
   */
  claimNextBatch(limit: number, caps: JobCaps = this.#caps): Job[] {
    if (limit <= 0) return [];
    const now = this.#now();
    return this.#sql.transactionSync((): Job[] => {
      const running = this.#runningByPool();
      const claimed: Job[] = [];
      const candidates = this.#sql
        .exec<{ id: string; kind: string }>(
          "SELECT id, kind FROM jobs WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 500",
        )
        .toArray();
      for (const candidate of candidates) {
        if (claimed.length >= limit) break;
        const pool = jobPool(candidate.kind as JobKind);
        if (running[pool] >= caps[pool]) continue;
        const [row] = this.#sql
          .exec<JobRow>(
            `UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, ?), heartbeat_at = ?,
               updated_at = ?, run_token = ?
             WHERE id = ? AND status = 'queued' RETURNING *`,
            now,
            now,
            now,
            this.#owner,
            candidate.id,
          )
          .toArray();
        if (row === undefined) continue;
        running[pool] += 1;
        claimed.push(rowToJob(row));
      }
      return claimed;
    });
  }

  #runningByPool(): Record<JobPool, number> {
    const counts: Record<JobPool, number> = { setup: 0, others: 0 };
    for (const row of this.#sql
      .exec<{ kind: string; n: number }>(
        "SELECT kind, COUNT(*) AS n FROM jobs WHERE status = 'running' GROUP BY kind",
      )
      .toArray())
      counts[jobPool(row.kind as JobKind)] += int(row.n);
    return counts;
  }

  /** Whether any queued job could be claimed right now under `caps`. */
  hasClaimable(caps: JobCaps = this.#caps): boolean {
    const running = this.#runningByPool();
    for (const row of this.#sql
      .exec<{ kind: string }>(
        "SELECT DISTINCT kind FROM jobs WHERE status = 'queued'",
      )
      .toArray()) {
      const pool = jobPool(row.kind as JobKind);
      if (running[pool] < caps[pool]) return true;
    }
    return false;
  }

  /* ---- liveness ------------------------------------------------------- */

  /** Refresh one job's heartbeat. `false` means it is no longer ours: stop. */
  heartbeat(id: string): boolean {
    return (
      this.#sql
        .exec(
          "UPDATE jobs SET heartbeat_at = ? WHERE id = ? AND status = 'running' AND run_token = ? RETURNING id",
          this.#now(),
          id,
          this.#owner,
        )
        .toArray().length > 0
    );
  }

  /** Refresh every `running` job this instance owns; returns their ids. */
  heartbeatOwned(): string[] {
    return this.#sql
      .exec<{ id: string }>(
        "UPDATE jobs SET heartbeat_at = ? WHERE status = 'running' AND run_token = ? RETURNING id",
        this.#now(),
        this.#owner,
      )
      .toArray()
      .map((row) => row.id);
  }

  /**
   * At Durable Object construction: every `running` row that does not carry this
   * instance's token belongs to an instance that no longer exists. It becomes
   * `needs_verification`; nothing is replayed. Returns the ids.
   */
  interruptOrphans(): string[] {
    const now = this.#now();
    return this.#sql.transactionSync((): string[] => {
      const rows = this.#sql
        .exec<{ id: string }>(
          `UPDATE jobs SET status = 'needs_verification', message = ?, run_token = NULL, heartbeat_at = NULL,
             next_poll_at = CASE WHEN operation_id IS NOT NULL THEN ? ELSE NULL END, updated_at = ?
           WHERE status = 'running' AND (run_token IS NULL OR run_token <> ?) RETURNING id`,
          INTERRUPTED_MESSAGE,
          now + JOB_LIMITS.verifyFirstMs,
          now,
          this.#owner,
        )
        .toArray();
      for (const row of rows)
        this.#insertEvent(row.id, "warn", INTERRUPTED_MESSAGE, now);
      return rows.map((row) => row.id);
    });
  }

  /* ---- at-most-once intents ------------------------------------------- */

  /**
   * Call this BEFORE every mutating provider call. Only `proceed` permits the
   * call. Re-entering a step that already has an intent never proceeds: with an
   * operation id it answers `already_dispatched` (observe it, do not re-send);
   * without one — or with a different request digest — the job becomes
   * `needs_verification` and the caller must verify by a read.
   */
  recordIntent(
    jobId: string,
    stepId: string,
    requestDigest: string,
  ): IntentResult {
    if (stepId === "" || stepId.length > 128 || requestDigest === "")
      throw new StoreLimitError("A step needs an id and a request digest.");
    const now = this.#now();
    return this.#sql.transactionSync((): IntentResult => {
      const [job] = this.#sql
        .exec<{ status: string; run_token: string | null }>(
          "SELECT status, run_token FROM jobs WHERE id = ?",
          jobId,
        )
        .toArray();
      if (job?.status !== "running" || job.run_token !== this.#owner)
        return { state: "refused", reason: "not_running" };
      const [step] = this.#sql
        .exec<{ request_digest: string; operation_id: string | null }>(
          "SELECT request_digest, operation_id FROM job_steps WHERE job_id = ? AND step_id = ?",
          jobId,
          stepId,
        )
        .toArray();
      if (step === undefined) {
        this.#sql.exec(
          "INSERT INTO job_steps (job_id, step_id, request_digest, intent_at) VALUES (?, ?, ?, ?)",
          jobId,
          stepId,
          requestDigest,
          now,
        );
        return { state: "proceed" };
      }
      if (step.request_digest !== requestDigest) {
        this.#markUnverified(
          jobId,
          now,
          `Step "${stepId}" was re-entered with a different request. Nothing was re-sent.`,
        );
        return { state: "needs_verification", reason: "digest_mismatch" };
      }
      if (step.operation_id !== null)
        return { state: "already_dispatched", operationId: step.operation_id };
      this.#markUnverified(
        jobId,
        now,
        `Step "${stepId}" was sent but its operation was never recorded. Nothing was re-sent.`,
      );
      return {
        state: "needs_verification",
        reason: "intent_without_operation",
      };
    });
  }

  /**
   * Record the operation id the provider returned. Allowed while the job is
   * `running`, `observing` or already `needs_verification`: this is *evidence*,
   * and a sweeper that declared the job unverified must not make a late answer
   * unrecordable. Also stores it on the job and schedules a recheck for an
   * unverified job that had none.
   */
  recordOperation(
    jobId: string,
    stepId: string,
    operationId: string,
  ): OperationRecord {
    if (operationId === "" || operationId.length > 512)
      throw new StoreLimitError("An operation id is 1 to 512 characters.");
    const now = this.#now();
    return this.#sql.transactionSync((): OperationRecord => {
      const [updated] = this.#sql
        .exec(
          "UPDATE job_steps SET operation_id = ?, operation_at = ? WHERE job_id = ? AND step_id = ? AND operation_id IS NULL RETURNING step_id",
          operationId,
          now,
          jobId,
          stepId,
        )
        .toArray();
      if (updated === undefined) {
        const [step] = this.#sql
          .exec<{ operation_id: string | null }>(
            "SELECT operation_id FROM job_steps WHERE job_id = ? AND step_id = ?",
            jobId,
            stepId,
          )
          .toArray();
        if (step === undefined) return { applied: false, reason: "no_intent" };
        return step.operation_id === operationId
          ? { applied: true }
          : { applied: false, reason: "operation_already_recorded" };
      }
      this.#sql.exec(
        `UPDATE jobs SET operation_id = ?, updated_at = ?,
           next_poll_at = CASE WHEN status = 'needs_verification' AND next_poll_at IS NULL THEN ? ELSE next_poll_at END
         WHERE id = ?`,
        operationId,
        now,
        now + JOB_LIMITS.verifyFirstMs,
        jobId,
      );
      return { applied: true };
    });
  }

  /* ---- observing ------------------------------------------------------ */

  /**
   * `running -> observing`: the dispatch happened and an operation id exists;
   * from now on the scheduler polls (read-only) at `next_poll_at` until
   * `deadlineAt`. Frees the concurrency slot.
   */
  beginObserving(
    jobId: string,
    options: {
      /** Absolute deadline (the 24 h push wait). */
      readonly deadlineAt: number;
      readonly firstPollAt?: number;
      readonly state?: unknown;
      readonly message?: string;
    },
  ): Transition {
    const now = this.#now();
    const state =
      options.state === undefined
        ? null
        : encodeRedactedJson(
            options.state,
            "Observer state",
            ROW_LIMITS.stateBytes,
          );
    return this.#sql.transactionSync((): Transition => {
      const [row] = this.#sql
        .exec<JobRow>(
          `UPDATE jobs SET status = 'observing', deadline_at = ?, next_poll_at = ?, poll_count = 0,
             state_json = COALESCE(?, state_json), message = COALESCE(?, message),
             updated_at = ?, heartbeat_at = NULL, run_token = NULL
           WHERE id = ? AND status = 'running' AND run_token = ? RETURNING *`,
          options.deadlineAt,
          options.firstPollAt ?? now + observeDelayMs(0),
          state,
          options.message === undefined ? null : safeMessage(options.message),
          now,
          jobId,
          this.#owner,
        )
        .toArray();
      return row === undefined
        ? { applied: false, reason: "not_running" }
        : { applied: true, job: rowToJob(row) };
    });
  }

  /**
   * Claim the polls that are due: `observing` jobs, and `needs_verification`
   * jobs that have an operation id and are inside their recheck window. The claim
   * pushes `next_poll_at` out by a lease so two pollers never poll one job; the
   * poller then calls {@link recordPoll}, {@link finish} or
   * {@link resolveVerification}.
   */
  claimDuePolls(
    limit: number,
    leaseMs: number = JOB_LIMITS.pollLeaseMs,
  ): Job[] {
    if (limit <= 0) return [];
    const now = this.#now();
    return this.#sql.transactionSync((): Job[] => {
      const due = this.#sql
        .exec<{ id: string; status: string }>(
          `SELECT id, status FROM jobs
           WHERE next_poll_at IS NOT NULL AND next_poll_at <= ?
             AND (status = 'observing' OR (status = 'needs_verification' AND operation_id IS NOT NULL))
           ORDER BY next_poll_at, rowid LIMIT ?`,
          now,
          limit,
        )
        .toArray();
      const claimed: Job[] = [];
      for (const candidate of due) {
        const [row] = this.#sql
          .exec<JobRow>(
            `UPDATE jobs SET next_poll_at = ?, updated_at = ?
             WHERE id = ? AND status = ? AND next_poll_at IS NOT NULL AND next_poll_at <= ?
             RETURNING *`,
            now + leaseMs,
            now,
            candidate.id,
            candidate.status,
            now,
          )
          .toArray();
        if (row !== undefined) claimed.push(rowToJob(row));
      }
      return claimed;
    });
  }

  /**
   * Record the outcome of one *inconclusive* poll: bump the count, store the
   * observer state and schedule the next poll with backoff. A `needs_verification`
   * job past its recheck window stops being polled (`nextPollAt` becomes `null`).
   */
  recordPoll(
    jobId: string,
    update: {
      readonly state?: unknown;
      readonly message?: string;
      readonly delayMs?: number;
    } = {},
  ): Transition {
    const now = this.#now();
    const state =
      update.state === undefined
        ? null
        : encodeRedactedJson(
            update.state,
            "Observer state",
            ROW_LIMITS.stateBytes,
          );
    return this.#sql.transactionSync((): Transition => {
      const [current] = this.#sql
        .exec<JobRow>(
          "SELECT * FROM jobs WHERE id = ? AND status IN ('observing', 'needs_verification')",
          jobId,
        )
        .toArray();
      if (current === undefined) return { applied: false, reason: "not_found" };
      const polls = int(current.poll_count) + 1;
      const unverified = current.status === "needs_verification";
      const delay =
        update.delayMs ??
        (unverified ? verifyDelayMs(polls) : observeDelayMs(polls));
      const expired =
        unverified &&
        now - int(current.created_at) >= JOB_LIMITS.verifyWindowMs;
      const [row] = this.#sql
        .exec<JobRow>(
          `UPDATE jobs SET poll_count = ?, next_poll_at = ?, state_json = COALESCE(?, state_json),
             message = COALESCE(?, message), updated_at = ?
           WHERE id = ? AND status = ? RETURNING *`,
          polls,
          expired ? null : now + Math.max(1000, delay),
          state,
          update.message === undefined ? null : safeMessage(update.message),
          now,
          jobId,
          current.status,
        )
        .toArray();
      return row === undefined
        ? { applied: false, reason: "not_found" }
        : { applied: true, job: rowToJob(row) };
    });
  }

  /** Persist resumable observer state (redacted, < 1 MB). `false` if the job is not live. */
  saveState(jobId: string, state: unknown): boolean {
    const json = encodeRedactedJson(
      state,
      "Observer state",
      ROW_LIMITS.stateBytes,
    );
    return (
      this.#sql
        .exec(
          `UPDATE jobs SET state_json = ?, updated_at = ?
           WHERE id = ? AND ((status = 'running' AND run_token = ?) OR status IN ('observing', 'needs_verification'))
           RETURNING id`,
          json,
          this.#now(),
          jobId,
          this.#owner,
        )
        .toArray().length > 0
    );
  }

  /** Update the display message of a live job. */
  setMessage(jobId: string, message: string): boolean {
    return (
      this.#sql
        .exec(
          `UPDATE jobs SET message = ?, updated_at = ?
           WHERE id = ? AND status IN ('queued', 'running', 'observing', 'needs_verification') RETURNING id`,
          safeMessage(message),
          this.#now(),
          jobId,
        )
        .toArray().length > 0
    );
  }

  /** Attach the history workflow id and display metadata to a job the runner owns. */
  attachWorkflow(jobId: string, workflowId: string, meta?: unknown): boolean {
    const metaJson =
      meta === undefined
        ? null
        : encodeJson(meta, "Job metadata", ROW_LIMITS.payloadBytes);
    return (
      this.#sql
        .exec(
          `UPDATE jobs SET workflow_id = ?, meta_json = COALESCE(?, meta_json), updated_at = ?
           WHERE id = ? AND status = 'running' AND run_token = ? RETURNING id`,
          workflowId,
          metaJson,
          this.#now(),
          jobId,
          this.#owner,
        )
        .toArray().length > 0
    );
  }

  /* ---- finishing ------------------------------------------------------ */

  /**
   * End a job: `succeeded`, `failed`, or `needs_verification` (an outcome the
   * runner could not confirm). From `running` (this instance's own job) or
   * `observing`. Refused for anything else, in particular for a job the sweeper
   * already declared unverified.
   */
  finish(
    jobId: string,
    outcome: {
      readonly status: "succeeded" | "failed" | "needs_verification";
      readonly message: string;
      /** Stored redacted. For failures use `{ code, message }` only. */
      readonly result?: unknown;
    },
  ): Transition {
    const now = this.#now();
    const result =
      outcome.result === undefined
        ? null
        : encodeRedactedJson(
            outcome.result,
            "Job result",
            ROW_LIMITS.resultBytes,
          );
    return this.#sql.transactionSync((): Transition => {
      const transition = this.#finishRow(
        jobId,
        outcome.status,
        safeMessage(outcome.message),
        result,
        now,
      );
      if (transition.applied) this.#afterTerminal(transition.job);
      return transition;
    });
  }

  /**
   * End a job after an error. The old services' rule, kept as data: an error
   * after any mutating dispatch is `needs_verification` (the write may have
   * happened); an error before is `failed` (nothing was sent).
   */
  settleFailure(
    jobId: string,
    failure: { readonly message: string; readonly result?: unknown },
  ): Transition {
    const now = this.#now();
    const result =
      failure.result === undefined
        ? null
        : encodeRedactedJson(
            failure.result,
            "Job result",
            ROW_LIMITS.resultBytes,
          );
    return this.#sql.transactionSync((): Transition => {
      const dispatched = this.hasDispatched(jobId);
      const transition = this.#finishRow(
        jobId,
        dispatched ? "needs_verification" : "failed",
        safeMessage(failure.message),
        result,
        now,
      );
      if (transition.applied) this.#afterTerminal(transition.job);
      return transition;
    });
  }

  /**
   * `needs_verification -> succeeded | failed`, only after the caller verified
   * the outcome with a read of the provider (or an operator confirmed it by
   * hand). Releases the target.
   */
  resolveVerification(
    jobId: string,
    resolution: {
      readonly outcome: "succeeded" | "failed";
      readonly message: string;
      readonly resolvedBy: "provider" | "operator";
      readonly result?: unknown;
    },
  ): Transition {
    const now = this.#now();
    const result =
      resolution.result === undefined
        ? null
        : encodeRedactedJson(
            resolution.result,
            "Job result",
            ROW_LIMITS.resultBytes,
          );
    return this.#sql.transactionSync((): Transition => {
      const [row] = this.#sql
        .exec<JobRow>(
          `UPDATE jobs SET status = ?, message = ?, result_json = COALESCE(?, result_json),
             finished_at = ?, next_poll_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'needs_verification' RETURNING *`,
          resolution.outcome,
          safeMessage(resolution.message),
          result,
          now,
          now,
          jobId,
        )
        .toArray();
      if (row === undefined)
        return { applied: false, reason: "not_unverified" };
      this.#insertEvent(
        jobId,
        resolution.outcome === "succeeded" ? "ok" : "warn",
        `Outcome resolved by ${resolution.resolvedBy}: ${resolution.outcome}.`,
        now,
      );
      const job = rowToJob(row);
      this.#afterTerminal(job);
      return { applied: true, job };
    });
  }

  #finishRow(
    jobId: string,
    status: "succeeded" | "failed" | "needs_verification",
    message: string,
    result: string | null,
    now: number,
  ): Transition {
    const [row] = this.#sql
      .exec<JobRow>(
        `UPDATE jobs SET status = ?, message = ?, result_json = COALESCE(?, result_json),
           finished_at = CASE WHEN ? = 'needs_verification' THEN NULL ELSE ? END,
           next_poll_at = CASE WHEN ? = 'needs_verification' AND operation_id IS NOT NULL THEN ? ELSE NULL END,
           heartbeat_at = NULL, run_token = NULL, updated_at = ?
         WHERE id = ? AND ((status = 'running' AND run_token = ?) OR status = 'observing')
         RETURNING *`,
        status,
        message,
        result,
        status,
        now,
        status,
        now + JOB_LIMITS.verifyFirstMs,
        now,
        jobId,
        this.#owner,
      )
      .toArray();
    return row === undefined
      ? { applied: false, reason: "not_running" }
      : { applied: true, job: rowToJob(row) };
  }

  #afterTerminal(job: Job): void {
    pruneFinishedJobs(this.#sql, job.kind, this.#retain);
  }

  #markUnverified(jobId: string, now: number, message: string): void {
    this.#sql.exec(
      `UPDATE jobs SET status = 'needs_verification', message = ?, run_token = NULL, heartbeat_at = NULL,
         next_poll_at = CASE WHEN operation_id IS NOT NULL THEN ? ELSE NULL END, updated_at = ?
       WHERE id = ? AND status IN ('running', 'observing')`,
      message,
      now + JOB_LIMITS.verifyFirstMs,
      now,
      jobId,
    );
    this.#insertEvent(jobId, "warn", message, now);
  }

  /**
   * The kill switch's job step: fail every still-`queued` job of one principal.
   * Nothing was sent for a queued job, so `failed` is truthful. Running and
   * observing jobs are left alone (they cannot be stopped safely; they are
   * observed to their own end). Returns the ids.
   */
  failQueuedFor(principalKey: string, message: string): string[] {
    const now = this.#now();
    return this.#sql.transactionSync((): string[] => {
      const ids = this.#sql
        .exec<{ id: string }>(
          `UPDATE jobs SET status = 'failed', message = ?, finished_at = ?, next_poll_at = NULL, updated_at = ?
           WHERE status = 'queued' AND actor_key = ? RETURNING id`,
          safeMessage(message),
          now,
          now,
          principalKey,
        )
        .toArray()
        .map((row) => row.id);
      for (const id of ids) this.#insertEvent(id, "warn", message, now);
      return ids;
    });
  }

  /* ---- events --------------------------------------------------------- */

  /**
   * Append an event (redacted, bounded). Keeps the newest 256 per job. `false`
   * when the job does not exist.
   */
  appendEvent(jobId: string, level: JobEventLevel, message: string): boolean {
    const now = this.#now();
    return this.#sql.transactionSync((): boolean =>
      this.#insertEvent(jobId, level, message, now),
    );
  }

  #insertEvent(
    jobId: string,
    level: JobEventLevel,
    message: string,
    at: number,
  ): boolean {
    const inserted = this.#sql
      .exec(
        `INSERT INTO job_events (job_id, at, level, message)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?) RETURNING id`,
        jobId,
        at,
        level,
        safeMessage(message),
        jobId,
      )
      .toArray();
    if (inserted.length === 0) return false;
    // Rows older than the newest N. Fewer than N+1 rows: the subquery is NULL
    // and nothing is deleted.
    this.#sql.exec(
      `DELETE FROM job_events WHERE job_id = ? AND id <= (
         SELECT id FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
      jobId,
      jobId,
      JOB_LIMITS.maxEventsPerJob,
    );
    return true;
  }

  /* ---- sweeper -------------------------------------------------------- */

  /**
   * Resolve everything that has gone stale. Safe to run at every alarm tick:
   *
   * - `running` with no heartbeat for the TTL -> `needs_verification`
   * - `observing` past its deadline          -> `needs_verification`
   * - `queued` for longer than the queue TTL -> `failed` (nothing was ever sent)
   * - finished-job retention, and orphaned event/step rows
   *
   * Nothing is re-queued and nothing is replayed.
   */
  sweep(now: number = this.#now()): SweepResult {
    return this.#sql.transactionSync((): SweepResult => {
      const interrupted = this.#sql
        .exec<{ id: string }>(
          `UPDATE jobs SET status = 'needs_verification', message = ?, run_token = NULL, heartbeat_at = NULL,
             next_poll_at = CASE WHEN operation_id IS NOT NULL THEN ? ELSE NULL END, updated_at = ?
           WHERE status = 'running' AND COALESCE(heartbeat_at, started_at, created_at) <= ? RETURNING id`,
          INTERRUPTED_MESSAGE,
          now + JOB_LIMITS.verifyFirstMs,
          now,
          now - this.#heartbeatTtl,
        )
        .toArray()
        .map((row) => row.id);
      const expired = this.#sql
        .exec<{ id: string }>(
          `UPDATE jobs SET status = 'needs_verification', message = ?, run_token = NULL, heartbeat_at = NULL,
             next_poll_at = CASE WHEN operation_id IS NOT NULL THEN ? ELSE NULL END, updated_at = ?
           WHERE status = 'observing' AND deadline_at IS NOT NULL AND deadline_at <= ? RETURNING id`,
          "The observation window ended before the provider confirmed the outcome. Check your hosting account before starting it again.",
          now + JOB_LIMITS.verifyFirstMs,
          now,
          now,
        )
        .toArray()
        .map((row) => row.id);
      const neverStarted = this.#sql
        .exec<{ id: string }>(
          `UPDATE jobs SET status = 'failed', message = ?, finished_at = ?, next_poll_at = NULL, updated_at = ?
           WHERE status = 'queued' AND created_at <= ? RETURNING id`,
          "The job never started, so nothing was sent. You can start it again.",
          now,
          now,
          now - this.#queuedTtl,
        )
        .toArray()
        .map((row) => row.id);
      for (const id of interrupted)
        this.#insertEvent(id, "warn", INTERRUPTED_MESSAGE, now);
      for (const id of expired)
        this.#insertEvent(id, "warn", "The observation window ended.", now);
      for (const id of neverStarted)
        this.#insertEvent(id, "warn", "The job never started.", now);
      for (const kind of JOB_KINDS)
        pruneFinishedJobs(this.#sql, kind, this.#retain);
      this.#sql.exec(
        "DELETE FROM job_events WHERE job_id NOT IN (SELECT id FROM jobs)",
      );
      this.#sql.exec(
        "DELETE FROM job_steps WHERE job_id NOT IN (SELECT id FROM jobs)",
      );
      return { interrupted, expired, neverStarted };
    });
  }

  /**
   * The earliest time anything in the job table needs the alarm, or `null` when
   * idle. Never earlier than `now`. A queued job blocked *only* by a full cap does
   * not count: it will be claimable when a running job ends, and the running jobs'
   * own heartbeat deadlines are included.
   */
  nextWakeAt(
    now: number = this.#now(),
    caps: JobCaps = this.#caps,
  ): number | null {
    const scalar = (query: string): number | null => {
      const [row] = this.#sql.exec<{ t: number | null }>(query).toArray();
      const t = row?.t;
      return t === null || t === undefined ? null : int(t);
    };
    const queued = scalar(
      "SELECT MIN(created_at) AS t FROM jobs WHERE status = 'queued'",
    );
    const beat = scalar(
      "SELECT MIN(COALESCE(heartbeat_at, started_at, created_at)) AS t FROM jobs WHERE status = 'running'",
    );
    const wake = earliest(
      this.hasClaimable(caps) ? now : null,
      queued === null ? null : queued + this.#queuedTtl,
      scalar(
        `SELECT MIN(next_poll_at) AS t FROM jobs
         WHERE next_poll_at IS NOT NULL
           AND (status = 'observing' OR (status = 'needs_verification' AND operation_id IS NOT NULL))`,
      ),
      scalar(
        "SELECT MIN(deadline_at) AS t FROM jobs WHERE status = 'observing' AND deadline_at IS NOT NULL",
      ),
      beat === null ? null : beat + this.#heartbeatTtl,
    );
    return wake === null ? null : Math.max(wake, now);
  }

  /** Job counts by status, for diagnostics. */
  counts(): Record<JobStatus, number> {
    const counts: Record<JobStatus, number> = {
      queued: 0,
      running: 0,
      observing: 0,
      succeeded: 0,
      failed: 0,
      needs_verification: 0,
    };
    for (const row of this.#sql
      .exec<{ status: string; n: number }>(
        "SELECT status, COUNT(*) AS n FROM jobs GROUP BY status",
      )
      .toArray())
      counts[row.status as JobStatus] = int(row.n);
    return counts;
  }
}

/** Who is acting, normalised for ownership comparison. */
export interface OwnerRef {
  readonly actorKey: string;
  readonly channel: ActorChannel;
  readonly clientId: string | null;
  readonly grantId: string | null;
}

/** `clientId`/`grantId` default to the actor's own. */
export function ownerOf(
  actor: Actor,
  clientId?: string,
  grantId?: string,
): OwnerRef {
  return {
    actorKey: actorKey(actor),
    channel: actor.channel,
    clientId: clientId ?? actor.clientId ?? null,
    grantId: grantId ?? actor.grantId ?? null,
  };
}

/**
 * Whether `owner` is the principal (and, for MCP, the client and grant) that
 * started `job`. NULL-safe in both directions: a dashboard job never matches an
 * MCP actor and vice versa.
 */
export function jobOwnedBy(job: Job, owner: OwnerRef): boolean {
  return (
    job.actorKey === owner.actorKey &&
    job.channel === owner.channel &&
    sameOptional(job.clientId, owner.clientId) &&
    sameOptional(job.grantId, owner.grantId)
  );
}
