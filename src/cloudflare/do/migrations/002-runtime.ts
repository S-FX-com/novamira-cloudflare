// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration } from "../sql.js";

/**
 * Runtime state: confirmations, jobs and their events/steps, cleanup ledger,
 * operation receipts, inventory cache, sessions, principals, acknowledgements,
 * audit, grants index. Owned by the "runtime stores" work package.
 *
 * Rules this schema follows (and the stores rely on):
 *
 * - It references nothing from migration 001, so the two can be developed and
 *   tested independently.
 * - No foreign keys and no `ON DELETE CASCADE`: foreign-key enforcement inside a
 *   Durable Object was not probed, so every store deletes child rows explicitly
 *   in the same transaction as the parent.
 * - Every timestamp is an INTEGER of milliseconds since the Unix epoch.
 * - Profile and target columns are NOT NULL (NULLs are distinct in a unique
 *   index and `=` never matches them, which would silently disable a guard).
 *
 * This file is **append-only history**: an applied migration is never edited.
 * The active-job predicate below is exported so the stores query with the exact
 * text the unique index was built from; a later change to the rule must ship a
 * new migration with a new constant, not edit this one.
 */

/**
 * What "an active job holds its target" means, as a SQL boolean over `jobs`.
 *
 * `queued`, `running` and `observing` always hold it. `needs_verification`
 * holds it only for the `push` scope: an unconfirmed push must block the next
 * push to that destination (the replay guard); an unconfirmed restore, backup or
 * setup does not (re-running those is the documented recovery path).
 */
export const JOB_ACTIVE_PREDICATE_V2 =
  "(status IN ('queued', 'running', 'observing') OR (status = 'needs_verification' AND scope = 'push'))";

