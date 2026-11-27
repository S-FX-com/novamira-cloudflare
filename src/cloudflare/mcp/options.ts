// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `createMcpOAuthOptions(dependencies)`: the pure options builder for
 * `@cloudflare/workers-oauth-provider` (pinned at exactly 1.4.0), per DESIGN §9
 * and the spike findings in `docs/hosted/PROBES.md`. It builds the options
 * object; it does **not** instantiate the provider and exports no Worker. The
 * Worker (or the integrator) does `new OAuthProvider(createMcpOAuthOptions(...))`
 * and wraps `provider.fetch` with `createMcpOAuthFront` (Host guard, rate
 * limits, grant-index reconciliation).
 *
 * What the options pin:
 *
 * - **Routes.** `apiRoute: "/mcp"` (the protected resource), authorize endpoint
 *   `/authorize` (ours, `authorize-flow.ts`), token endpoint `/oauth/token`
 *   (the library's; revocation is the same endpoint), protected-resource
 *   metadata at `/.well-known/oauth-protected-resource/mcp` and authorization
 *   server metadata at `/.well-known/oauth-authorization-server` (both
 *   served by the library from the options below).
 * - **No dynamic client registration.** `clientRegistrationEndpoint` is absent,
 *   so no `registration_endpoint` is advertised and `/oauth/register` answers
 *   404. Clients identify themselves with **client ID metadata documents**
 *   (`clientIdMetadataDocumentEnabled`); the deployment needs the
 *   `global_fetch_strictly_public` compatibility flag for the library to turn
 *   them on (wrangler.jsonc, WORKER package).
 * - **PKCE S256 only, authorization-code flow only.** The library refuses
 *   `plain` and has no implicit flow (it throws at construction if either is
 *   requested); metadata advertises `code_challenge_methods_supported:
 *   ["S256"]`.
 * - **Lifetimes.** Access tokens 15 minutes; refresh tokens and grants 30 days
 *   absolute (`refreshTokenTTL`), with no sliding `refreshTokenIdleTTL`. Every
 *   refresh re-checks Entra (`token-exchange.ts`).
 * - **Scopes.** `scopesSupported` is the five HQ scopes; `requiredScopes` is
 *   the baseline `hq:read` (advertised and challenged, **not enforced by the
 *   library**: the MCP handler enforces one scope per tool).
 * - **Audience.** One resource, `https://<host>/mcp`; tokens are bound to it.
 * - **Errors** go to the injected event sink, never to `console`.
 *
 * ### Residual risk: the client-ID-metadata fetch
 *
 * With CIMD on, the *library* fetches a client-supplied `https://` URL from
 * the Worker on anonymous requests (`GET /authorize`, and `POST /oauth/token`
 * for a URL `client_id`), with its own `fetch` call. It is not routed through
 * HARDEN's egress guard and cannot be wrapped from here without patching the
 * global `fetch`, which is refused (it would also change every other fetch in
 * the isolate). What bounds it:
 *
 * - **Covered:** the library's own validation (https, a path, no userinfo, no
 *   dot segments, a 5 KB body, 10 s, the document's `client_id` equal to its
 *   URL, redirect URIs restricted to https and loopback); this package's
 *   `client-policy.ts` pre-check on `/authorize` (a real DNS name, default
 *   port, bounded length, optional host allow-list `MCP_TRUSTED_CLIENT_HOSTS`);
 *   the in-isolate rate limit on both anonymous routes; the
 *   `global_fetch_strictly_public` flag, which makes that fetch go to the public
 *   Internet only (no same-zone routing, no private network).
 * - **Not covered:** an attacker can still make the Worker request any
 *   public https URL that passes the pre-check, at the rate limit; the flag does
 *   not hide the Worker's egress IP or limit the destination's reputation; a
 *   public name that resolves to a private address depends on the platform
 *   honouring the flag, which was **not observable locally** (PROBES.md: a
 *   loopback fetch succeeded with it on under `wrangler dev`); the pre-check
 *   does not run at the token endpoint; the rate limit is per isolate.
 * - **Post-deploy acceptance check** (also for `docs/hosted/DEPLOY.md`): with
 *   the deployed Worker, request `/authorize` with `client_id` URLs that point
 *   at a loopback address, a private-range address and a hostname resolving to
 *   one, and confirm each is refused or fails without a response from the
 *   internal target; confirm a Cloudflare rate-limiting rule covers
 *   `/authorize` and `/oauth/token`; set `MCP_TRUSTED_CLIENT_HOSTS` if the set
 *   of MCP clients is known.
 */

