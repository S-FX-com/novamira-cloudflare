// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker pipeline against the real Workspace core: route classification,
 * the guards, the CSRF prefilter, header hygiene in both directions, and the
 * "security headers on every response" and "nothing from the callee leaks"
 * invariants. Session lifecycle lives in cloudflare-worker-session-flow.test.mjs.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { SECURITY_HEADERS } from "../dist/cloudflare/http/guards.js";
import { ANONYMOUS_ROUTES } from "../dist/cloudflare/http/guards.js";
import {
  csrfTokenFor,
  actorHeaders,
  headersForActor,
} from "../dist/cloudflare/auth/index.js";
import {
  createWorkerHandler,
  isNavigation,
  isProtocolRoute,
} from "../dist/cloudflare/worker/pipeline.js";
import {
  NAV,
  PUBLIC_ORIGIN,
  SESSION_COOKIE,
  XHR,
  createWorld,
  fakeAssets,
  sidOfCookie,
  workspaceEnv,
} from "./cloudflare-worker-support.mjs";
import {
  CLIENT_SECRET,
  SESSION_SIGNING_KEY,
  cookieString,
} from "./helpers/mock-entra.mjs";

function assertSecurityHeaders(response, label) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(response.headers.get(name), value, `${label}: ${name}`);
  }
  for (const [name] of response.headers) {
    assert.ok(!name.toLowerCase().startsWith("x-hq-"), `${label}: ${name}`);
  }
}

const PROTOCOL_ROUTES = [
  ["GET", "/.well-known/oauth-protected-resource/mcp"],
  ["GET", "/.well-known/oauth-authorization-server"],
  ["POST", "/oauth/token"],
  ["GET", "/authorize"],
  ["POST", "/authorize"],
  ["GET", "/oauth/entra/callback"],
  ["POST", "/oauth/register"],
];

/* -------------------------------------------------------------------------- */
/* Route classification                                                        */
/* -------------------------------------------------------------------------- */

test("the anonymous route set is exactly the ten routes of DESIGN section 3", () => {
  assert.deepEqual(
    ANONYMOUS_ROUTES.map((route) => `${route.method} ${route.path}`).sort(),
    [
      "GET /.well-known/oauth-authorization-server",
      "GET /.well-known/oauth-protected-resource/mcp",
      "GET /auth/callback",
      "GET /auth/login",
      "GET /auth/signed-out",
      "GET /authorize",
      "GET /oauth/entra/callback",
      "POST /authorize",
      "POST /oauth/register",
      "POST /oauth/token",
    ],
  );
  // The reserved protocol routes are the anonymous set minus the sign-in routes,
  // plus the MCP endpoint, derived (not copied) so the two cannot drift.
  for (const [method, path] of PROTOCOL_ROUTES) {
    assert.equal(isProtocolRoute(method, path), true, `${method} ${path}`);
  }
  for (const path of ["/mcp", "/mcp/", "/mcp/x"]) {
    assert.equal(isProtocolRoute("POST", path), true, path);
  }
  for (const [method, path] of [
    ["GET", "/auth/login"],
    ["GET", "/auth/callback"],
    ["GET", "/auth/signed-out"],
    ["POST", "/auth/logout"],
    ["GET", "/"],
    ["GET", "/oauth/token"],
    ["DELETE", "/authorize"],
    ["GET", "/mcpx"],
  ]) {
    assert.equal(isProtocolRoute(method, path), false, `${method} ${path}`);
  }
});