export const runtime: Migration = {
  id: 2,
  name: "runtime",
  up(sql): void {
    /* ---- confirmations: one-use plan/apply handles (DESIGN §7) ---------- */
    sql.exec(`CREATE TABLE confirmations (
      id_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      actor_key TEXT NOT NULL,
      channel TEXT NOT NULL,
      client_id TEXT,
      grant_id TEXT,
      payload_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      job_kind TEXT,
      job_profile TEXT,
      job_target_env TEXT,
      job_meta_json TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    sql.exec(
      "CREATE INDEX confirmations_actor ON confirmations (actor_key, expires_at)",
    );
    sql.exec("CREATE INDEX confirmations_expiry ON confirmations (expires_at)");

    /* ---- jobs ------------------------------------------------------------ */
    sql.exec(`CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'observing', 'succeeded', 'failed', 'needs_verification')),
      profile TEXT NOT NULL,
      target_env_id TEXT NOT NULL DEFAULT '',
      actor_key TEXT NOT NULL,
      actor_label TEXT,
      channel TEXT NOT NULL,
      client_id TEXT,
      grant_id TEXT,
      input_json TEXT NOT NULL,
      meta_json TEXT,
      state_json TEXT,
      result_json TEXT,
      message TEXT NOT NULL DEFAULT '',
      operation_id TEXT,
      workflow_id TEXT,
      run_token TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      heartbeat_at INTEGER,
      deadline_at INTEGER,
      next_poll_at INTEGER,
      poll_count INTEGER NOT NULL DEFAULT 0
    )`);
    // The LAST-LINE integrity guard. The application never relies on it: the
    // conflict path is a plain SELECT over the same predicate. If this index
    // ever fires, a code path skipped that SELECT.
    sql.exec(
      `CREATE UNIQUE INDEX jobs_one_active_per_target ON jobs (scope, profile, target_env_id) WHERE ${JOB_ACTIVE_PREDICATE_V2}`,
    );
    sql.exec("CREATE INDEX jobs_status ON jobs (status, created_at)");
    sql.exec(
      "CREATE INDEX jobs_kind_finished ON jobs (kind, status, finished_at)",
    );
    sql.exec(
      "CREATE INDEX jobs_poll ON jobs (next_poll_at) WHERE next_poll_at IS NOT NULL",
    );
    sql.exec(
      "CREATE INDEX jobs_target ON jobs (profile, target_env_id, created_at)",
    );

    sql.exec(`CREATE TABLE job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL
    )`);
    sql.exec("CREATE INDEX job_events_job ON job_events (job_id, id)");

    // At-most-once intents: one row per mutating step of a job.
    sql.exec(`CREATE TABLE job_steps (
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      operation_id TEXT,
      intent_at INTEGER NOT NULL,
      operation_at INTEGER,
      PRIMARY KEY (job_id, step_id)
    ) WITHOUT ROWID`);

    /* ---- cleanup ledger --------------------------------------------------- */
    sql.exec(`CREATE TABLE cleanup_ledger (
      id TEXT PRIMARY KEY,
      job_id TEXT,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL,
      profile TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL,
      payload BLOB,
      created_at INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      expires_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER,
      last_error TEXT
    )`);
    sql.exec("CREATE INDEX cleanup_ledger_due ON cleanup_ledger (due_at)");
    sql.exec("CREATE INDEX cleanup_ledger_job ON cleanup_ledger (job_id)");

    /* ---- synthetic operation receipts ------------------------------------ */
    sql.exec(`CREATE TABLE operation_receipts (
      profile TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (profile, operation_id)
    ) WITHOUT ROWID`);
    sql.exec(
      "CREATE INDEX operation_receipts_expiry ON operation_receipts (expires_at)",
    );

    /* ---- warm inventory --------------------------------------------------- */
    sql.exec(`CREATE TABLE inventory_cache (
      kind TEXT NOT NULL,
      include_envs INTEGER NOT NULL,
      profile TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      stored_at INTEGER NOT NULL,
      expires_at INTEGER,
      epoch INTEGER NOT NULL,
      PRIMARY KEY (kind, include_envs, profile)
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE inventory_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      epoch INTEGER NOT NULL
    )`);
    sql.exec("INSERT INTO inventory_state (id, epoch) VALUES (1, 0)");

    /* ---- sessions, principals, grants ------------------------------------ */
    sql.exec(`CREATE TABLE principals (
      principal_key TEXT PRIMARY KEY,
      tid TEXT NOT NULL,
      oid TEXT NOT NULL,
      upn TEXT,
      name TEXT,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      disabled_at INTEGER,
      disabled_reason TEXT,
      revoked_after INTEGER NOT NULL DEFAULT 0
    )`);
    sql.exec(`CREATE TABLE sessions (
      sid_hash TEXT PRIMARY KEY,
      principal_key TEXT NOT NULL,
      upn TEXT,
      name TEXT,
      roles_json TEXT,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revalidate_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoked_reason TEXT
    )`);
    sql.exec(
      "CREATE INDEX sessions_principal ON sessions (principal_key, created_at)",
    );
    sql.exec("CREATE INDEX sessions_expiry ON sessions (expires_at)");
    sql.exec(`CREATE TABLE grants_index (
      grant_id TEXT PRIMARY KEY,
      principal_key TEXT NOT NULL,
      client_id TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    )`);
    sql.exec(
      "CREATE INDEX grants_index_principal ON grants_index (principal_key)",
    );

    /* ---- acknowledgements and audit -------------------------------------- */
    sql.exec(`CREATE TABLE acknowledgements (
      user_key TEXT NOT NULL,
      version INTEGER NOT NULL,
      accepted_at INTEGER NOT NULL,
      PRIMARY KEY (user_key, version)
    ) WITHOUT ROWID`);
    sql.exec(`CREATE TABLE audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      actor_key TEXT NOT NULL,
      channel TEXT,
      kind TEXT NOT NULL,
      subject TEXT,
      detail_json TEXT
    )`);
    sql.exec("CREATE INDEX audit_actor ON audit (actor_key, id)");
    sql.exec("CREATE INDEX audit_kind ON audit (kind, id)");
  },
};
