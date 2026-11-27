// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { CliError } from "../../../errors.js";
import type { SqlStore } from "../sql.js";

const MAX_WORKSPACE_ID_LENGTH = 128;

/**
 * Pin the database to one workspace id.
 *
 * Credential records are bound to the workspace id through the AES-GCM AAD, so
 * opening a database under a different id would make every secret undecryptable
 * (and, worse, would make that failure look like corruption). Recording the id
 * on first use and refusing any other afterwards turns that into one clear,
 * early `config_error`.
 */
export function bindWorkspace(sql: SqlStore, workspaceId: string): void {
  if (
    typeof workspaceId !== "string" ||
    workspaceId === "" ||
    workspaceId.length > MAX_WORKSPACE_ID_LENGTH ||
    workspaceId.includes("\u0000")
  )
    throw new CliError("internal_error", "The workspace id is not acceptable.");
  sql.transactionSync(() => {
    const [row] = sql
      .exec<{
        value: string;
      }>("SELECT value FROM meta WHERE key = 'workspace_id'")
      .toArray();
    if (row === undefined) {
      sql.exec(
        "INSERT INTO meta (key, value) VALUES ('workspace_id', ?)",
        workspaceId,
      );
      return;
    }
    if (row.value !== workspaceId)
      throw new CliError(
        "config_error",
        "This database belongs to a different workspace; refusing to open it.",
      );
  });
}

/** The core schema version recorded by migration 1. */
export function coreSchemaVersion(sql: SqlStore): number {
  const [row] = sql
    .exec<{
      value: string;
    }>("SELECT value FROM meta WHERE key = 'schema_version'")
    .toArray();
  return row === undefined ? 0 : Number(row.value);
}