test("navigation detection: only top-level page loads are redirected", () => {
  const url = (path) => new URL(`${PUBLIC_ORIGIN}${path}`);
  const request = (path, headers, method = "GET") =>
    new Request(`${PUBLIC_ORIGIN}${path}`, { method, headers });
  assert.equal(
    isNavigation(request("/providers", NAV), url("/providers")),
    true,
  );
  assert.equal(
    isNavigation(
      request("/providers", { accept: "text/html" }),
      url("/providers"),
    ),
    true,
    "no Sec-Fetch-*: the Accept header decides",
  );
  assert.equal(
    isNavigation(request("/providers", { accept: "*/*" }), url("/providers")),
    false,
  );
  assert.equal(
    isNavigation(request("/providers", XHR), url("/providers")),
    false,
  );
  assert.equal(
    isNavigation(
      request("/providers", { ...NAV, "datastar-request": "true" }),
      url("/providers"),
    ),
    false,
  );
  assert.equal(
    isNavigation(request("/_dashboard/sites", NAV), url("/_dashboard/sites")),
    false,
  );
  assert.equal(
    isNavigation(request("/assets/app.css", NAV), url("/assets/app.css")),
    false,
  );
  assert.equal(
    isNavigation(request("/providers", NAV, "POST"), url("/providers")),
    false,
  );
  assert.equal(
    isNavigation(
      request("/providers", { ...NAV, "sec-fetch-dest": "iframe" }),
      url("/providers"),
    ),
    false,
  );
});

/* -------------------------------------------------------------------------- */
/* Without a session                                                           */
/* -------------------------------------------------------------------------- */

test("every anonymous route is handled in the Worker and never wakes the Durable Object", async () => {
  const world = await createWorld();
  const answers = new Map();

  const login = await world.pipeline(world.nav("/auth/login"));
  assert.equal(login.status, 302);
  assert.match(
    login.headers.get("location"),
    /^https:\/\/login\.microsoftonline\.com\/11111111-2222-4333-8444-555555555555\/oauth2\/v2\.0\/authorize\?/u,
  );
  answers.set("GET /auth/login", login);

  const callback = await world.pipeline(world.nav("/auth/callback"));
  assert.equal(callback.status, 400, "no login cookie: a typed error page");
  answers.set("GET /auth/callback", callback);

  const signedOut = await world.pipeline(world.nav("/auth/signed-out"));
  assert.equal(signedOut.status, 200);
  assert.match(await signedOut.text(), /signed out/iu);
  answers.set("GET /auth/signed-out", signedOut);

  for (const [method, path] of PROTOCOL_ROUTES) {
    const response = await world.pipeline(
      world.xhr(path, { method, headers: { "sec-fetch-site": "same-origin" } }),
    );
    assert.equal(response.status, 404, `${method} ${path}`);
    answers.set(`${method} ${path}`, response);
  }

  assert.deepEqual(
    world.stub.calls,
    [],
    "anonymous traffic reached the Workspace",
  );
  for (const [label, response] of answers) {
    assertSecurityHeaders(response, label);
  }
});

test("every other route 302s (navigation) or 401s (anything else) without a session", async () => {
  const world = await createWorld();
  const navigations = [
    "/",
    "/providers",
    "/sites",
    "/about",
    "/how-to-use",
    "/history?x=1",
  ];
  for (const path of navigations) {
    const response = await world.pipeline(world.nav(path));
    assert.equal(response.status, 302, path);
    const location = new URL(response.headers.get("location"));
    assert.equal(
      location.origin + location.pathname,
      `${PUBLIC_ORIGIN}/auth/login`,
    );
    const expected = path;
    assert.equal(location.searchParams.get("returnTo"), expected, path);
    assert.equal(location.searchParams.get("silent"), null);
    assertSecurityHeaders(response, path);
  }

  const nonNavigations = [
    ["GET", "/_dashboard/sites"],
    ["GET", "/_dashboard/pushes/status"],
    ["POST", "/_dashboard/providers/save"],
    ["POST", "/_dashboard/pushes/apply"],
    ["DELETE", "/_dashboard/anything"],
    ["OPTIONS", "/_dashboard/anything"],
    ["GET", "/assets/app.css"],
    ["GET", "/providers"],
    ["POST", "/providers"],
    ["PUT", "/"],
    ["GET", "/nope"],
  ];
  for (const [method, path] of nonNavigations) {
    const response = await world.pipeline(world.xhr(path, { method }));
    assert.equal(response.status, 401, `${method} ${path}`);
    const body = await response.json();
    assert.equal(body.code, "unauthenticated");
    assert.equal(response.headers.get("location"), null, "no redirect body");
    assertSecurityHeaders(response, `${method} ${path}`);
  }

  // A Datastar/SSE request to a page path is not a navigation either.
  const sse = await world.pipeline(
    world.xhr("/providers", { headers: { accept: "text/event-stream" } }),
  );
  assert.equal(sse.status, 401);

  assert.deepEqual(world.stub.calls, []);
});

