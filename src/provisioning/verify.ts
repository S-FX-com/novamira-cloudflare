// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a READ can prove about a setup whose outcome was not confirmed.
 *
 * A provider-API setup that ends in an unknown state (a timeout, a lost
 * answer, an interrupted run) is settled here without sending anything:
 *
 * 1. the provider's own read-only look at the environment
 *    (`ProviderClient.inspectNovamira`: is the Novamira plugin there, is it
 *    active), and
 * 2. the one unauthenticated read HQ is allowed to make of a site, its public
 *    readiness document (`/.well-known/oauth-protected-resource`). Novamira
 *    serves that document only while the plugin is active and AI Abilities are
 *    enabled for the very domain, so a document that passes is positive proof
 *    of both.
 *
 * It never changes anything and never retries a mutation. `absent` is a
 * verdict only the provider can give (a site that does not answer proves
 * nothing); `active` needs positive evidence; everything else is `unproven`
 * and says precisely what is missing, so the job stays with an operator.
 */

import { asCliError } from "../errors.js";
import type { NovamiraInspection, ProviderClient } from "../hosting/client.js";
import { NOVAMIRA_SOURCE } from "../hosting/novamira-archive.js";
import {
  checkSiteCompatibility,
  metadataUrl,
  type ServerCompatibility,
} from "./compatibility.js";
import { connectHandoff } from "./handoff.js";
import type { HttpFetch } from "./http.js";
import type { NovamiraSetupResult } from "./setup.js";
import { normalizeSiteUrl, type NormalizedSite } from "./site-url.js";

export type NovamiraVerdict =
  /** Novamira is proven active (the result is what a finished setup would store). */
  | { readonly state: "active"; readonly result: NovamiraSetupResult }
  /** The provider shows no Novamira plugin and the site serves no readiness document. */
  | { readonly state: "absent"; readonly message: string }
  /** Not provable by a read. `message` says what is missing. */
  | { readonly state: "unproven"; readonly message: string };

export interface VerifyNovamiraDependencies {
  readonly client: ProviderClient;
  readonly hostingProfile: string;
  readonly envId: string;
  /** Whether the setup asked to enable AI Abilities (it proves more then). */
  readonly aiAbilities: boolean;
  readonly fetch: HttpFetch;
  readonly signal?: AbortSignal;
  readonly metadataTimeoutMs?: number;
}

const NO_READ =
  "This provider offers no read that shows whether Novamira is installed, and the site's readiness document is not served, so the outcome cannot be proven automatically. Check Plugins in WordPress, then confirm the outcome below.";

async function readiness(
  site: NormalizedSite,
  dependencies: VerifyNovamiraDependencies,
): Promise<ServerCompatibility | undefined> {
  try {
    return await checkSiteCompatibility(site, {
      fetch: dependencies.fetch,
      ...(dependencies.signal === undefined
        ? {}
        : { signal: dependencies.signal }),
      ...(dependencies.metadataTimeoutMs === undefined
        ? {}
        : { timeoutMs: dependencies.metadataTimeoutMs }),
    });
  } catch {
    // Not served, unreachable or not compatible: not proof of anything here.
    dependencies.signal?.throwIfAborted();
    return undefined;
  }
}

function activeResult(
  dependencies: VerifyNovamiraDependencies,
  site: NormalizedSite,
  block: ServerCompatibility | undefined,
  version: string | null,
): NovamiraSetupResult {
  return {
    hostingProfile: dependencies.hostingProfile,
    envId: dependencies.envId,
    siteUrl: site.siteUrl,
    plugin: {
      slug: "novamira",
      source: NOVAMIRA_SOURCE,
      version: block?.plugin_version ?? version,
      activated: true,
      networkActivated: false,
    },
    aiAbilities: {
      enabled: block !== undefined,
      domain: block === undefined ? null : site.host,
    },
    compatibility:
      block === undefined
        ? {
            status: "skipped",
            metadataUrl: null,
            pluginVersion: null,
            restApiVersion: null,
            wordpressVersion: null,
            minimumWordpressVersion: null,
            features: null,
          }
        : {
            status: "supported",
            metadataUrl: metadataUrl(site.siteUrl),
            pluginVersion: block.plugin_version,
            restApiVersion: block.rest_api_version,
            wordpressVersion: block.wordpress_version,
            minimumWordpressVersion: block.minimum_wordpress_version,
            features: block.features,
          },
    ready: block === undefined ? null : true,
    handoff: connectHandoff(site.siteUrl),
    warnings: [
      {
        code: "setup_settled_by_read",
        message:
          block === undefined
            ? "The setup run did not report a result. The provider shows Novamira active; AI Abilities settings were preserved and site readiness was not checked."
            : "The setup run did not report a result. Afterwards a read of the site showed Novamira active and ready.",
      },
    ],
  };
}

/** Read-only verdict on one environment; throws only when `signal` aborts. */
export async function verifyNovamiraByRead(
  dependencies: VerifyNovamiraDependencies,
): Promise<NovamiraVerdict> {
  const { client, envId, signal } = dependencies;
  signal?.throwIfAborted();

  let inspection: NovamiraInspection | undefined;
  let inspectFailure: string | undefined;
  if (client.inspectNovamira !== undefined) {
    try {
      inspection = await client.inspectNovamira({
        envId,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      signal?.throwIfAborted();
      inspectFailure = asCliError(error).message;
    }
  }

  let site: NormalizedSite | undefined;
  if (inspection?.siteUrl !== undefined) {
    try {
      site = normalizeSiteUrl(
        inspection.siteUrl,
        {},
        "provider primary domain",
      );
    } catch {
      site = undefined;
    }
  }
  const block =
    site === undefined ? undefined : await readiness(site, dependencies);

  if (inspection?.plugin === "absent") {
    if (block !== undefined)
      return {
        state: "unproven",
        message:
          "The provider shows no Novamira plugin, but the site serves Novamira's readiness document. The two disagree; check Plugins in WordPress, then confirm the outcome below.",
      };
    return {
      state: "absent",
      message:
        "Novamira is not installed on the site and the temporary setup files are removed, so the setup did not complete. It is safe to start setup again.",
    };
  }
  if (inspection?.plugin === "inactive")
    return {
      state: "unproven",
      message:
        "Novamira is installed but not active. Activate it in WordPress → Plugins (or start setup again), then confirm the outcome below.",
    };

  if (site === undefined)
    return {
      state: "unproven",
      message:
        inspectFailure !== undefined
          ? `The provider could not be read to check the site (${inspectFailure}). Check Plugins in WordPress, then confirm the outcome below.`
          : NO_READ,
    };

  if (block !== undefined)
    return {
      state: "active",
      result: activeResult(
        dependencies,
        site,
        block,
        inspection?.version ?? null,
      ),
    };

  // Active according to the provider alone: enough only when AI Abilities were
  // not asked for (the readiness document is what proves them).
  if (inspection?.plugin === "active" && !dependencies.aiAbilities)
    return {
      state: "active",
      result: activeResult(
        dependencies,
        site,
        undefined,
        inspection.version ?? null,
      ),
    };

  return {
    state: "unproven",
    message:
      inspection === undefined
        ? NO_READ
        : inspection.plugin === "active"
          ? "Novamira is active, but the site does not serve its readiness document yet, so AI Abilities cannot be confirmed (the site cache may be stale). Check Novamira's settings in WordPress, then confirm the outcome below."
          : "Novamira's files are on the site, but activation cannot be read from the provider and the site's readiness document is not served. Check Plugins in WordPress, then confirm the outcome below.",
  };
}
