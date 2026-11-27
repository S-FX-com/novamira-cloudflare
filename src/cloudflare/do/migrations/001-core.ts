// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration, SqlStore } from "../sql.js";

/**
 * Core persistent state: workspace meta, hosting profiles, saved pushes,
 * encrypted credentials, history.
 *
 * Conventions every table follows:
 *
 * - **`json` is the record, columns are lookups.** A hosting profile or saved
 *   push is stored as the JSON the shared `parseHostingProfile` /
 *   `parseSavedPush` builders produced, and is re-parsed through them on every
 *   read, so key order and optional-key omission can never drift from the
 *   desktop store. There is deliberately no `CHECK` on `provider` (a new
 *   provider must not need a migration) and no foreign key from a saved push
 *   to a profile (a push may outlive a profile that is about to be recreated).
 * - **Timestamps are epoch milliseconds (INTEGER)** except the history journal,
 *   which keeps its ISO-8601 millisecond strings so the shared entry validator
 *   is unchanged.
 * - **Every BLOB column is `NOT NULL` with a length `CHECK`.** `node:sqlite`
 *   binds an `ArrayBuffer` as NULL without complaint; the constraint turns that
 *   silent data loss into a loud failure.
 * - **Hosted credential policy in the schema:** `hosting_profiles.credential_type`
 *   can only be `stored`.
 *
 * One statement per `exec`: `node:sqlite` prepares a single statement.
 */
const STATEMENTS: readonly string[] = [
  // Workspace-level facts. schema_version is the CORE schema version;
  // workspace_id is written on first use and then immutable (see core-meta.ts);
  // config_revision is bumped by every configuration write.
  `CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `INSERT INTO meta (key, value) VALUES ('schema_version', '1'), ('config_revision', '0')`,

  `CREATE TABLE hosting_profiles (
    name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 64),
    provider TEXT NOT NULL,
    credential_type TEXT NOT NULL CHECK (credential_type = 'stored'),
    credential_id TEXT NOT NULL CHECK (length(credential_id) = 64),
    json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    created_by TEXT,
    updated_by TEXT
  )`,
  `CREATE INDEX hosting_profiles_credential ON hosting_profiles (credential_id)`,

  `CREATE TABLE saved_pushes (
    name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 64),
    hosting_profile TEXT NOT NULL,
    json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    created_by TEXT,
    updated_by TEXT
  )`,
  `CREATE INDEX saved_pushes_profile ON saved_pushes (hosting_profile)`,

  // AES-256-GCM records. id is credentialId() or the Pro license id (64 hex).
  // ciphertext includes the 16-byte tag. iv is exactly 96 bits.
  `CREATE TABLE credentials (
    id TEXT PRIMARY KEY CHECK (length(id) = 64),
    key_version INTEGER NOT NULL CHECK (key_version >= 1),
    record_version INTEGER NOT NULL DEFAULT 1 CHECK (record_version >= 1),
    iv BLOB NOT NULL CHECK (length(iv) = 12),
    ciphertext BLOB NOT NULL CHECK (length(ciphertext) > 16),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX credentials_key_version ON credentials (key_version)`,

  // The hosting-history journal. seq is the ordering authority (newest =
  // highest), never a timestamp. evictable is derived from the entry on every
  // write (see isEvictable) so the retention scan and the unresolved-entry scan
  // are indexed lookups instead of a table walk.
  `CREATE TABLE history (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    profile TEXT NOT NULL,
    provider TEXT NOT NULL,
    channel TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('needs_verification', 'accepted', 'succeeded', 'failed')),
    workflow_id TEXT,
    workflow_status TEXT,
    operation_id TEXT,
    actor_oid TEXT,
    actor_upn TEXT,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT,
    evictable INTEGER NOT NULL CHECK (evictable IN (0, 1)),
    json TEXT NOT NULL
  )`,
  `CREATE INDEX history_profile ON history (profile, seq)`,
  `CREATE INDEX history_evictable ON history (evictable, seq)`,
  `CREATE INDEX history_workflow ON history (workflow_id) WHERE workflow_id IS NOT NULL`,
  `CREATE INDEX history_running ON history (workflow_status, updated_at) WHERE workflow_status = 'running'`,
  `CREATE INDEX history_operation ON history (provider, profile, operation_id) WHERE operation_id IS NOT NULL`,
];

export const core: Migration = {
  id: 1,
  name: "core",
  up(sql: SqlStore): void {
    for (const statement of STATEMENTS) sql.exec(statement);
  },
};