test("logout without a valid session cookie ends nothing and lands on the signed-out page", async () => {
  const world = await createWorld();
  for (const cookie of [
    undefined,
    `${SESSION_COOKIE}=forged`,
    `${SESSION_COOKIE}=${"a".repeat(87)}`,
  ]) {
    const response = await world.pipeline(
      world.xhr("/auth/logout", {
        method: "POST",
        headers: cookie === undefined ? {} : { cookie },
      }),
    );
    assert.equal(response.status, 303);
    assert.equal(
      response.headers.get("location"),
      `${PUBLIC_ORIGIN}/auth/signed-out`,
    );
    assertSecurityHeaders(response, "logout");
  }
  assert.deepEqual(world.stub.calls, [], "no Durable Object access");
});

test("a cookie whose MAC does not verify is treated as no session and is cleared", async () => {
  const world = await createWorld();
  const forged = `${SESSION_COOKIE}=${"A".repeat(43)}.${"B".repeat(43)}`;
  const navigation = await world.pipeline(
    world.nav("/providers", { headers: { cookie: forged } }),
  );
  assert.equal(navigation.status, 302);
  assert.match(
    navigation.headers.get("set-cookie"),
    /__Host-hq_session=; .*Max-Age=0/u,
  );
  const xhr = await world.pipeline(
    world.xhr("/_dashboard/sites", { headers: { cookie: forged } }),
  );
  assert.equal(xhr.status, 401);
  assert.match(xhr.headers.get("set-cookie"), /Max-Age=0/u);
  assert.deepEqual(world.stub.calls, []);
});

/* -------------------------------------------------------------------------- */
/* Guards run first                                                            */
/* -------------------------------------------------------------------------- */

test("the Host guard answers 421 in front of every route, including the sign-in and protocol routes", async () => {
  let protocolCalls = 0;
  const world = await createWorld({
    protocol: () => {
      protocolCalls += 1;
      return Promise.resolve(new Response("protocol"));
    },
  });
  const cookies = await world.signedInCookies();
  const paths = [
    "/auth/login",
    "/auth/callback",
    "/auth/signed-out",
    "/.well-known/oauth-authorization-server",
    "/oauth/token",
    "/authorize",
    "/mcp",
    "/providers",
    "/_dashboard/sites",
    "/assets/app.css",
  ];
  for (const path of paths) {
    const request = new Request(`https://evil.example${path}`, {
      method: path === "/oauth/token" ? "POST" : "GET",
      headers: { ...NAV, cookie: cookieString(cookies) },
    });
    const response = await world.pipeline(request);
    assert.equal(response.status, 421, path);
    assertSecurityHeaders(response, path);
  }
  assert.equal(protocolCalls, 0, "the protocol seam is behind the Host guard");
  const before = world.stub.calls.length;
  // A right URL host with a wrong Host header is rejected as well.
  const mismatch = await world.pipeline(
    world.nav("/providers", {
      headers: { host: "evil.example", cookie: cookieString(cookies) },
    }),
  );
  assert.equal(mismatch.status, 421);
  assert.equal(world.stub.calls.length, before);
});

