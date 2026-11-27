// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The hosted MCP tool registry (hosting-only in v1, DESIGN §9).
 *
 * **Tool to scope matrix** (each tool has exactly one required scope; this table
 * is asserted exhaustively by `test/mcp-tools-scopes.test.mjs`):
 *
 * | tool                            | scope        | kind                          |
 * |---------------------------------|--------------|-------------------------------|
 * | hosting_history_list            | hq:read      | read                          |
 * | hosting_profiles_list           | hq:read      | read                          |
 * | hosting_provider_validate       | hq:read      | read (provider call)          |
 * | hosting_capabilities_get        | hq:read      | read                          |
 * | hosting_sites_list              | hq:read      | read                          |
 * | hosting_site_get                | hq:read      | read                          |
 * | hosting_environments_list       | hq:read      | read                          |
 * | hosting_operation_get           | hq:read      | read                          |
 * | hosting_backups_list            | hq:read      | read                          |
 * | hosting_logs_get                | hq:read      | read                          |
 * | hosting_activity_list           | hq:read      | read                          |
 * | hosting_statistics_get          | hq:read      | read                          |
 * | hosting_inspection_options      | hq:read      | read                          |
 * | hosting_push_routes_list        | hq:read      | read                          |
 * | hosting_job_get                 | hq:read      | read                          |
 * | hosting_jobs_list               | hq:read      | read                          |
 * | hosting_cache_clear             | hq:backup    | provider mutation (derived data only) |
 * | hosting_backup_create           | hq:backup    | provider mutation (additive)  |
 * | hosting_novamira_setup          | hq:setup     | queues a setup job            |
 * | hosting_environment_push_plan   | hq:push      | issues a confirmation         |
 * | hosting_environment_push_apply  | hq:push      | queues a push job (overwrites)|
 * | hosting_backup_restore_plan     | hq:restore   | issues a confirmation         |
 * | hosting_backup_restore_apply    | hq:restore   | queues a restore job (overwrites) |
 *
 * There is no generic argv bridge, no access preset, no provider-native JSON
 * and no URL override: every tool takes the typed arguments of its schema and
 * nothing else.
 */

import {
  assertToolDefinitions,
  type McpToolDefinition,
  type McpToolDependencies,
} from "../tool-registry.js";
import { inventoryTools } from "./inventory.js";
import { operationTools } from "./operations.js";
import { providerActionTools } from "./provider-actions.js";

/** Build the registry from its injected dependencies (no module-level state). */
export function createToolRegistry(
  dependencies: McpToolDependencies,
): readonly McpToolDefinition[] {
  return assertToolDefinitions([
    ...inventoryTools(dependencies),
    ...providerActionTools(dependencies),
    ...operationTools(dependencies),
  ]);
}
