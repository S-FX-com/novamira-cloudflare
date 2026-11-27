// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The MCP OAuth authorization server, composed from
 * `@cloudflare/workers-oauth-provider` (pinned at exactly 1.4.0; DESIGN §9).
 * Nothing here instantiates the provider or exports a Worker. The Worker does:
 *
 * ```ts
 * // Once per isolate (module scope):
 * const auth = parseAuthConfig(env);                       // AuthConfigError
 * const mcp = parseMcpOAuthConfig(env, auth.origin);       // McpConfigError
 * const jwks = createJwksCache({ tenantId: auth.tenantId });
 * const workspace: WorkspaceResolver = (e) =>
 *   e.WORKSPACE.get(e.WORKSPACE.idFromName("s-fx")) as unknown as WorkspaceStub;
 * const options = createMcpOAuthOptions({
 *   auth, mcp, jwks, workspace, onEvent,
 *   fallback: dashboardFetch, // what every non-OAuth, non-MCP route does
 * });
 * const provider = new OAuthProvider<McpEnv>(options);
 * const front = createMcpOAuthFront(provider, {
 *   mcp, workspace, onEvent,
 *   oauth: (e) => getOAuthApi(options, e),
 * });
 * // Per request: front(request, env, ctx) is the OUTERMOST layer for the OAuth
 * // and MCP routes (Host guard, anonymous rate limits, grant-index
 * // reconciliation), then provider.fetch.
 * ```
 *
 * Routes served here, all anonymous apart from `/mcp` (which the library
 * authenticates with its own bearer tokens, not a session cookie):
 * `GET`/`POST /authorize`, `GET /oauth/entra/callback`, `POST /oauth/token`
 * (including revocation), `GET /.well-known/oauth-authorization-server`,
 * `GET /.well-known/oauth-protected-resource/mcp`, `POST /oauth/register`
 * (always 404: dynamic client registration is off), and `/mcp`.
 *
 * What the Durable Object hosts behind `/mcp`: `createMcpHandler` from
 * `src/mcp/handler.ts`, after `verifyActorHeaders`. Hand it the same
 * `allowedOrigins` as `mcp.allowedOrigins`, a `grants.isGrantActive(actor)`
 * backed by the grants index and `PrincipalStore.isActive`, `runAs` for the
 * request's actor context, a `toolRateLimiter`, and the `HostingOperations`
 * implementation.
 *
 * See `options.ts` for what the options pin and for the residual risk of the
 * library's client-ID-metadata fetch.
 */

export { createMcpApiHandler, originAllowed } from "./api-handler.js";
export {
  MCP_UPSTREAM_COOKIE_PREFIX,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleUpstreamCallback,
  isAuthorizeFlowRoute,
  upstreamCookieName,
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
