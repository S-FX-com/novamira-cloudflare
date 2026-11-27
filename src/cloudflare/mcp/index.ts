// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The MCP OAuth authorization server, composed from
 * `@cloudflare/workers-oauth-provider` (DESIGN §9). Nothing here instantiates
 * the provider or exports a Worker; the Worker does:
 *
 * ```ts
 * const options = createMcpOAuthOptions(deps);
 * const provider = new OAuthProvider<McpEnv>(options);
 * const mcpFetch = createMcpOAuthFront(provider, { mcp, workspace, oauth, ... });
 * ```
 *
 * See `options.ts` for what the options pin and the residual egress risk, and
 * `docs/hosted/` (the WORKER hand-off) for the composition recipe.
 */

export { createMcpApiHandler, originAllowed } from "./api-handler.js";
export {
  MCP_UPSTREAM_COOKIE_PREFIX,
  upstreamCookieName,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleUpstreamCallback,
  isAuthorizeFlowRoute,
} from "./authorize-flow.js";
export { checkClientId, type ClientIdVerdict } from "./client-policy.js";
export {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_SERVER_METADATA_PATH,
  GRANT_MAX_AGE_SECONDS,
  MAX_CLIENT_ID_CHARS,
  MCP_RESOURCE_PATH,
  McpConfigError,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  parseMcpOAuthConfig,
  type McpOAuthConfig,
  type McpOAuthEnv,
} from "./config.js";
export type { McpOAuthEvent, McpOAuthEventSink } from "./events.js";
export {
  createMcpOAuthFront,
  type McpFetch,
  type McpOAuthFrontDependencies,
} from "./front.js";
export { killPrincipalGrants, type KillGrantsResult } from "./kill.js";
export { createMcpOAuthOptions, type McpOAuthDependencies } from "./options.js";
export {
  DEFAULT_RATE_LIMITS,
  createRateLimiter,
  type RateLimiter,
} from "./rate-limit.js";
export { createTokenExchangeCallback } from "./token-exchange.js";
export type {
  GrantAdmin,
  McpEnv,
  WorkspaceResolver,
  WorkspaceStub,
} from "./types.js";
