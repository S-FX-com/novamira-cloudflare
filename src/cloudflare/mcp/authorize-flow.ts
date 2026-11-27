// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The interactive half of the MCP authorization server: `GET /authorize`,
 * `POST /authorize` and `GET /oauth/entra/callback`.
 *
 * The flow, in the order the human experiences it:
 *
 * 1. **`GET /authorize`**: the OAuth library validates the client request
 *    (client, exact redirect URI, PKCE S256, resource), then the human gets the
 *    consent page. Anonymous; rate-limited and pre-checked by `front.ts` and
 *    `client-policy.ts`.
 * 2. **`POST /authorize`**: the human ticked scopes and pressed Allow. The
 *    stored request is recovered through the library's single-use,
 *    browser-bound consent handle with **no `scope` option**
 *    (`approveConsent` can *widen* a grant if given one); the granted scope is
 *    computed here as requested ∩ offered ∩ ticked and can never exceed what
 *    the client asked for. The narrowed request is parked with the library's
 *    `beginUpstream` (its `state` is bound to the browser by a `__Host-`
 *    cookie), the PKCE verifier and `nonce` are sealed into a second cookie
 *    under a key derived from `SESSION_SIGNING_KEY` (so they are in no storage
 *    at all), and the browser is sent to the **tenant-pinned** Entra
 *    authorization endpoint with `scope=openid profile offline_access`.
 * 3. **`GET /oauth/entra/callback`**: the library recovers the request (cookie
 *    binding, single use), our cookie yields the verifier and `nonce`, the code
 *    is redeemed, and the ID token goes through the same `validateIdToken` the
 *    dashboard uses (tenant pin, member account, UPN domain deny-filter,
 *    optional roles). Only then is the grant created
 *    (`completeAuthorization`, `userId` = the Entra `oid`) with Entra's refresh
 *    token in the **encrypted** props, and the browser is redirected to the
 *    client with its authorization code.
 *
 * Consent is **always asked**: nothing is remembered (no `remember`, no
 * `isConsentRemembered`).
 *
 * Order note: the task text for this package put Entra sign-in before the
 * consent page; the library's helpers, DESIGN §3 (`finishUpstream` cookie
 * binding) and the spike run consent first, which also keeps the verified
 * identity and Entra's refresh token out of any page or cookie that has to
 * survive a consent round trip. The human still consents per client and per
 * scope before anything is sent to Microsoft.
 */

import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type AuthRequest,
} from "@cloudflare/workers-oauth-provider";
import type { AuthConfig } from "../auth/config.js";
import { clearCookie, readCookie, setCookie } from "../auth/cookies.js";
import {
  defaultClock,
  defaultRandomBytes,
  hexEncode,
  randomToken,
  timingSafeEqualText,
  utf8Encode,
  type Clock,
  type RandomBytes,
} from "../auth/encoding.js";
import {
  buildMcpUpstreamAuthorizeUrl,
  exchangeAuthorizationCode,
  validateIdToken,
} from "../auth/entra.js";
import { AuthDenied } from "../auth/errors.js";
import type { FetchLike } from "../auth/http.js";
import type { JwksProvider } from "../auth/jwt.js";
import { codeChallengeS256, newCodeVerifier } from "../auth/pkce.js";
import { openJson, sealJson } from "../auth/seal.js";
import { SECURITY_HEADERS } from "../http/guards.js";
import {
  effectiveRequestedScopes,
  grantedScopes,
  normalizeHqScopes,
} from "../../mcp/scopes.js";
import { checkClientId } from "./client-policy.js";
import {
  CONSENT_CSP,
  deniedStatus,
  problemStatus,
  renderConsentPage,
  renderDeniedPage,
  renderProblemPage,
  type AuthorizeProblem,
} from "./consent-page.js";
import type { McpOAuthConfig } from "./config.js";
import { emitEvent, type McpOAuthEventSink } from "./events.js";
import type { GrantProps } from "./props.js";
import type { McpEnv } from "./types.js";