test("Origin and Fetch-Site are enforced on dashboard traffic and on cross-site posts", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const csrf = await csrfTokenFor(
    sidOfCookie(cookies.get(SESSION_COOKIE)),
    world.config.sessionKey,
  );
  const base = {
    cookie: cookieString(cookies),
    "x-novamira-dashboard-token": csrf,
  };

  const crossOrigin = await world.pipeline(
    world.xhr("/_dashboard/providers/save", {
      method: "POST",
      headers: { ...base, origin: "https://evil.example" },
    }),
  );
  assert.equal(crossOrigin.status, 403);

  const nullOrigin = await world.pipeline(
    world.xhr("/_dashboard/providers/save", {
      method: "POST",
      headers: { ...base, origin: "null" },
    }),
  );
  assert.equal(nullOrigin.status, 403);

  const crossSite = await world.pipeline(
    world.xhr("/_dashboard/sites", {
      headers: { ...base, "sec-fetch-site": "cross-site" },
    }),
  );
  assert.equal(crossSite.status, 403);

  const noFetchSite = await world.pipeline(
    new Request(`${PUBLIC_ORIGIN}/_dashboard/sites`, { headers: base }),
  );
  assert.equal(
    noFetchSite.status,
    403,
    "a dashboard request must say same-origin",
  );

  const crossSitePost = await world.pipeline(
    new Request(`${PUBLIC_ORIGIN}/auth/logout`, {
      method: "POST",
      headers: {
        "sec-fetch-site": "cross-site",
        cookie: cookieString(cookies),
      },
    }),
  );
  assert.equal(
    crossSitePost.status,
    403,
    "a cross-site form post cannot sign anyone out",
  );

  // A top-level cross-site navigation (a link in Outlook or Teams) still works.
  const link = await world.pipeline(
    world.nav("/providers", {
      headers: {
        "sec-fetch-site": "cross-site",
        cookie: cookieString(cookies),
      },
    }),
  );
  assert.equal(link.status, 200);
  assert.equal(
    world.app.dashboardCalls.length,
    1,
    "only the link reached the app",
  );
});

/* -------------------------------------------------------------------------- */
/* CSRF prefilter                                                              */
/* -------------------------------------------------------------------------- */

test("CSRF matrix: mutating /_dashboard requests need the session's own header token", async () => {
  const world = await createWorld();
  const alice = await world.signedInCookies();
  const aliceSid = sidOfCookie(alice.get(SESSION_COOKIE));
  const good = await csrfTokenFor(aliceSid, world.config.sessionKey);
  world.clock.advance(1_000);
  const bob = await world.signedInCookies({
    account: {
      oid: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
      upn: "bob@s-fx.com",
      name: "Bob",
      loginHint: "bob-hint",
    },
  });
  const bobToken = await csrfTokenFor(
    sidOfCookie(bob.get(SESSION_COOKIE)),
    world.config.sessionKey,
  );
  assert.notEqual(good, bobToken);

  const post = (headers, init = {}) =>
    world.pipeline(
      world.xhr("/_dashboard/providers/save", {
        method: "POST",
        headers: { cookie: cookieString(alice), ...headers },
        ...init,
      }),
    );
  const forwardedBefore = world.app.dashboardCalls.length;

  for (const [label, headers] of [
    ["no token", {}],
    ["empty token", { "x-novamira-dashboard-token": "" }],
    ["wrong token", { "x-novamira-dashboard-token": "0".repeat(64) }],
    ["another session's token", { "x-novamira-dashboard-token": bobToken }],
    ["upper-cased token", { "x-novamira-dashboard-token": good.toUpperCase() }],
    ["truncated token", { "x-novamira-dashboard-token": good.slice(0, 63) }],
    [
      "token with a trailing character",
      { "x-novamira-dashboard-token": `${good}0` },
    ],
  ]) {
    const response = await post(headers);
    assert.equal(response.status, 403, label);
    assert.equal((await response.json()).code, "csrf_invalid", label);
  }
  // The token is not accepted from a query string, a cookie or a form field.
  for (const request of [
    world.xhr(`/_dashboard/providers/save?csrf=${good}`, {
      method: "POST",
      headers: { cookie: cookieString(alice) },
    }),
    world.xhr("/_dashboard/providers/save", {
      method: "POST",
      headers: { cookie: `${cookieString(alice)}; csrf=${good}` },
    }),
    world.xhr("/_dashboard/providers/save", {
      method: "POST",
      headers: {
        cookie: cookieString(alice),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `csrf=${good}`,
    }),
  ]) {
    assert.equal((await world.pipeline(request)).status, 403);
  }
  assert.equal(
    world.app.dashboardCalls.length,
    forwardedBefore,
    "nothing was forwarded",
  );

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const ok = await world.pipeline(
      world.xhr("/_dashboard/providers/save", {
        method,
        headers: {
          cookie: cookieString(alice),
          "x-novamira-dashboard-token": good,
        },
        ...(method === "DELETE" ? {} : { body: "{}" }),
      }),
    );
    assert.equal(ok.status, 200, method);
  }
  // Safe methods are not prefiltered (the application checks the token itself).
  const read = await world.pipeline(
    world.xhr("/_dashboard/sites", {
      headers: { cookie: cookieString(alice) },
    }),
  );
  assert.equal(read.status, 200);
});

