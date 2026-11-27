// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The read-only inventory tools: profiles, sites, environments, operations,
 * backups, capabilities, history and saved push routes. All need `hq:read`.
 * They call the hosting client factory and the configuration reader directly;
 * nothing here creates a plan, a job or a confirmation.
 */

import type { HostingProfileEntry } from "../../storage/ports.js";
import { attentionEntries } from "../../history/entry.js";
import { applyHqCapabilityPolicy } from "../../hosting/capabilities.js";
import { hostingInspectionOptions } from "../../hosting/inspection.js";
import {
  defineTool,
  type McpToolDefinition,
  type McpToolDependencies,
} from "../tool-registry.js";
import {
  booleanArgument,
  objectSchema,
  optionalStringArgument,
  stringArgument,
} from "../tool-schema.js";
import {
  ENVIRONMENT_ID_PROPERTY,
  PROFILE_PROPERTY,
  SITE_ID_PROPERTY,
  clientFor,
} from "./support.js";

/** A profile as an AI client may see it: never a credential reference. */
function profileSummary(
  entry: HostingProfileEntry,
): Readonly<Record<string, unknown>> {
  return {
    name: entry.name,
    provider: entry.profile.provider,
    ...(entry.profile.companyId === undefined
      ? {}
      : { companyId: entry.profile.companyId }),
    ...(entry.profile.apiBaseUrl === undefined
      ? {}
      : { apiBaseUrl: entry.profile.apiBaseUrl }),
  };
}

export function inventoryTools(
  dependencies: McpToolDependencies,
): readonly McpToolDefinition[] {
  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  } as const;

  return [
    defineTool({
      name: "hosting_history_list",
      title: "View hosting activity history",
      description:
        "Read the last 500 Novamira HQ hosting requests. Does not poll, retry, or prove human approval. Accepted is not completed.",
      scope: "hq:read",
      inputSchema: objectSchema({ profile: PROFILE_PROPERTY }),
      annotations: { ...readOnly, openWorldHint: false },
      run: async (args) => {
        const entries = await dependencies.history.list(
          optionalStringArgument(args, "profile"),
        );
        return { entries, needsAttention: attentionEntries(entries).length };
      },
    }),
    defineTool({
      name: "hosting_profiles_list",
      title: "List hosting accounts",
      description:
        "List configured hosting profiles without credential values.",
      scope: "hq:read",
      inputSchema: objectSchema({}),
      annotations: { ...readOnly, openWorldHint: false },
      run: async () =>
        (await dependencies.store.listHostingProfiles()).map(profileSummary),
    }),
    defineTool({
      name: "hosting_provider_validate",
      title: "Check hosting account connection",
      description: "Validate a configured hosting profile with its provider.",
      scope: "hq:read",
      inputSchema: objectSchema({ profile: PROFILE_PROPERTY }, ["profile"]),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) => (await clientFor(dependencies, args)).validate(),
    }),
    defineTool({
      name: "hosting_capabilities_get",
      title: "View supported hosting actions",
      description:
        "Get the provider capabilities after Novamira HQ safety policy is applied. Capability output does not create additional MCP tools.",
      scope: "hq:read",
      inputSchema: objectSchema({ profile: PROFILE_PROPERTY }, ["profile"]),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        applyHqCapabilityPolicy(
          await (
            await clientFor(dependencies, args)
          ).read({
            kind: "capabilities",
          }),
        ),
    }),
    defineTool({
      name: "hosting_sites_list",
      title: "List sites on a hosting account",
      description:
        "List hosting sites through one configured provider profile.",
      scope: "hq:read",
      inputSchema: objectSchema(
        {
          profile: PROFILE_PROPERTY,
          includeEnvironments: { type: "boolean", default: false },
        },
        ["profile"],
      ),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        (await clientFor(dependencies, args)).listSites({
          includeEnvironments: booleanArgument(
            args,
            "includeEnvironments",
            false,
          ),
        }),
    }),
    defineTool({
      name: "hosting_site_get",
      title: "View hosting site details",
      description: "Get one hosting site by provider resource ID.",
      scope: "hq:read",
      inputSchema: objectSchema(
        { profile: PROFILE_PROPERTY, siteId: SITE_ID_PROPERTY },
        ["profile", "siteId"],
      ),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        (await clientFor(dependencies, args)).getSite(
          stringArgument(args, "siteId"),
        ),
    }),
    defineTool({
      name: "hosting_environments_list",
      title: "List site environments",
      description: "List environments belonging to one hosting site.",
      scope: "hq:read",
      inputSchema: objectSchema(
        { profile: PROFILE_PROPERTY, siteId: SITE_ID_PROPERTY },
        ["profile", "siteId"],
      ),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        (await clientFor(dependencies, args)).listEnvironments(
          stringArgument(args, "siteId"),
        ),
    }),
    defineTool({
      name: "hosting_operation_get",
      title: "Check hosting operation status",
      description:
        "Get the current status of a provider operation. Acceptance is not completion: use this when an operation ID exists.",
      scope: "hq:read",
      inputSchema: objectSchema(
        {
          profile: PROFILE_PROPERTY,
          operationId: {
            type: "string",
            minLength: 1,
            description: "Provider operation ID.",
          },
        },
        ["profile", "operationId"],
      ),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        (await clientFor(dependencies, args)).operationStatus(
          stringArgument(args, "operationId"),
        ),
    }),
    defineTool({
      name: "hosting_backups_list",
      title: "List environment backups",
      description:
        "List backups belonging to one hosting environment before planning recovery.",
      scope: "hq:read",
      inputSchema: objectSchema(
        { profile: PROFILE_PROPERTY, environmentId: ENVIRONMENT_ID_PROPERTY },
        ["profile", "environmentId"],
      ),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        (await clientFor(dependencies, args)).read({
          kind: "backups",
          envId: stringArgument(args, "environmentId"),
        }),
    }),
    defineTool({
      name: "hosting_inspection_options",
      title: "View supported hosting reports and cache actions",
      description:
        "List HQ-supported cache, log, statistics, provider activity and backup options for a configured hosting provider. Discover exact statistics option IDs before requesting them.",
      scope: "hq:read",
      inputSchema: objectSchema({ profile: PROFILE_PROPERTY }, ["profile"]),
      annotations: { ...readOnly, openWorldHint: true },
      run: async (args) =>
        hostingInspectionOptions(
          (await clientFor(dependencies, args)).provider,
        ),
    }),
    defineTool({
      name: "hosting_push_routes_list",
      title: "List saved push routes",
      description:
        "List push routes saved in the app. Only these routes may be pushed through MCP. Create or edit routes in the app.",
      scope: "hq:read",
      inputSchema: objectSchema({}),
      annotations: { ...readOnly, openWorldHint: false },
      run: async () => dependencies.store.listPushes(),
    }),
  ];
}
