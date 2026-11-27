// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ANONYMOUS_ROUTES,
  SECURITY_HEADERS,
  checkFetchSite,
  checkHost,
  checkOrigin,
  guardFailureResponse,
  isAnonymousRoute,
  isDashboardPath,
  isProtocolPath,
  runGuards,
} from "../dist/cloudflare/http/guards.js";
import { SECURITY_HEADERS as DESKTOP_SECURITY_HEADERS } from "../dist/web/responses.js";

const ORIGIN = "https://hq.s-fx.com";

function req(path, { method = "GET", headers = {}, base = ORIGIN } = {}) {
  return new Request(`${base}${path}`, { method, headers });
}

/** A request-shaped object, for headers `Request` will not let a test set (Host). */
function shaped(url, headers = {}, method = "GET") {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    url,
    method,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
  };
}

/* -------------------------------------------------------------------------- */
/* Host                                                                        */
/* -------------------------------------------------------------------------- */

test("Host must equal the public host exactly, else 421", () => {
  assert.equal(checkHost(req("/"), ORIGIN), null);
  assert.equal(
    checkHost(shaped(`${ORIGIN}/x`, { host: "hq.s-fx.com" }), ORIGIN),
    null,
  );
  const refused = [
    shaped("https://evil.example/", {}),
    shaped("https://evil.example/", { host: "hq.s-fx.com" }),
    shaped(`${ORIGIN}/`, { host: "evil.example" }),
    shaped(`${ORIGIN}/`, { host: "hq.s-fx.com:443" }),
    shaped(`${ORIGIN}/`, { host: "HQ.S-FX.COM" }),
    shaped(`${ORIGIN}/`, { host: "hq.s-fx.com." }),
    shaped(`${ORIGIN}/`, { host: "hq.s-fx.com, evil.example" }),
    shaped(`${ORIGIN}/`, { host: "" }),
    shaped("https://hq.s-fx.com:8443/", {}),
    shaped("https://sub.hq.s-fx.com/", {}),
    shaped("https://hq.s-fx.com.evil.example/", {}),
    shaped("not a url", {}),
  ];
  for (const request of refused) {
    assert.deepEqual(
      checkHost(request, ORIGIN),
      { status: 421, code: "host_rejected" },
      request.url,
    );
  }
});

test("a public origin with a port is matched with its port", () => {
  const origin = "https://hq.s-fx.com:8443";
  assert.equal(checkHost(req("/", { base: origin }), origin), null);
  assert.equal(checkHost(req("/"), origin)?.status, 421);
});

/* -------------------------------------------------------------------------- */
/* Origin                                                                      */
/* -------------------------------------------------------------------------- */