test("the CSRF token the application receives is the one the prefilter accepts", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  await world.pipeline(world.nav("/providers", { cookies }));
  const [call] = world.app.dashboardCalls;
  const expected = await csrfTokenFor(
    sidOfCookie(cookies.get(SESSION_COOKIE)),
    world.config.sessionKey,
  );
  assert.equal(call.context.csrfToken, expected);
  assert.match(call.context.csrfToken, /^[0-9a-f]{64}$/u);
  const post = await world.pipeline(
    world.xhr("/_dashboard/providers/save", {
      method: "POST",
      headers: {
        cookie: cookieString(cookies),
        "x-novamira-dashboard-token": call.context.csrfToken,
      },
    }),
  );
  assert.equal(post.status, 200);
});

/* -------------------------------------------------------------------------- */
/* Forwarding hygiene                                                          */
/* -------------------------------------------------------------------------- */

test("the application sees a verified actor and never a cookie, credential or x-hq header", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const forged = await actorHeaders(
    {
      channel: "mcp",
      oid: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      tid: world.config.tenantId,
      clientId: "evil",
      grantId: "g",
      scopes: ["hq:restore"],
    },
    world.clock.now(),
    world.config.sessionKey,
  );
  const response = await world.pipeline(
    world.nav("/providers", {
      headers: {
        cookie: cookieString(cookies),
        authorization: "Bearer stolen-token",
        "x-hq-actor": "forged",
        "X-HQ-Actor-Sig": "forged",
        "x-hq-admin": "1",
        ...forged,
        "x-custom": "kept",
      },
    }),
  );
  assert.equal(response.status, 200);
  const [call] = world.app.dashboardCalls;
  for (const name of Object.keys(call.headers)) {
    assert.ok(!name.startsWith("x-hq-"), name);
  }
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.headers["x-custom"], "kept");
  assert.deepEqual(call.context.actor, {
    oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    tid: world.config.tenantId,
    channel: "dashboard",
    upn: "alice@s-fx.com",
    name: "Alice Example",
  });
  assert.ok(call.context.signal instanceof AbortSignal);
});

test("the Workspace receives the Worker's signed actor and nothing the client forged", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const seen = [];
  const original = world.stub.fetch;
  world.stub.fetch = (request) => {
    seen.push(Object.fromEntries(request.headers));
    return original(request);
  };
  const clientForged = await actorHeaders(
    {
      channel: "mcp",
      oid: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      tid: world.config.tenantId,
      clientId: "evil",
      grantId: "g",
      scopes: ["hq:restore"],
    },
    world.clock.now(),
    world.config.sessionKey,
  );
  await world.pipeline(
    world.nav("/providers", {
      headers: { cookie: cookieString(cookies), ...clientForged },
    }),
  );
  const [headers] = seen;
  assert.equal(headers.cookie, undefined);
  assert.equal(headers.authorization, undefined);
  assert.notEqual(headers["x-hq-actor"], clientForged["x-hq-actor"]);
  assert.ok(
    headers["x-hq-actor"] &&
      headers["x-hq-actor-ts"] &&
      headers["x-hq-actor-sig"],
  );
  const decoded = JSON.parse(
    Buffer.from(headers["x-hq-actor"], "base64url").toString(),
  );
  assert.equal(decoded.ch, "session");
  assert.equal(decoded.sid, sidOfCookie(cookies.get(SESSION_COOKIE)));
});

