// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Egress policy: the public API of `src/cloudflare/egress/`. */

export type {
  EgressEvent,
  EgressFetchLike,
  EgressPolicyOptions,
  EgressPurpose,
} from "./types.js";
export {
  DEFAULT_ALLOWED_PORTS,
  OutboundUrlError,
  forbiddenHostReason,
  isForbiddenHostname,
  validateOutboundUrl,
  type BlockReason,
} from "./hosts.js";
export { DEFAULT_MAX_CONCURRENT, createEgressFetch } from "./fetch.js";
export {
  HOSTINGER_UPLOAD_HOSTS,
  PANEL_PORTS,
  PROVIDER_API_HOSTS,
  RELEASE_HOSTS,
  createProviderFetch,
  createSiteFetch,
  createTransferFetch,
  isPanelProvider,
  type PanelProviderKind,
  type ProviderFetchOptions,
  type SaasProviderKind,
} from "./providers.js";
