// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ProviderKind } from "../../config/schema.js";
import type { HttpFetch } from "../../provisioning/http.js";
import { createEgressFetch } from "./fetch.js";
import type { EgressEvent, EgressPolicyOptions } from "./types.js";

/**
 * Where each provider's control-plane API lives, **hard-coded** (DESIGN
 * section 8). A profile can never redirect a SaaS provider's client, and with it
 * the stored token, to a host of its own choosing. Each entry is the host of
 * that adapter's real default base URL (`PROVIDER_DEFAULTS` in
 * `config/schema.ts`; a test keeps the two in step):
 *
 * - kinsta     `https://api.kinsta.com/v2`
 * - instawp    `https://app.instawp.io/api/v2`
 * - sandywp    `https://app.sandywp.com`
 * - pantheon   `https://api.pantheon.io`
 * - pressable  `https://my.pressable.com/v1`; the OAuth token endpoint
 *              (`/auth/token`) is on the same host
 * - wpengine   `https://api.wpengineapi.com/v1`
 * - rocketnet  `https://api.rocket.net`
 * - hostinger  `https://developers.hostinger.com`
 * - cloudways  `https://api.cloudways.com/api/v2`
 * - xcloud     `https://app.xcloud.host/api/v1`
 *
 * The three control-panel providers (cPanel, WHM, Plesk) are self-hosted: their
 * origin is the member's own server, so they are not listed here and are
 * governed by {@link PANEL_PORTS} and the public-host-name rule instead.
 */
export type PanelProviderKind = "cpanel" | "whm" | "plesk";
export type SaasProviderKind = Exclude<ProviderKind, PanelProviderKind>;

export const PROVIDER_API_HOSTS: Readonly<
  Record<SaasProviderKind, readonly string[]>
> = Object.freeze({
  kinsta: Object.freeze(["api.kinsta.com"]),
  instawp: Object.freeze(["app.instawp.io"]),
  sandywp: Object.freeze(["app.sandywp.com"]),
  pantheon: Object.freeze(["api.pantheon.io"]),
  pressable: Object.freeze(["my.pressable.com"]),
  wpengine: Object.freeze(["api.wpengineapi.com"]),
  rocketnet: Object.freeze(["api.rocket.net"]),
  hostinger: Object.freeze(["developers.hostinger.com"]),
  cloudways: Object.freeze(["api.cloudways.com"]),
  xcloud: Object.freeze(["app.xcloud.host"]),
});

/** cPanel (2083), WHM (2087) and Plesk (8443) panels, plus plain 443. */
export const PANEL_PORTS: readonly number[] = Object.freeze([
  443, 2083, 2087, 8443,
]);

export function isPanelProvider(kind: ProviderKind): kind is PanelProviderKind {
  return kind === "cpanel" || kind === "whm" || kind === "plesk";
}

export interface ProviderFetchOptions {
  readonly audit?: (event: EgressEvent) => void;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxConcurrent?: number;
}

function carry(
  options: ProviderFetchOptions | undefined,
): Partial<
  Pick<
    EgressPolicyOptions,
    "audit" | "timeoutMs" | "maxResponseBytes" | "maxConcurrent"
  >
> {
  return {
    ...(options?.audit === undefined ? {} : { audit: options.audit }),
    ...(options?.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options?.maxResponseBytes === undefined
      ? {}
      : { maxResponseBytes: options.maxResponseBytes }),
    ...(options?.maxConcurrent === undefined
      ? {}
      : { maxConcurrent: options.maxConcurrent }),
  };
}

/**
 * The fetch for one provider's API client. SaaS kinds are pinned to
 * {@link PROVIDER_API_HOSTS}`[kind]` on port 443; cPanel, WHM and Plesk may
 * reach any public host name on {@link PANEL_PORTS}.
 */
export function createProviderFetch<F extends HttpFetch>(
  base: F,
  kind: ProviderKind,
  options?: ProviderFetchOptions,
): F {
  return createEgressFetch(base, {
    purpose: "provider-api",
    ...(isPanelProvider(kind)
      ? { allowedPorts: PANEL_PORTS }
      : { allowedHosts: PROVIDER_API_HOSTS[kind] }),
    ...carry(options),
  });
}

/**
 * The fetch for the provisioning seam (`HttpFetch` in `provisioning/http.ts`):
 * the unauthenticated readiness and discovery reads of a member's WordPress
 * site and the plugin source check. Any public host name on 443, nothing else.
 * The composition root passes `createSiteFetch(globalHttpFetch)` as the
 * `fetch` dependency of setup and discovery.
 */
export function createSiteFetch<F extends HttpFetch>(
  base: F,
  options?: ProviderFetchOptions,
): F {
  return createEgressFetch(base, { purpose: "site", ...carry(options) });
}

/**
 * The official Novamira archive: the publisher endpoint and the object store it
 * redirects to (both pinned again, with their path rules, by
 * `downloadNovamiraArchive`).
 */
export const RELEASE_HOSTS: readonly string[] = Object.freeze([
  "license.dynamic.ooo",
  "nbg1.your-objectstorage.com",
]);

/** Hostinger's per-server upload hosts (`srv<N>-files.hstgr.io`). */
export const HOSTINGER_UPLOAD_HOSTS: readonly string[] = Object.freeze([
  "*.hstgr.io",
]);

/**
 * The fetch for a provider's *secondary* transfers (`transferFetch`): the
 * plugin archive download, Hostinger's upload host, and, for cPanel and WHM,
 * the unauthenticated readiness reads of the WordPress site itself. Those
 * reach hosts the API client never does, so they get their own allowlist
 * rather than the API one:
 *
 * - hostinger: the release hosts and `*.hstgr.io`;
 * - cpanel and whm: any public host name on 443 (the site is the member's own
 *   domain), with the same https/IP/local-name rules;
 * - everyone else: the release hosts only.
 */
export function createTransferFetch<F extends HttpFetch>(
  base: F,
  kind: ProviderKind,
  options?: ProviderFetchOptions,
): F {
  const policy: Pick<EgressPolicyOptions, "purpose" | "allowedHosts"> =
    kind === "cpanel" || kind === "whm"
      ? { purpose: "site" }
      : {
          purpose: "release",
          allowedHosts:
            kind === "hostinger"
              ? [...RELEASE_HOSTS, ...HOSTINGER_UPLOAD_HOSTS]
              : RELEASE_HOSTS,
        };
  return createEgressFetch(base, {
    ...policy,
    // Uploads answer with a status line; the archive itself is the largest body.
    ...(kind === "cpanel" || kind === "whm"
      ? { maxResponseBytes: 21 * 1024 * 1024, timeoutMs: 150_000 }
      : {}),
    ...carry(options),
  });
}