/**
 * The sealed cookie that holds the upstream PKCE verifier and nonce. One cookie
 * per transaction (the name carries a hash prefix of the Entra `state`), as the
 * library does for its own binding cookies: a second authorization started in
 * the same browser (another tab, another client) must not overwrite the first
 * one's.
 */
export const MCP_UPSTREAM_COOKIE_PREFIX = "__Host-hq_mcp_up";

export async function upstreamCookieName(state: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", utf8Encode(state)),
  );
  return `${MCP_UPSTREAM_COOKIE_PREFIX}-${hexEncode(digest).slice(0, 16)}`;
}
export const MCP_UPSTREAM_SEAL_LABEL =
  "novamira-hq/mcp-upstream-transaction/v1";
const UPSTREAM_TTL_MS = 10 * 60 * 1000;
const MAX_FORM_BYTES = 4096;

export interface McpAuthorizeDependencies {
  readonly auth: AuthConfig;
  readonly mcp: McpOAuthConfig;
  /** One cache per isolate: see `createJwksCache`. */
  readonly jwks: JwksProvider;
  /** The outbound fetch for Entra (injected in tests; a wrapper in production). */
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly random?: RandomBytes;
  readonly onEvent?: McpOAuthEventSink;
}

/* -------------------------------------------------------------------------- */
/* Responses                                                                   */
/* -------------------------------------------------------------------------- */

function pageHeaders(base: Headers | undefined, contentType?: string): Headers {
  const headers = new Headers(base);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  headers.set("Content-Security-Policy", CONSENT_CSP);
  headers.set("Cache-Control", "no-store");
  if (contentType !== undefined) {
    headers.set("Content-Type", contentType);
  }
  return headers;
}

function htmlResponse(
  status: number,
  markup: string,
  base?: Headers,
): Response {
  return new Response(markup, {
    status,
    headers: pageHeaders(base, "text/html; charset=utf-8"),
  });
}

function redirectResponse(location: string, base?: Headers): Response {
  const headers = pageHeaders(base);
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}

function problemResponse(problem: AuthorizeProblem, base?: Headers): Response {
  return htmlResponse(problemStatus(problem), renderProblemPage(problem), base);
}

function methodNotAllowed(allow: string): Response {
  const headers = pageHeaders(undefined, "text/plain; charset=utf-8");
  headers.set("Allow", allow);
  return new Response("Method not allowed.", { status: 405, headers });
}

/* -------------------------------------------------------------------------- */
/* Shared pieces                                                               */
/* -------------------------------------------------------------------------- */

function helpersOf(env: McpEnv): NonNullable<McpEnv["OAUTH_PROVIDER"]> {
  const helpers = env.OAUTH_PROVIDER;
  if (helpers === undefined) {
    // A wiring bug (the route ran outside provider.fetch), never user input.
    throw new TypeError("OAUTH_PROVIDER helpers are not available.");
  }
  return helpers;
}

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/** Read an urlencoded form of at most `maxBytes`; `null` when it is not one. */
async function readForm(
  request: Request,
  maxBytes: number,
): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type") ?? "";
  if (
    !type.toLowerCase().startsWith("application/x-www-form-urlencoded") ||
    request.body === null
  ) {
    return null;
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return new URLSearchParams(text + decoder.decode());
}

/**
 * Turn an exception of the authorize flow into a page. `AuthorizationError`
 * with a `redirectTo` is the library saying the client and its exact redirect
 * URI were validated, so the error goes back to the client; everything else is
 * rendered locally and says nothing specific.
 */
function failureResponse(
  error: unknown,
  deps: McpAuthorizeDependencies,
  stage: "request" | "resume",
  base?: Headers,
): Response {
  if (error instanceof AuthorizationError) {
    emitEvent(deps.onEvent, {
      type: "authorize_rejected",
      reason: `authorization_error:${error.code}`,
    });
    if (error.redirectTo !== undefined) {
      return redirectResponse(error.redirectTo, base);
    }
    return problemResponse(
      stage === "resume" ? "expired" : "invalid_request",
      base,
    );
  }
  if (error instanceof CimdFetchError) {
    emitEvent(deps.onEvent, {
      type: "authorize_rejected",
      reason: `client_metadata:${error.reason}`,
    });
    return problemResponse("client_unverified", base);
  }
  emitEvent(deps.onEvent, {
    type: "authorize_rejected",
    reason: `internal:${error instanceof Error ? error.name : "unknown"}`,
  });
  return problemResponse("unavailable", base);
}

