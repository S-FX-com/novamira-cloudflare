// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProviderClient } from "../../hosting/client.js";
import type { McpToolDependencies } from "../tool-registry.js";
import {
  nonEmptyString,
  stringArgument,
  type ValidatedArguments,
} from "../tool-schema.js";

export const PROFILE_PROPERTY = nonEmptyString(
  "Configured Novamira HQ hosting profile name.",
);

export const SITE_ID_PROPERTY = nonEmptyString("Hosting site ID.");

export const ENVIRONMENT_ID_PROPERTY = nonEmptyString(
  "Hosting environment ID.",
);

/**
 * Resolve the provider client of the call's `profile` argument. The profile is
 * always named explicitly; nothing is inferred and no URL or credential is ever
 * accepted from the caller.
 */
export async function clientFor(
  dependencies: McpToolDependencies,
  args: ValidatedArguments,
): Promise<ProviderClient> {
  return dependencies.hosting.clientFromProfile(
    stringArgument(args, "profile"),
  );
}