test("request bodies and methods reach the application intact", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const token = await csrfTokenFor(
    sidOfCookie(cookies.get(SESSION_COOKIE)),
    world.config.sessionKey,
  );
  let seenBody;
  world.app.dashboard = async (request) => {
    seenBody = await request.text();
    return new Response(null, { status: 204 });
  };
  const response = await world.pipeline(
    world.xhr("/_dashboard/providers/save", {
      method: "POST",
      headers: {
        cookie: cookieString(cookies),
        "x-novamira-dashboard-token": token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ providers: { name: "x" } }),
    }),
  );
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.equal(seenBody, '{"providers":{"name":"x"}}');
});

/* -------------------------------------------------------------------------- */
/* Response hygiene                                                            */
/* -------------------------------------------------------------------------- */

test("the security headers are re-applied to every kind of response, and a handler cannot weaken them", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const jar = { cookie: cookieString(cookies) };
  const responses = new Map();

  responses.set(
    "guard 421",
    await world.pipeline(new Request("https://evil.example/")),
  );
  responses.set(
    "login redirect",
    await world.pipeline(world.nav("/auth/login")),
  );
  responses.set(
    "anonymous 404",
    await world.pipeline(world.xhr("/oauth/token", { method: "POST" })),
  );
  responses.set(
    "401 json",
    await world.pipeline(world.xhr("/_dashboard/sites")),
  );
  responses.set("nav redirect", await world.pipeline(world.nav("/providers")));
  responses.set(
    "csrf 403",
    await world.pipeline(
      world.xhr("/_dashboard/x", { method: "POST", headers: jar }),
    ),
  );
  responses.set(
    "asset",
    await world.pipeline(world.xhr("/assets/app.css", { headers: jar })),
  );
  responses.set(
    "asset 404",
    await world.pipeline(world.xhr("/assets/nope.js", { headers: jar })),
  );
  responses.set(
    "asset 405",
    await world.pipeline(
      world.xhr("/assets/app.css", {
        method: "POST",
        headers: { ...jar, "x-novamira-dashboard-token": "x" },
      }),
    ),
  );

  world.app.dashboard = () =>
    new Response("weakened", {
      headers: {
        "content-security-policy": "default-src *",
        "x-frame-options": "ALLOWALL",
        "x-content-type-options": "sniff",
        "referrer-policy": "unsafe-url",
        "cross-origin-resource-policy": "cross-origin",
        "x-novamira-hq-dashboard": "0",
        "x-hq-verdict": "forged",
      },
    });
  responses.set(
    "handler tries to weaken",
    await world.pipeline(world.nav("/providers", { cookies })),
  );

  world.app.dashboard = () => new Response(null, { status: 304 });
  responses.set(
    "304",
    await world.pipeline(world.nav("/providers", { cookies })),
  );

  world.app.dashboard = () => {
    throw new Error("boom");
  };
  responses.set(
    "500",
    await world.pipeline(world.nav("/providers", { cookies })),
  );

  world.app.dashboard = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: x\n\n"));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  responses.set(
    "sse",
    await world.pipeline(world.xhr("/_dashboard/sites", { headers: jar })),
  );

  for (const [label, response] of responses) {
    assertSecurityHeaders(response, label);
  }
  assert.equal(responses.get("asset").status, 200);
  assert.equal(responses.get("asset 405").status, 405);
  assert.equal(
    responses
      .get("handler tries to weaken")
      .headers.get("content-security-policy"),
    SECURITY_HEADERS["Content-Security-Policy"],
  );
  assert.equal(responses.get("304").status, 304);
  assert.equal(responses.get("500").status, 500);
  assert.equal(
    responses.get("sse").headers.get("content-type"),
    "text/event-stream",
  );
  await responses.get("sse").text();
});