/* -------------------------------------------------------------------------- */
/* GET /authorize                                                              */
/* -------------------------------------------------------------------------- */

export async function handleAuthorizeGet(
  request: Request,
  env: McpEnv,
  deps: McpAuthorizeDependencies,
): Promise<Response> {
  const verdict = checkClientId(
    new URL(request.url).searchParams.getAll("client_id"),
    {
      trustedClientHosts: deps.mcp.trustedClientHosts,
    },
  );
  if (!verdict.ok) {
    emitEvent(deps.onEvent, {
      type: "authorize_rejected",
      reason: `client_policy:${verdict.reason}`,
    });
    return problemResponse(
      verdict.reason === "host_not_trusted" || verdict.reason === "bad_host"
        ? "client_unverified"
        : "invalid_request",
    );
  }
  try {
    const oauth = helpersOf(env);
    const authRequest = await oauth.parseAuthRequest(request);
    // Describe first: a failed client lookup then leaves nothing in KV.
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    emitEvent(deps.onEvent, {
      type: "consent_shown",
      clientId: authRequest.clientId,
    });
    const page = htmlResponse(
      200,
      renderConsentPage({
        clientId: details.clientId,
        clientName: details.clientName,
        clientDomain: details.clientDomain,
        redirectHost: details.redirectHost,
        redirectIsLoopback: details.redirectIsLoopback,
        scopes: effectiveRequestedScopes(authRequest.scope),
        handle: consent.handle,
      }),
      consent.headers,
    );
    // The dashboard's `Referrer-Policy: no-referrer` would make a browser send
    // `Origin: null` on this page's same-origin form post (Fetch: a navigation
    // under `no-referrer` serialises its Origin as null), which the Origin
    // checks then refuse. `same-origin` keeps the real Origin for the post and
    // still sends no Referer to Microsoft or the client. The page repeats it as
    // a <meta> so a layer that re-applies the standard headers cannot undo it.
    page.headers.set("Referrer-Policy", "same-origin");
    return page;
  } catch (error) {
    return failureResponse(error, deps, "request");
  }
}

/* -------------------------------------------------------------------------- */
/* POST /authorize                                                             */
/* -------------------------------------------------------------------------- */

interface UpstreamSeal {
  readonly v: 1;
  /** The library's `state` for this transaction. */
  readonly s: string;
  /** PKCE verifier. */
  readonly c: string;
  readonly n: string;
  readonly e: number;
}

const OPAQUE = /^[A-Za-z0-9_-]{16,128}$/u;

function parseUpstreamSeal(value: unknown): UpstreamSeal | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const { v, s, c, n, e } = value as Record<string, unknown>;
  if (
    v !== 1 ||
    typeof s !== "string" ||
    !OPAQUE.test(s) ||
    typeof c !== "string" ||
    !OPAQUE.test(c) ||
    typeof n !== "string" ||
    !OPAQUE.test(n) ||
    typeof e !== "number" ||
    !Number.isFinite(e)
  ) {
    return null;
  }
  return { v: 1, s, c, n, e };
}

