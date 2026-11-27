// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure request guards for the hosted Worker (DESIGN §3, "Request guards").
 *
 * These replace the desktop app's loopback guards; they do not delete them. A
 * guard inspects a request and returns `null` (pass) or a {@link GuardFailure};
 * it never reads a body, never touches storage, never logs.
 *
 * - **Host** must equal the configured public host exactly (421 otherwise). The
 *   OAuth provider library does *not* check `Host` (its metadata `issuer`
 *   follows the request), so this runs first, in front of it.
 * - **Origin**, when present, must equal the public origin exactly. The opaque
 *   value `null` and an empty value are "present", and rejected.
 * - **Sec-Fetch-Site**: `/_dashboard/*` requires `same-origin` (absent is
 *   rejected too). Elsewhere a missing header passes (MCP and other non-browser
 *   clients send none), `same-origin` passes, and `none` / `same-site` /
 *   `cross-site` pass only for a top-level GET navigation, so a link in Outlook
 *   or Teams works but a cross-site form post or subresource fetch does not.
 *
 * The §9 Origin allow-list for `/mcp` is a different policy from
 * {@link checkOrigin} and belongs to the MCP handler; {@link runGuards}
 * therefore applies only `checkHost` to the OAuth/MCP protocol endpoints.
 */

export type GuardCode =
  "host_rejected" | "origin_rejected" | "fetch_site_rejected";

export interface GuardFailure {
  readonly status: 403 | 421;
  readonly code: GuardCode;
}

/** The slice of a `Request` the guards read (a real `Request` satisfies it). */
export interface GuardRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: { get(name: string): string | null };
}

const HOST_FAILURE: GuardFailure = Object.freeze({
  status: 421,
  code: "host_rejected",
});
const ORIGIN_FAILURE: GuardFailure = Object.freeze({
  status: 403,
  code: "origin_rejected",
});
const FETCH_SITE_FAILURE: GuardFailure = Object.freeze({
  status: 403,
  code: "fetch_site_rejected",
});

function pathnameOf(request: GuardRequest): string | null {
  try {
    return new URL(request.url).pathname;
  } catch {
    return null;
  }
}

/** Is this path the dashboard's fragment/API namespace? */
export function isDashboardPath(pathname: string): boolean {
  return pathname === "/_dashboard" || pathname.startsWith("/_dashboard/");
}

/**
 * `Host` must equal the public origin's host exactly. Both the request URL's
 * host and the `Host` header (when the runtime exposes one) are compared, so a
 * mismatch in either is a 421. No normalisation is applied to the header: a
 * trailing dot, an explicit default port or a different case is "different".
 */
export function checkHost(
  request: GuardRequest,
  publicOrigin: string,
): GuardFailure | null {
  let expected: string;
  let actual: string;
  try {
    expected = new URL(publicOrigin).host;
    actual = new URL(request.url).host;
  } catch {
    return HOST_FAILURE;
  }
  if (actual !== expected) {
    return HOST_FAILURE;
  }
  const header = request.headers.get("host");
  if (header !== null && header !== expected) {
    return HOST_FAILURE;
  }
  return null;
}

/** A present `Origin` must equal the public origin exactly (`null` is rejected). */
export function checkOrigin(
  request: GuardRequest,
  publicOrigin: string,
): GuardFailure | null {
  const origin = request.headers.get("origin");
  if (origin === null) {
    return null;
  }
  return origin === publicOrigin ? null : ORIGIN_FAILURE;
}

/** See the module comment for the exact policy. */
export function checkFetchSite(request: GuardRequest): GuardFailure | null {
  const pathname = pathnameOf(request);
  if (pathname === null) {
    return FETCH_SITE_FAILURE;
  }
  const site = request.headers.get("sec-fetch-site");
  if (isDashboardPath(pathname)) {
    return site === "same-origin" ? null : FETCH_SITE_FAILURE;
  }
  if (site === null || site === "same-origin") {
    return null;
  }
  if (site !== "none" && site !== "same-site" && site !== "cross-site") {
    return FETCH_SITE_FAILURE;
  }
  // Only a top-level GET navigation may arrive from outside this origin.
  const method = request.method;
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");
  const navigation =
    (method === "GET" || method === "HEAD") &&
    (mode === null || mode === "navigate") &&
    (dest === null || dest === "document");
  return navigation ? null : FETCH_SITE_FAILURE;
}