test("a response from the Workspace never sets a cookie or carries an x-hq header out", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  world.app.dashboard = () =>
    new Response("page", {
      headers: [
        ["set-cookie", "__Host-hq_session=attacker; Path=/"],
        ["set-cookie", "other=1"],
        ["x-hq-auth-verdict", "principal_disabled"],
        ["x-hq-login-hint", "hint"],
        ["x-hq-anything", "1"],
        ["x-keep", "yes"],
      ],
    });
  const response = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "page");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("x-keep"), "yes");
  assertSecurityHeaders(response, "forward");
});

test("an unexpected failure is a generic 500 with a correlation id and nothing from the callee", async () => {
  const SECRET = `stack-secret-${CLIENT_SECRET}`;
  const world = await createWorld();
  const cookies = await world.signedInCookies();

  const cases = [
    [
      "the application throws",
      () => {
        world.app.dashboard = () => {
          throw Object.assign(new Error(`failed with ${SECRET}`), {
            name: "ProviderLeak",
          });
        };
      },
    ],
    [
      "the application rejects",
      () => {
        world.app.dashboard = () => Promise.reject(new Error(SECRET));
      },
    ],
    [
      "the stub throws",
      () => {
        world.stub.fetch = () =>
          Promise.reject(
            Object.assign(new Error(SECRET), { stack: `at secret ${SECRET}` }),
          );
      },
    ],
  ];
  for (const [label, arrange] of cases) {
    arrange();
    for (const request of [
      world.nav("/providers", { cookies }),
      world.xhr("/_dashboard/sites", {
        headers: { cookie: cookieString(cookies) },
      }),
    ]) {
      const response = await world.pipeline(request);
      assert.equal(response.status, 500, label);
      const text = await response.text();
      assert.ok(!text.includes(SECRET), `${label}: secret leaked`);
      assert.ok(
        !/ProviderLeak|stack|at secret|\.js:\d+/u.test(text),
        `${label}: ${text}`,
      );
      assert.match(text, /[0-9a-f]{32}/u, `${label}: correlation id`);
      for (const [name, value] of response.headers) {
        assert.ok(!value.includes(SECRET), `${label}: header ${name}`);
      }
      assertSecurityHeaders(response, label);
    }
  }
  const events = world.logs.filter((event) => event.event.endsWith("error"));
  assert.ok(events.length >= 2);
  assert.ok(
    !JSON.stringify(world.logs).includes(SECRET),
    "the log never carries the message",
  );
  assert.ok(!JSON.stringify(world.logs).includes(SESSION_SIGNING_KEY));
});

test("a Workspace that rejects the Worker's actor is our bug: a generic 500, never the callee's answer", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  world.stub.fetch = () =>
    Promise.resolve(
      new Response('{"code":"actor_rejected","secret":"leak"}', {
        status: 401,
        headers: { "x-hq-auth-verdict": "actor_rejected", "x-hq-note": "leak" },
      }),
    );
  for (const request of [
    world.nav("/providers", { cookies }),
    world.xhr("/_dashboard/sites", { cookies }),
  ]) {
    const response = await world.pipeline(request);
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.ok(!text.includes("leak"));
    assert.match(text, /[0-9a-f]{32}/u, "a correlation id");
  }
});

test("a 401 the dashboard application itself decides is passed through (only verdicts are interpreted)", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  world.app.dashboard = () =>
    new Response('{"ok":false,"code":"app_says_no"}', {
      status: 401,
      headers: {
        "content-type": "application/json",
        "x-hq-auth-verdict": "principal_disabled",
      },
    });
  const response = await world.pipeline(
    world.xhr("/_dashboard/sites", { cookies }),
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "app_says_no");
  assert.equal(
    response.headers.get("x-hq-auth-verdict"),
    null,
    "an application cannot forge a verdict",
  );
  assert.equal(
    response.headers.get("set-cookie"),
    null,
    "and it did not clear the session",
  );
});

