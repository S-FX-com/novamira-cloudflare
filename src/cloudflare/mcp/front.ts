// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The thin layer in front of `provider.fetch`: everything the OAuth library
 * does not do and the MCP deployment needs.
 *
 * 1. **Host guard, first (421).** The library does not check `Host`: the
 *    metadata `issuer` and every advertised endpoint follow the request's own
 *    origin, so a request for any other host would mint metadata for it
 *    (PROBES.md, finding 4). `checkHost` runs before anything else.
 * 2. **Anonymous rate limits** (in-isolate, best effort; see `rate-limit.ts`) on
 *    `/authorize`, `/oauth/entra/callback` and `POST /oauth/token`: the routes
 *    that can make the Worker fetch a client-supplied URL or touch KV before
 *    anyone has signed in.
 * 3. **Grant-index reconciliation after the token endpoint.** The library
 *    revokes grants in places no callback sees: an RFC 7009 revocation of a
 *    refresh token, and the replay of an authorization code. Those leave a row
 *    in the Durable Object's grant index. The index is a superset of the live
 *    grants, so a stale row is harmless to security (the library already
 *    refuses every token of the dead grant), but it counts against the
 *    per-principal cap and would be revoked again by the kill switch. So after
 *    a revocation request, and after a failed authorization-code exchange, this
 *    layer asks the library whether the grant still exists and, if not, calls
 *    `GrantRpc.removeGrant`. It deliberately does **not** do this after failed
 *    refreshes: a KV read at another location can miss a grant written seconds
 *    ago, and removing a live grant from the index would cut it off.
 *    `completeAuthorization` also revokes older grants of non-CIMD clients and
 *    cannot be observed; those rows expire with the grant (`expiresAt`).
 *
 * The layer is a closure over its dependencies; the only state is the rate
 * limiter's, which is per isolate by design.
 */

import type { Clock } from "../auth/encoding.js";
import {
  SECURITY_HEADERS,
  checkHost,
  guardFailureResponse,
} from "../http/guards.js";
import type { McpOAuthConfig } from "./config.js";
import { OAUTH_AUTHORIZE_PATH, OAUTH_TOKEN_PATH } from "./config.js";
import { MCP_UPSTREAM_CALLBACK_PATH } from "../auth/config.js";
import { renderProblemPage } from "./consent-page.js";
import { emitEvent, type McpOAuthEventSink } from "./events.js";
import {
  DEFAULT_RATE_LIMITS,
  createRateLimiter,
  type RateLimiter,
} from "./rate-limit.js";
import type { GrantAdmin, McpEnv, WorkspaceResolver } from "./types.js";

export type McpFetch = (
  request: Request,
  env: McpEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

export interface McpOAuthFrontDependencies {
  readonly mcp: McpOAuthConfig;
  readonly workspace: WorkspaceResolver;
  /** `getOAuthApi(options, env)` or `env.OAUTH_PROVIDER`: only `listUserGrants` is used. */
  readonly oauth: (env: McpEnv) => Pick<GrantAdmin, "listUserGrants">;
  readonly rateLimiter?: RateLimiter;
  readonly now?: Clock;
  readonly onEvent?: McpOAuthEventSink;
}

const MAX_TOKEN_FORM_BYTES = 8192;
const MAX_LIST_PAGES = 5;

/** `userId:grantId:secret` token shape: the library's. Returns the ids only. */
function tokenIds(
  value: string | null,
): { userId: string; grantId: string } | null {
  if (value === null) {
    return null;
  }
  const parts = value.split(":");
  const [userId, grantId] = parts;
  if (parts.length !== 3 || !userId || !grantId) {
    return null;
  }
  return { userId, grantId };
}

async function readTokenForm(
  request: Request,
): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type") ?? "";
  if (
    !type.toLowerCase().startsWith("application/x-www-form-urlencoded") ||
    request.body === null
  ) {
    return null;
  }
  const reader = request.clone().body?.getReader();
  if (reader === undefined) {
    return null;
  }
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > MAX_TOKEN_FORM_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return new URLSearchParams(text + decoder.decode());
}

function rateLimited(route: string, retryAfterSeconds: number): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Cache-Control", "no-store");
  headers.set("Retry-After", String(retryAfterSeconds));
  if (route === "token") {
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(
      JSON.stringify({
        error: "temporarily_unavailable",
        error_description: "Too many requests. Retry later.",
      }),
      { status: 429, headers },
    );
  }
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(renderProblemPage("rate_limited"), {
    status: 429,
    headers,
  });
}

export function createMcpOAuthFront(
  provider: { fetch: McpFetch },
  deps: McpOAuthFrontDependencies,
): McpFetch {
  const limiter =
    deps.rateLimiter ??
    createRateLimiter({
      rules: DEFAULT_RATE_LIMITS,
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });

  async function grantStillExists(
    env: McpEnv,
    ids: { userId: string; grantId: string },
  ): Promise<boolean> {
    const oauth = deps.oauth(env);
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const listed = await oauth.listUserGrants(ids.userId, {
        limit: 1000,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (listed.items.some((grant) => grant.id === ids.grantId)) {
        return true;
      }
      cursor = listed.cursor;
      if (cursor === undefined) {
        return false;
      }
    }
    // Unknown after the bound: keep the row.
    return true;
  }

  async function reconcile(
    env: McpEnv,
    ids: { userId: string; grantId: string },
  ): Promise<void> {
    try {
      if (!(await grantStillExists(env, ids))) {
        await deps.workspace(env).removeGrant(ids.grantId);
      }
    } catch (error) {
      emitEvent(deps.onEvent, {
        type: "grant_index_cleanup_failed",
        grantId: ids.grantId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  return async (request, env, ctx) => {
    const hostFailure = checkHost(request, deps.mcp.origin);
    if (hostFailure !== null) {
      emitEvent(deps.onEvent, { type: "host_rejected" });
      return guardFailureResponse(hostFailure);
    }

    const { pathname } = new URL(request.url);
    const key = request.headers.get("cf-connecting-ip") ?? "unknown";
    let route: "authorize" | "callback" | "token" | undefined;
    if (pathname === OAUTH_AUTHORIZE_PATH) {
      route = "authorize";
    } else if (pathname === MCP_UPSTREAM_CALLBACK_PATH) {
      route = "callback";
    } else if (pathname === OAUTH_TOKEN_PATH && request.method === "POST") {
      route = "token";
    }
    if (route !== undefined) {
      const decision = limiter.check(route, key);
      if (!decision.allowed) {
        emitEvent(deps.onEvent, { type: "rate_limited", route });
        return rateLimited(route, decision.retryAfterSeconds);
      }
    }

    if (route !== "token") {
      return provider.fetch(request, env, ctx);
    }

    // Token endpoint: remember which grant the request names, then let the
    // library answer, then reconcile the index where the library revoked.
    const form = await readTokenForm(request);
    const response = await provider.fetch(request, env, ctx);
    if (form === null) {
      return response;
    }
    const grantType = form.get("grant_type");
    let ids: { userId: string; grantId: string } | null = null;
    if (grantType === null && form.has("token")) {
      // RFC 7009 revocation: the library answers 200 whatever it did.
      ids = tokenIds(form.get("token"));
    } else if (grantType === "authorization_code" && !response.ok) {
      // A replayed code revokes its grant inside the library.
      ids = tokenIds(form.get("code"));
    }
    if (ids !== null) {
      const work = reconcile(env, ids);
      if (typeof ctx.waitUntil === "function") {
        ctx.waitUntil(work);
      } else {
        await work;
      }
    }
    return response;
  };
}