test("a present Origin must equal the public origin; null and empty are present", () => {
  assert.equal(checkOrigin(req("/x"), ORIGIN), null, "absent is fine");
  assert.equal(
    checkOrigin(req("/x", { headers: { origin: ORIGIN } }), ORIGIN),
    null,
  );
  for (const origin of [
    "null",
    "",
    "http://hq.s-fx.com",
    "https://evil.example",
    "https://hq.s-fx.com/",
    "https://hq.s-fx.com:8443",
    "https://sub.hq.s-fx.com",
    "https://HQ.S-FX.COM",
    `${ORIGIN}, https://evil.example`,
  ]) {
    assert.deepEqual(
      checkOrigin(shaped(`${ORIGIN}/x`, { origin }), ORIGIN),
      { status: 403, code: "origin_rejected" },
      JSON.stringify(origin),
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Sec-Fetch-Site                                                              */
/* -------------------------------------------------------------------------- */

const site = (value, extra = {}) => ({
  headers: { "sec-fetch-site": value, ...extra },
});

test("/_dashboard requires Sec-Fetch-Site same-origin; absent is rejected", () => {
  assert.equal(
    checkFetchSite(req("/_dashboard/sites", site("same-origin"))),
    null,
  );
  assert.equal(checkFetchSite(req("/_dashboard", site("same-origin"))), null);
  const rejected = { status: 403, code: "fetch_site_rejected" };
  for (const value of ["none", "cross-site", "same-site", "bogus", ""]) {
    assert.deepEqual(
      checkFetchSite(req("/_dashboard/sites", site(value))),
      rejected,
      value,
    );
    assert.deepEqual(
      checkFetchSite(
        req(
          "/_dashboard/sites",
          site(value, {
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          }),
        ),
      ),
      rejected,
      `${value} even as a navigation`,
    );
  }
  assert.deepEqual(
    checkFetchSite(req("/_dashboard/sites")),
    rejected,
    "absent header",
  );
  assert.deepEqual(
    checkFetchSite(
      req("/_dashboard/sites", { method: "POST", ...site("cross-site") }),
    ),
    rejected,
  );
  assert.equal(isDashboardPath("/_dashboard/x"), true);
  assert.equal(isDashboardPath("/_dashboardx"), false);
  assert.equal(isDashboardPath("/x/_dashboard/y"), false);
});

test("pages: a missing header passes (MCP clients send none); same-origin passes", () => {
  assert.equal(checkFetchSite(req("/")), null);
  assert.equal(checkFetchSite(req("/", site("same-origin"))), null);
  assert.equal(
    checkFetchSite(req("/sites", { method: "POST", ...site("same-origin") })),
    null,
  );
});

test("top-level GET navigations from outside are allowed for pages (Outlook and Teams links)", () => {
  const navigation = {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  for (const value of ["none", "cross-site", "same-site"]) {
    assert.equal(
      checkFetchSite(req("/sites", site(value, navigation))),
      null,
      value,
    );
    assert.equal(
      checkFetchSite(req("/sites", site(value))),
      null,
      `${value} with no mode/dest`,
    );
    assert.equal(
      checkFetchSite(
        req("/sites", { method: "HEAD", ...site(value, navigation) }),
      ),
      null,
    );
    // Entra's redirect back to the callback is a cross-site top-level navigation.
    assert.equal(
      checkFetchSite(
        req("/auth/callback?code=x&state=y", site("cross-site", navigation)),
      ),
      null,
    );
  }
});

test("anything else from outside is rejected: forms, fetches, subresources, odd values", () => {
  const rejected = { status: 403, code: "fetch_site_rejected" };
  const navigation = {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
  for (const value of ["none", "cross-site", "same-site"]) {
    assert.deepEqual(
      checkFetchSite(
        req("/sites", { method: "POST", ...site(value, navigation) }),
      ),
      rejected,
      `${value} POST navigation (cross-site form post)`,
    );
    assert.deepEqual(
      checkFetchSite(
        req("/authorize", { method: "POST", ...site(value, navigation) }),
      ),
      rejected,
    );
    assert.deepEqual(
      checkFetchSite(req("/sites", site(value, { "sec-fetch-mode": "cors" }))),
      rejected,
      `${value} cors fetch`,
    );
    assert.deepEqual(
      checkFetchSite(
        req(
          "/sites",
          site(value, {
            "sec-fetch-mode": "no-cors",
            "sec-fetch-dest": "script",
          }),
        ),
      ),
      rejected,
    );
    assert.deepEqual(
      checkFetchSite(
        req(
          "/sites",
          site(value, {
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "iframe",
          }),
        ),
      ),
      rejected,
      `${value} iframe`,
    );
    assert.deepEqual(
      checkFetchSite(req("/sites", site(value, { "sec-fetch-dest": "image" }))),
      rejected,
    );
    assert.deepEqual(
      checkFetchSite(req("/sites", { method: "PUT", ...site(value) })),
      rejected,
    );
  }
  assert.deepEqual(checkFetchSite(req("/sites", site("bogus"))), rejected);
  assert.deepEqual(checkFetchSite(req("/sites", site(""))), rejected);
});

/* -------------------------------------------------------------------------- */
/* runGuards                                                                   */
/* -------------------------------------------------------------------------- */

test("runGuards: Host first, then Origin and Sec-Fetch-Site; protocol endpoints get Host only", () => {
  assert.equal(runGuards(req("/sites"), ORIGIN), null);
  assert.equal(
    runGuards(
      req("/_dashboard/sites", site("same-origin", { origin: ORIGIN })),
      ORIGIN,
    ),
    null,
  );

  // Host wins, even on a protocol endpoint and even when everything else is also wrong.
  const wrongHost = shaped(
    "https://evil.example/oauth/token",
    { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    "POST",
  );
  assert.equal(runGuards(wrongHost, ORIGIN).status, 421);
  const wrongHostAndOrigin = shaped("https://evil.example/_dashboard/x", {
    origin: "https://evil.example",
  });
  assert.equal(runGuards(wrongHostAndOrigin, ORIGIN).code, "host_rejected");

  assert.equal(
    runGuards(
      req(
        "/_dashboard/x",
        site("same-origin", { origin: "https://evil.example" }),
      ),
      ORIGIN,
    ).code,
    "origin_rejected",
  );
  assert.equal(
    runGuards(req("/_dashboard/x", site("cross-site")), ORIGIN).code,
    "fetch_site_rejected",
  );

  // The OAuth/MCP protocol endpoints are called by non-browser clients: only Host applies here.
  for (const path of [
    "/mcp",
    "/mcp/x",
    "/oauth/token",
    "/oauth/register",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    assert.equal(isProtocolPath(path), true, path);
    const request = req(path, {
      method: "POST",
      headers: { origin: "https://claude.ai", "sec-fetch-site": "cross-site" },
    });
    assert.equal(runGuards(request, ORIGIN), null, path);
  }
  for (const path of [
    "/authorize",
    "/oauth/entra/callback",
    "/auth/login",
    "/auth/logout",
    "/",
    "/oauth/token/x",
    "/mcpx",
  ]) {
    assert.equal(isProtocolPath(path), false, path);
  }
  // A browser form post to the consent page from another site is blocked.
  const forged = req("/authorize", {
    method: "POST",
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  assert.equal(runGuards(forged, ORIGIN).status, 403);
});

test("a failed guard answers with a uniform, detail-free response carrying the security headers", async () => {
  for (const failure of [
    { status: 421, code: "host_rejected" },
    { status: 403, code: "origin_rejected" },
    { status: 403, code: "fetch_site_rejected" },
  ]) {
    const response = guardFailureResponse(failure);
    assert.equal(response.status, failure.status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(
      response.headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    assert.match(
      response.headers.get("content-security-policy"),
      /^default-src 'self'/u,
    );
    const body = await response.text();
    assert.ok(body.length < 40);
    assert.ok(!body.includes("hq.s-fx.com"));
  }
});

test("the security headers are the desktop dashboard's, verbatim", () => {
  assert.deepEqual({ ...SECURITY_HEADERS }, { ...DESKTOP_SECURITY_HEADERS });
  assert.ok(
    !SECURITY_HEADERS["Content-Security-Policy"].includes("'unsafe-inline'"),
  );
  assert.ok(Object.isFrozen(SECURITY_HEADERS));
});

/* -------------------------------------------------------------------------- */
/* The anonymous route set                                                     */
/* -------------------------------------------------------------------------- */

// DESIGN §3, "The exact anonymous (pre-authentication) route set". Widening this
// list is a security decision: update the design, then this test, together.
const DESIGN_ANONYMOUS = [
  "GET /auth/login",
  "GET /auth/callback",
  "GET /auth/signed-out",
  "GET /.well-known/oauth-protected-resource/mcp",
  "GET /.well-known/oauth-authorization-server",
  "POST /oauth/token",
  "GET /authorize",
  "POST /authorize",
  "GET /oauth/entra/callback",
  "POST /oauth/register",
];

test("the anonymous route set is exactly the DESIGN §3 table and no larger", () => {
  const actual = ANONYMOUS_ROUTES.map(
    (route) => `${route.method} ${route.path}`,
  ).sort();
  assert.deepEqual(actual, [...DESIGN_ANONYMOUS].sort());
  assert.equal(new Set(actual).size, actual.length, "no duplicates");
  assert.ok(Object.isFrozen(ANONYMOUS_ROUTES));
  assert.ok(ANONYMOUS_ROUTES.every((route) => Object.isFrozen(route)));
  for (const route of ANONYMOUS_ROUTES) {
    assert.ok(route.path.startsWith("/"));
    assert.ok(
      !route.path.includes("*") && !route.path.endsWith("/"),
      "exact paths only, no prefixes",
    );
    assert.ok(route.purpose.length > 10);
  }
});

test("isAnonymousRoute is exact: method, path, case and trailing slash", () => {
  for (const entry of DESIGN_ANONYMOUS) {
    const [method, path] = entry.split(" ");
    assert.equal(isAnonymousRoute(method, path), true, entry);
  }
  const denied = [
    // Wrong method for a listed path.
    ["POST", "/auth/login"],
    ["POST", "/auth/callback"],
    ["POST", "/auth/signed-out"],
    ["GET", "/oauth/token"],
    ["GET", "/oauth/register"],
    ["POST", "/oauth/entra/callback"],
    ["POST", "/.well-known/oauth-authorization-server"],
    ["PUT", "/authorize"],
    ["DELETE", "/authorize"],
    ["HEAD", "/auth/login"],
    ["OPTIONS", "/oauth/token"],
    ["get", "/auth/login"],
    // Near misses.
    ["GET", "/auth/login/"],
    ["GET", "/auth/login/x"],
    ["GET", "/Auth/login"],
    ["GET", "/AUTH/LOGIN"],
    ["GET", "/auth//login"],
    ["GET", "/auth/login?x=1"],
    ["GET", "//auth/login"],
    ["GET", "auth/login"],
    ["GET", "/authorize/"],
    ["GET", "/.well-known/oauth-protected-resource"],
    ["GET", "/.well-known/oauth-protected-resource/mcp/"],
    ["GET", "/.well-known/anything"],
    ["GET", "/.well-known/oauth-authorization-server/mcp"],
    // Everything that needs a session or a bearer token.
    ["POST", "/auth/logout"],
    ["GET", "/auth/logout"],
    ["GET", "/"],
    ["GET", "/sites"],
    ["GET", "/providers"],
    ["GET", "/_dashboard/sites"],
    ["POST", "/_dashboard/providers/remove"],
    ["GET", "/mcp"],
    ["POST", "/mcp"],
    ["DELETE", "/mcp"],
    ["POST", "/admin/principals/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d/revoke"],
    ["GET", "/static/app.css"],
    ["GET", "/favicon.ico"],
    ["GET", ""],
    ["", "/auth/login"],
  ];
  for (const [method, path] of denied) {
    assert.equal(isAnonymousRoute(method, path), false, `${method} ${path}`);
  }
});