export async function handleAuthorizePost(
  request: Request,
  env: McpEnv,
  deps: McpAuthorizeDependencies,
): Promise<Response> {
  // Defence in depth next to the handle's browser binding: a consent decision
  // must come from this origin's own page.
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (
    (origin !== null && origin !== deps.mcp.origin) ||
    (site !== null && site !== "same-origin")
  ) {
    emitEvent(deps.onEvent, { type: "authorize_rejected", reason: "csrf" });
    return problemResponse("csrf");
  }
  const form = await readForm(request, MAX_FORM_BYTES);
  const handle = form === null ? null : single(form, "handle");
  const decision = form === null ? null : single(form, "decision");
  if (
    form === null ||
    handle === null ||
    handle === "" ||
    (decision !== "approve" && decision !== "deny")
  ) {
    emitEvent(deps.onEvent, {
      type: "authorize_rejected",
      reason: "bad_form",
    });
    return problemResponse("invalid_request");
  }

  try {
    const oauth = helpersOf(env);
    if (decision === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      emitEvent(deps.onEvent, {
        type: "consent_denied",
        clientId: denied.request.clientId,
      });
      return redirectResponse(denied.redirectTo, denied.headers);
    }

    // No `scope` option: the stored request keeps exactly what the client
    // asked for, and the grant is computed here from it.
    const approved = await oauth.approveConsent(request, handle);
    const granted = grantedScopes(approved.request.scope, form.getAll("scope"));
    if (granted.length === 0) {
      // Allow with nothing ticked is a refusal.
      emitEvent(deps.onEvent, {
        type: "consent_denied",
        clientId: approved.request.clientId,
      });
      return redirectResponse(
        authorizationErrorRedirect(
          approved.request,
          "access_denied",
          "No access was granted.",
        ),
        approved.headers,
      );
    }
    emitEvent(deps.onEvent, {
      type: "consent_approved",
      clientId: approved.request.clientId,
      scopes: granted,
    });

    const random = deps.random ?? defaultRandomBytes;
    const now = (deps.now ?? defaultClock)();
    const verifier = newCodeVerifier(random);
    const nonce = randomToken(random, 32);
    const narrowed: AuthRequest = { ...approved.request, scope: [...granted] };
    const upstream = await oauth.beginUpstream(narrowed, {
      headers: approved.headers,
    });
    const sealed = await sealJson(
      deps.auth.sessionKey,
      MCP_UPSTREAM_SEAL_LABEL,
      {
        v: 1,
        s: upstream.state,
        c: verifier,
        n: nonce,
        e: now + UPSTREAM_TTL_MS,
      },
      random,
    );
    upstream.headers.append(
      "Set-Cookie",
      setCookie(
        await upstreamCookieName(upstream.state),
        sealed,
        UPSTREAM_TTL_MS / 1000,
      ),
    );
    return redirectResponse(
      buildMcpUpstreamAuthorizeUrl(deps.auth, {
        state: upstream.state,
        nonce,
        codeChallenge: await codeChallengeS256(verifier),
      }),
      upstream.headers,
    );
  } catch (error) {
    return failureResponse(error, deps, "resume");
  }
}

/* -------------------------------------------------------------------------- */
/* GET /oauth/entra/callback                                                   */
/* -------------------------------------------------------------------------- */

async function openUpstreamSeal(
  request: Request,
  state: string | null,
  deps: McpAuthorizeDependencies,
): Promise<UpstreamSeal> {
  const sealed =
    state === null
      ? null
      : readCookie(
          request.headers.get("cookie"),
          await upstreamCookieName(state),
        );
  if (sealed === null) {
    throw new AuthDenied("login_expired", "login_cookie_missing");
  }
  const value = parseUpstreamSeal(
    await openJson(deps.auth.sessionKey, MCP_UPSTREAM_SEAL_LABEL, sealed),
  );
  if (value === null) {
    throw new AuthDenied("state_invalid", "login_cookie_invalid");
  }
  if ((deps.now ?? defaultClock)() >= value.e) {
    throw new AuthDenied("login_expired", "login_expired");
  }
  if (state === null || !timingSafeEqualText(state, value.s)) {
    throw new AuthDenied("state_invalid", "state_mismatch");
  }
  return value;
}

