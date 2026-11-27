// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where a provider's API may live: the one source of truth the schema, the
 * client factory and the provider service all read (DESIGN section 8).
 *
 * The ten SaaS providers have a fixed API origin, hard-coded in
 * `PROVIDER_API_HOSTS`; a profile can neither name another host nor carry an
 * `apiBaseUrl` at all, because the provider's stored token is sent to whatever
 * origin the client talks to. cPanel, WHM and Plesk are self-hosted, so their
 * origin is the member's own server and `apiBaseUrl` is honoured, but only as an
 * https URL naming a public host (never an IP address or a local name) on a
 * panel port.
 */

import type { ProviderKind } from "../config/schema.js";
import {
  OutboundUrlError,
  PANEL_PORTS,
  PROVIDER_API_HOSTS,
  isPanelProvider,
  validateOutboundUrl,
} from "../cloudflare/egress/index.js";
import { CliError } from "../errors.js";

export interface ProviderEndpointPolicy {
  /** True only for the self-hosted panels, whose origin the member supplies. */
  readonly userSuppliedOrigin: boolean;
  readonly allowedPorts: readonly number[];
  /** The only hosts a fixed-origin provider may reach. Absent for panels. */
  readonly hosts?: readonly string[];
}

export function providerEndpointPolicy(
  kind: ProviderKind,
): ProviderEndpointPolicy {
  return isPanelProvider(kind)
    ? { userSuppliedOrigin: true, allowedPorts: PANEL_PORTS }
    : {
        userSuppliedOrigin: false,
        allowedPorts: [443],
        hosts: PROVIDER_API_HOSTS[kind],
      };
}

/**
 * Validate a member-supplied `apiBaseUrl` for `kind`.
 *
 * @throws OutboundUrlError for a URL the policy refuses, and a `usage_error`
 *   `CliError` for a provider that takes no `apiBaseUrl` or a URL carrying a
 *   query string or a fragment. Nothing here ever echoes the raw value.
 */
export function validateProviderApiBaseUrl(
  kind: ProviderKind,
  raw: string,
): URL {
  const policy = providerEndpointPolicy(kind);
  if (!policy.userSuppliedOrigin)
    throw new CliError(
      "usage_error",
      "This provider's API address is fixed and cannot be changed.",
    );
  const url = validateOutboundUrl(raw.trim(), {
    allowedPorts: policy.allowedPorts,
  });
  if (url.search !== "" || url.hash !== "")
    throw new OutboundUrlError("invalid_url", url.hostname);
  return url;
}

/** A sentence the provider form can show for a refused address. */
export function describeEndpointProblem(error: unknown): string {
  if (!(error instanceof OutboundUrlError))
    return "must be an https URL naming the panel's public host name.";
  switch (error.reason) {
    case "scheme":
      return "must use https.";
    case "userinfo":
      return "must not contain a user name or password.";
    case "invalid_host":
    case "ip_literal":
    case "forbidden_host":
    case "host_not_allowed":
      return "must name a public host name, not an IP address or a local, internal or reserved name. IP-addressed servers are not supported on this deployment.";
    case "port":
      return "must use port 443, 2083, 2087 or 8443.";
    case "invalid_url":
      return "must be an absolute https URL with no query string or fragment.";
  }
}