import type { OAuthProviderOptions } from "@cloudflare/workers-oauth-provider";
import { MCP_UPSTREAM_CALLBACK_PATH } from "../auth/config.js";
import { HQ_SCOPES } from "../../mcp/scopes.js";
import { createMcpApiHandler } from "./api-handler.js";
import {
  handleAuthorizeGet,
  handleAuthorizePost,
  handleUpstreamCallback,
  methodNotAllowed,
  type McpAuthorizeDependencies,
} from "./authorize-flow.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  GRANT_MAX_AGE_SECONDS,
  MCP_RESOURCE_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
} from "./config.js";
import { emitEvent } from "./events.js";
import {
  createTokenExchangeCallback,
  type TokenExchangeDependencies,
} from "./token-exchange.js";
import type { McpEnv } from "./types.js";

export interface McpOAuthDependencies
  extends
    McpAuthorizeDependencies,
    Pick<TokenExchangeDependencies, "workspace"> {
  /**
   * What every route that is not an OAuth/MCP route does: the dashboard
   * pipeline when the provider is the Worker's entry point. Without it those
   * routes answer 404.
   */
  readonly fallback?: (
    request: Request,
    env: McpEnv,
    ctx: ExecutionContext,
  ) => Response | Promise<Response>;
}

function notFound(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function createMcpOAuthOptions(
  deps: McpOAuthDependencies,
): OAuthProviderOptions<McpEnv> {
  const { mcp } = deps;

  const defaultHandler: ExportedHandler<McpEnv> = {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (pathname === OAUTH_AUTHORIZE_PATH) {
        if (request.method === "GET") {
          return handleAuthorizeGet(request, env, deps);
        }
        if (request.method === "POST") {
          return handleAuthorizePost(request, env, deps);
        }
        return methodNotAllowed("GET, POST");
      }
      if (pathname === MCP_UPSTREAM_CALLBACK_PATH) {
        return request.method === "GET"
          ? handleUpstreamCallback(request, env, deps)
          : methodNotAllowed("GET");
      }
      if (pathname === OAUTH_REGISTER_PATH) {
        // Dynamic client registration is off: no registration endpoint exists.
        return notFound();
      }
      return deps.fallback === undefined
        ? notFound()
        : deps.fallback(request, env, ctx);
    },
  };

  return {
    apiRoute: MCP_RESOURCE_PATH,
    apiHandler: createMcpApiHandler({
      auth: deps.auth,
      mcp,
      workspace: deps.workspace,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    }),
    defaultHandler,
    authorizeEndpoint: OAUTH_AUTHORIZE_PATH,
    tokenEndpoint: OAUTH_TOKEN_PATH,
    // No `clientRegistrationEndpoint`: DCR is off.
    scopesSupported: [...HQ_SCOPES],
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: GRANT_MAX_AGE_SECONDS,
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource: mcp.resource,
      authorization_servers: [mcp.issuer],
      bearer_methods_supported: ["header"],
      resource_name: "Novamira HQ (hosting)",
    },
    requiredScopes: ["hq:read"],
    tokenExchangeCallback: createTokenExchangeCallback({
      auth: deps.auth,
      jwks: deps.jwks,
      workspace: deps.workspace,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.onEvent === undefined ? {} : { onEvent: deps.onEvent }),
    }),
    onError(error) {
      emitEvent(deps.onEvent, {
        type: "oauth_error",
        code: error.code,
        status: error.status,
        category: error.internal.category,
        reason: error.internal.reason,
      });
      // Returning nothing keeps the library's RFC-formatted response.
    },
  };
}