export async function handleUpstreamCallback(
  request: Request,
  env: McpEnv,
  deps: McpAuthorizeDependencies,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = single(params, "state");
  const cookieName = state === null ? null : await upstreamCookieName(state);
  const oauth = helpersOf(env);
  let resumed: Awaited<ReturnType<typeof oauth.finishUpstream>>;
  try {
    resumed = await oauth.finishUpstream(request);
  } catch (error) {
    const headers = new Headers();
    if (cookieName !== null) {
      headers.append("Set-Cookie", clearCookie(cookieName));
    }
    return failureResponse(error, deps, "resume", headers);
  }
  const { request: original } = resumed;
  // Every response from here on clears both transaction cookies.
  const cookies = resumed.headers;
  if (cookieName !== null) {
    cookies.append("Set-Cookie", clearCookie(cookieName));
  }

  try {
    const seal = await openUpstreamSeal(request, state, deps);

    if (params.getAll("error").length > 0) {
      // Cancelled or refused at Microsoft. Only the OAuth `error` literal is
      // ever looked at, never Entra's free-text description.
      const literal = params.get("error") ?? "";
      emitEvent(deps.onEvent, {
        type: "upstream_cancelled",
        cause: /^[a-z][a-z0-9_]{0,63}$/u.test(literal) ? literal : "unknown",
      });
      return redirectResponse(
        authorizationErrorRedirect(original, "access_denied"),
        cookies,
      );
    }

    const code = single(params, "code");
    if (code === null) {
      throw new AuthDenied("state_invalid", "code_missing");
    }
    const exchanged = await exchangeAuthorizationCode(
      deps.auth,
      { code, codeVerifier: seal.c, flow: "mcp" },
      deps.fetch === undefined ? {} : { fetch: deps.fetch },
    );
    const clock = deps.now ?? defaultClock;
    const principal = await validateIdToken(exchanged.idToken, {
      config: deps.auth,
      jwks: deps.jwks,
      nonce: seal.n,
      now: clock(),
    });
    if (exchanged.refreshToken === undefined) {
      // exchangeAuthorizationCode guarantees one for the mcp flow.
      throw new AuthDenied("idp_error", "exchange_response_invalid");
    }

    // Re-intersect: whatever was parked can only narrow, never widen.
    const scopes = normalizeHqScopes(original.scope);
    if (scopes.length === 0) {
      return redirectResponse(
        authorizationErrorRedirect(original, "access_denied"),
        cookies,
      );
    }
    const props: GrantProps = {
      v: 1,
      tid: principal.tid,
      oid: principal.oid,
      ...(principal.upn === null ? {} : { upn: principal.upn }),
      ...(principal.name === null ? {} : { name: principal.name }),
      authorizedAt: clock(),
      entraRefreshToken: exchanged.refreshToken,
    };
    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: principal.oid,
      metadata: {},
      scope: scopes,
      props,
    });
    emitEvent(deps.onEvent, {
      type: "authorized",
      principalKey: principal.key,
      clientId: original.clientId,
      scopes,
    });
    return redirectResponse(redirectTo, cookies);
  } catch (error) {
    if (error instanceof AuthDenied) {
      emitEvent(deps.onEvent, {
        type: "upstream_denied",
        code: error.code,
        reason: error.reason,
        diagnostics: error.diagnostics,
      });
      return htmlResponse(
        deniedStatus(error),
        renderDeniedPage(error),
        cookies,
      );
    }
    if (
      error instanceof AuthorizationError ||
      error instanceof CimdFetchError
    ) {
      return failureResponse(error, deps, "resume", cookies);
    }
    emitEvent(deps.onEvent, {
      type: "upstream_denied",
      code: "internal_error",
      reason: "internal",
      diagnostics: {},
      errorName: error instanceof Error ? error.name : "unknown",
    });
    return problemResponse("unavailable", cookies);
  }
}

/** The routes this module serves (everything else is not the authorize flow's). */
export function isAuthorizeFlowRoute(
  method: string,
  pathname: string,
): boolean {
  return (
    (pathname === "/authorize" && (method === "GET" || method === "POST")) ||
    (pathname === "/oauth/entra/callback" && method === "GET")
  );
}

export { methodNotAllowed };