/**
 * Endpoints called by non-browser OAuth/MCP clients, where `Origin` and
 * `Sec-Fetch-*` policies are owned by the OAuth provider and the MCP handler.
 */
export function isProtocolPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/oauth/token" ||
    pathname === "/oauth/register" ||
    pathname.startsWith("/.well-known/")
  );
}

/**
 * Host first, always; then Origin and Sec-Fetch-Site for everything except the
 * protocol endpoints (see {@link isProtocolPath}).
 */
export function runGuards(
  request: GuardRequest,
  publicOrigin: string,
): GuardFailure | null {
  const host = checkHost(request, publicOrigin);
  if (host !== null) {
    return host;
  }
  const pathname = pathnameOf(request);
  if (pathname === null) {
    return HOST_FAILURE;
  }
  if (isProtocolPath(pathname)) {
    return null;
  }
  return checkOrigin(request, publicOrigin) ?? checkFetchSite(request);
}

/**
 * The security headers every response carries: the desktop dashboard's set,
 * verbatim (`src/web/responses.ts`). `'unsafe-eval'` is there because Datastar
 * evaluates its expressions; `'unsafe-inline'` must never be added. A contract
 * test asserts this equals the desktop constant, so the two cannot drift.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze(
  {
    "X-Novamira-HQ-Dashboard": "1",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
  },
);

const GUARD_MESSAGES: Readonly<Record<GuardCode, string>> = Object.freeze({
  host_rejected: "Misdirected request.",
  origin_rejected: "Request rejected.",
  fetch_site_rejected: "Request rejected.",
});

/** A uniform, body-less-of-detail response for a failed guard. */
export function guardFailureResponse(failure: GuardFailure): Response {
  return new Response(GUARD_MESSAGES[failure.code], {
    status: failure.status,
    headers: {
      ...SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/* -------------------------------------------------------------------------- */
/* The anonymous route set                                                     */
/* -------------------------------------------------------------------------- */

export interface AnonymousRoute {
  readonly method: "GET" | "POST";
  /** Exact, case-sensitive path. No prefixes, no trailing-slash tolerance. */
  readonly path: string;
  readonly purpose: string;
}

/**
 * The exact pre-authentication route set of DESIGN §3. Everything else needs a
 * valid session (dashboard) or a valid library-issued bearer token (`/mcp`).
 * A contract test asserts this list is *exactly* this and no larger; widening
 * it is a security decision, not a refactor.
 *
 * `POST /oauth/register` (dynamic client registration) is listed because it
 * must be reachable without a session *when enabled*; it is off by default and
 * the Worker answers 404 for it until an operator turns it on.
 */
export const ANONYMOUS_ROUTES: readonly AnonymousRoute[] = Object.freeze(
  [
    {
      method: "GET",
      path: "/auth/login",
      purpose: "start of the sign-in flow",
    },
    { method: "GET", path: "/auth/callback", purpose: "Entra redirect target" },
    {
      method: "GET",
      path: "/auth/signed-out",
      purpose: "post-logout landing page",
    },
    {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
      purpose: "MCP resource discovery (RFC 9728)",
    },
    {
      method: "GET",
      path: "/.well-known/oauth-authorization-server",
      purpose: "authorization-server metadata (RFC 8414)",
    },
    {
      method: "POST",
      path: "/oauth/token",
      purpose: "OAuth token endpoint, including revocation",
    },
    { method: "GET", path: "/authorize", purpose: "MCP authorization request" },
    { method: "POST", path: "/authorize", purpose: "MCP consent submission" },
    {
      method: "GET",
      path: "/oauth/entra/callback",
      purpose: "MCP upstream (Entra) callback",
    },
    {
      method: "POST",
      path: "/oauth/register",
      purpose: "dynamic client registration (off by default)",
    },
  ].map((route) => Object.freeze(route) as AnonymousRoute),
);

/** Is `METHOD path` on the anonymous list? Exact match on both. */
export function isAnonymousRoute(method: string, pathname: string): boolean {
  return ANONYMOUS_ROUTES.some(
    (route) => route.method === method && route.path === pathname,
  );
}