/* -------------------------------------------------------------------------- */
/* Configuration, memoisation, the protocol seam                               */
/* -------------------------------------------------------------------------- */

test("a configuration that does not parse answers a generic 503 and logs the problems once, never a value", async () => {
  const logs = [];
  const handler = createWorkerHandler({
    workspace: () => {
      throw new Error("must not be reached");
    },
    assets: () => fakeAssets(),
    log: (event) => logs.push(event),
  });
  const env = workspaceEnv({
    ENTRA_CLIENT_SECRET: `${CLIENT_SECRET}\n`,
    ENTRA_TENANT_ID: "not-a-guid",
  });
  const page = await handler(
    new Request(`${PUBLIC_ORIGIN}/providers`, {
      headers: { accept: "text/html" },
    }),
    env,
  );
  assert.equal(page.status, 503);
  assert.match(page.headers.get("content-type"), /text\/html/u);
  const html = await page.text();
  assert.ok(!html.includes(CLIENT_SECRET) && !html.includes("not-a-guid"));
  assertSecurityHeaders(page, "503 page");

  const json = await handler(
    new Request(`${PUBLIC_ORIGIN}/_dashboard/sites`, {
      headers: { accept: "*/*" },
    }),
    env,
  );
  assert.equal(json.status, 503);
  assert.equal((await json.json()).code, "service_unavailable");

  // The failure is remembered: one log line, not one per request.
  assert.equal(
    logs.filter((event) => event.event === "config.invalid").length,
    1,
  );
  const serialised = JSON.stringify(logs);
  assert.ok(!serialised.includes(CLIENT_SECRET), "no secret value in the log");
  assert.ok(!serialised.includes("not-a-guid"), "no setting value in the log");
  assert.match(serialised, /ENTRA_TENANT_ID/u, "the setting NAME is logged");
});

test("the configuration and the JWKS cache are built once per isolate, not per request", async () => {
  let reads = 0;
  const env = workspaceEnv();
  const counting = new Proxy(env, {
    get(target, property, receiver) {
      if (property === "ENTRA_CLIENT_SECRET") reads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const handler = createWorkerHandler({
    workspace: () => {
      throw new Error("anonymous routes never reach the Workspace");
    },
    assets: () => fakeAssets(),
  });
  for (let index = 0; index < 5; index += 1) {
    const response = await handler(
      new Request(`${PUBLIC_ORIGIN}/auth/signed-out`, { headers: NAV }),
      counting,
    );
    assert.equal(response.status, 200);
  }
  assert.equal(reads, 1, "parseAuthConfig ran once");
});

test("the protocol seam receives the reserved routes, behind the guards, with the request context", async () => {
  const received = [];
  const world = await createWorld({
    protocol: (request, context) => {
      received.push({
        method: request.method,
        path: new URL(request.url).pathname,
        context,
      });
      return Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: { "x-hq-leak": "1", "access-control-allow-origin": "*" },
        }),
      );
    },
  });
  const context = { env: "E", ctx: "C" };
  for (const [method, path] of [
    ...PROTOCOL_ROUTES,
    ["POST", "/mcp"],
    ["GET", "/mcp/x"],
  ]) {
    const response = await world.pipeline(
      world.xhr(path, { method, headers: { "sec-fetch-site": "same-origin" } }),
      context,
    );
    assert.equal(response.status, 200, `${method} ${path}`);
    assert.equal(
      response.headers.get("access-control-allow-origin"),
      "*",
      "library headers survive",
    );
    assertSecurityHeaders(response, `${method} ${path}`);
  }
  assert.equal(received.length, PROTOCOL_ROUTES.length + 2);
  assert.ok(received.every((entry) => entry.context === context));
  assert.deepEqual(world.stub.calls, [], "the seam bypasses the Workspace");
});
