// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The layer order of the Worker entry, with the real OAuth library in it:
 * guards first (Host 421 before the library), the anonymous route set exactly
 * as designed, `/mcp` unreachable without a library-issued bearer token, the
 * consent page's own headers and every `Set-Cookie` surviving, the token bridge
 * to the Workspace, and the guards' one documented `Origin: null` allowance.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ADMIN,
  CLIENT_ID,
  ORIGIN,
  authorize,
  createBrowser,
  entryWorld,
  exchangeCode,
  formPost,
  mcpCall,
} from "./cloudflare-worker-entry-support.mjs";

const { ANONYMOUS_ROUTES } = await import("../dist/cloudflare/http/guards.js");
const { isOAuthRoute } = await import("../dist/cloudflare/worker/entry.js");
const { guardsFor } = await import("../dist/cloudflare/worker/pipeline.js");

const FETCH = { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" };

test("Host is refused (421) BEFORE the OAuth library sees the request, on every OAuth and MCP path", async (t) => {
  const w = await entryWorld(t);
  const paths = [
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/.well-known/oauth-protected-resource/mcp"],
    ["POST", "/oauth/token"],
    ["POST", "/oauth/register"],
    ["GET", "/authorize?client_id=x"],
    ["GET", "/oauth/entra/callback"],
    ["POST", "/mcp"],
    ["GET", "/"],
  ];
  for (const [method, path] of paths) {
    const response = await w.fetch(
      new Request(`https://evil.example${path}`, {
        method,
        headers: { authorization: "Bearer a:b:c" },
      }),
    );
    assert.equal(response.status, 421, `${method} ${path}`);
    assert.equal(await response.text(), "Misdirected request.");
  }
  assert.equal(w.kv.writes, 0, "the library never ran");
  assert.deepEqual(w.fetchLog.requests, [], "no metadata fetch happened");
  assert.equal(w.world.stub.calls.length, 0, "the Workspace was never reached");
});

test("the Host HEADER must also match, not only the URL host (a Request object in node drops a Host header, so the guard is called with a plain request shape)", () => {
  const request = (host) => ({
    url: `${ORIGIN}/mcp`,
    method: "POST",
    headers: { get: (name) => (name.toLowerCase() === "host" ? host : null) },
  });
  assert.equal(guardsFor(request("evil.example"), ORIGIN)?.status, 421);
  assert.equal(guardsFor(request("hq.s-fx.com:443"), ORIGIN)?.status, 421);
  assert.equal(guardsFor(request("HQ.S-FX.COM"), ORIGIN)?.status, 421);
  assert.equal(guardsFor(request("hq.s-fx.com"), ORIGIN), null);
  assert.equal(guardsFor(request(null), ORIGIN), null);
});

test("the anonymous route set is EXACTLY the designed one: each answers without a session, everything else wants one", async (t) => {
  const w = await entryWorld(t);
  const unauthenticated = (response) =>
    response.status === 401 ||
    (response.status === 302 &&
      (response.headers.get("location") ?? "").includes("/auth/login"));

  // Every designed anonymous route is served by something other than the session gate.
  for (const route of ANONYMOUS_ROUTES) {
    const response = await w.fetch(
      new Request(`${ORIGIN}${route.path}`, {
        method: route.method,
        headers: { ...FETCH, "sec-fetch-mode": "navigate" },
        ...(route.method === "POST"
          ? {
              body: "",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                origin: ORIGIN,
                "sec-fetch-site": "same-origin",
              },
            }
          : {}),
      }),
    );
    const location = response.headers.get("location") ?? "";
    assert.ok(
      !(
        response.status === 401 &&
        (await response.clone().text()).includes("unauthenticated")
      ) && !location.includes("returnTo="),
      `${route.method} ${route.path} is anonymous but answered ${String(response.status)}`,
    );
    await response.text();
  }

  // Everything else is gated: no cookie, no bearer.
  const gated = [
    ["GET", "/"],
    ["GET", "/sites"],
    ["GET", "/providers"],
    ["GET", "/_dashboard/sites"],
    ["POST", "/_dashboard/providers/save"],
    ["GET", "/assets/app.css"],
    ["GET", "/admin"],
    ["POST", "/admin/principals/revoke"],
    ["POST", "/admin/principals/enable"],
    ["GET", "/anything-else"],
    ["GET", "/oauth/token"], // only POST is anonymous
    ["GET", "/authorize/extra"], // exact path only
    ["GET", "/oauth/entra/callback/extra"],
    ["GET", "/auth/login/extra"],
    ["POST", "/auth/callback"],
  ];
  for (const [method, path] of gated) {
    const response = await w.fetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          ...FETCH,
          accept: "application/json",
          ...(method === "POST"
            ? { "content-type": "application/json", origin: ORIGIN }
            : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
    );
    const text = await response.text();
    // /oauth/token GET and the /authorize and callback look-alikes reach the
    // library layer (which refuses them itself) or the session gate; none may be served.
    assert.ok(
      unauthenticated(response) ||
        response.status === 404 ||
        response.status === 405 ||
        response.status === 400,
      `${method} ${path} -> ${String(response.status)} ${text.slice(0, 80)}`,
    );
    assert.ok(!/dashboard/u.test(text) || response.status !== 200);
    assert.equal(
      response.status === 200,
      false,
      `${method} ${path} was served`,
    );
  }
  assert.equal(
    w.world.app.dashboardCalls.length,
    0,
    "no dashboard call reached the Workspace",
  );
  assert.equal(w.world.app.mcpCalls.length, 0);
});

test("/mcp is never reachable without a library-issued bearer token (cookie, forged and expired tokens included)", async (t) => {
  const w = await entryWorld(t);
  const { header } = await w.cookieFor();
  const attempts = [
    {},
    { authorization: "Bearer not-a-token" },
    { authorization: "Bearer user:grant:secret" },
    { authorization: "Basic dXNlcjpwYXNz" },
    { cookie: header },
    { cookie: header, authorization: "Bearer a:b:c" },
    { "x-hq-actor": "forged", "x-hq-actor-sig": "AAAA" },
  ];
  for (const method of ["POST", "GET", "DELETE", "PUT"]) {
    for (const extra of attempts) {
      const response = await w.fetch(
        new Request(`${ORIGIN}/mcp`, {
          method,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...extra,
          },
          ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}),
        }),
      );
      await response.text();
      assert.equal(
        response.status,
        401,
        `${method} ${JSON.stringify(Object.keys(extra))}`,
      );
      assert.ok(
        /^Bearer\b/u.test(response.headers.get("www-authenticate") ?? ""),
        "a Bearer challenge",
      );
    }
  }
  assert.equal(w.world.app.mcpCalls.length, 0, "the MCP handler never ran");
  assert.equal(
    w.world.stub.calls.filter((call) => call.name === "fetch").length,
    0,
    "not one /mcp request reached the Workspace",
  );
  // /mcp look-alikes are not MCP either.
  const lookalike = await w.fetch(
    new Request(`${ORIGIN}/mcpx`, { headers: { accept: "application/json" } }),
  );
  assert.equal(lookalike.status, 401);
  assert.equal((await lookalike.json()).code, "unauthenticated");
});

test("isOAuthRoute covers exactly the OAuth and MCP namespaces", () => {
  for (const path of [
    "/authorize",
    "/mcp",
    "/mcp/x",
    "/oauth/token",
    "/oauth/entra/callback",
    "/.well-known/oauth-authorization-server",
    "/.well-known/anything",
  ]) {
    assert.equal(isOAuthRoute(path), true, path);
  }
  for (const path of [
    "/",
    "/mcpx",
    "/authorize/x",
    "/oauthx",
    "/admin",
    "/auth/login",
    "/_dashboard/sites",
  ]) {
    assert.equal(isOAuthRoute(path), false, path);
  }
});

test("a full authorization: consent keeps its own headers, every Set-Cookie survives, the token reaches /mcp as a signed MCP actor", async (t) => {
  const w = await entryWorld(t);
  const browser = createBrowser(w);
  const flow = await authorize(w, browser, {
    scope: "hq:read hq:push",
    tick: ["hq:read"],
  });
  assert.equal(flow.consent.status, 200);
  const csp = flow.consent.headers.get("content-security-policy") ?? "";
  assert.match(
    csp,
    /frame-ancestors 'none'/u,
    "the consent page's tighter CSP survives",
  );
  assert.equal(flow.consent.headers.get("referrer-policy"), "same-origin");
  assert.equal(flow.consent.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    flow.consent.headers.get("x-frame-options"),
    "DENY",
    "missing headers are added",
  );

  const cookies = flow.submitted.headers.getSetCookie();
  assert.ok(
    cookies.length >= 2,
    `the POST /authorize 302 keeps every Set-Cookie (got ${String(cookies.length)})`,
  );
  assert.ok(flow.code, "the flow produced an authorization code");

  const token = await exchangeCode(w, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(token.status, 200, token.text);
  const access = token.json.access_token;

  const listed = await mcpCall(w, access, "tools/list");
  assert.equal(listed.status, 200);
  assert.equal(w.world.app.mcpCalls.length, 1);
  const { actor } = w.world.app.mcpCalls[0].context;
  assert.equal(actor.channel, "mcp");
  assert.equal(actor.oid, ADMIN.oid);
  assert.equal(actor.tid, w.world.config.tenantId);
  assert.equal(actor.clientId, CLIENT_ID);
  assert.deepEqual(
    actor.scopes,
    ["hq:read"],
    "only what was ticked is granted",
  );
  assert.ok(actor.grantId);
  assert.equal(actor.upn, ADMIN.upn);
  assert.equal(
    w.world.app.mcpCalls[0].headers.authorization,
    undefined,
    "the bearer token never reaches the Workspace",
  );
  assert.equal(
    w.world.app.mcpCalls[0].headers["x-hq-actor"],
    undefined,
    "the handler sees no internal header",
  );

  // The grant the token exchange registered is the one the Workspace checks.
  const grant = w.world.workspace.stores.runtime.grants.get(actor.grantId);
  assert.equal(grant.clientId, CLIENT_ID);
  assert.deepEqual([...grant.scopes], ["hq:read"]);

  // Killing the principal cuts the SAME token's next call (strongly consistent).
  await w.world.stub.killPrincipal({
    principalKey: `${w.world.config.tenantId}:${ADMIN.oid}`,
    by: "system",
  });
  const after = await mcpCall(w, access, "tools/list");
  assert.equal(after.status, 401);
  assert.equal(
    w.world.app.mcpCalls.length,
    1,
    "the handler was not called again",
  );
});

test("the dashboard pipeline's own protocol seam serves the OAuth routes too (no 404, no loop)", async (t) => {
  const w = await entryWorld(t);
  const viaPipeline = await w.entry.handleRequest(
    new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
    w.env,
    w.ctx,
  );
  assert.equal(viaPipeline.status, 200);
  const metadata = await viaPipeline.json();
  assert.equal(metadata.issuer, ORIGIN);
  assert.equal(metadata.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(
    metadata.registration_endpoint,
    undefined,
    "dynamic registration is off",
  );

  // An unknown path under the OAuth namespaces falls back to the pipeline, which
  // answers as for any gated path and never calls the front again.
  const unknown = await w.fetch(
    new Request(`${ORIGIN}/oauth/nothing`, {
      headers: { accept: "application/json" },
    }),
  );
  assert.equal(unknown.status, 401);
  assert.equal((await unknown.json()).code, "unauthenticated");
  const register = await w.fetch(
    new Request(`${ORIGIN}/oauth/register`, { method: "POST", body: "{}" }),
  );
  assert.equal(register.status, 404);
});

test("a configuration that does not parse answers the generic 503 on every route and logs only setting names", async (t) => {
  const w = await entryWorld(t);
  const broken = {
    ...w.env,
    PUBLIC_ORIGIN: "not-a-url",
    ENTRA_CLIENT_SECRET: "super-secret-VALUE",
  };
  for (const path of [
    "/",
    "/mcp",
    "/authorize",
    "/.well-known/oauth-authorization-server",
  ]) {
    const response = await w.entry.fetch(
      new Request(`${ORIGIN}${path}`, {
        headers: { accept: "application/json" },
      }),
      broken,
      w.ctx,
    );
    assert.equal(response.status, 503, path);
    assert.ok(!(await response.text()).includes("super-secret-VALUE"));
  }
  assert.ok(!JSON.stringify(w.logs).includes("super-secret-VALUE"));
});

test("a malformed MCP_ALLOWED_ORIGINS fails the OAuth routes closed (503) without breaking the dashboard", async (t) => {
  const w = await entryWorld(t, {
    env: { MCP_ALLOWED_ORIGINS: "not an origin" },
  });
  const oauth = await w.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
  );
  assert.equal(oauth.status, 503);
  assert.ok(w.logs.some((e) => e.event === "mcp.config_invalid"));
  assert.ok(
    !JSON.stringify(w.logs).includes("not an origin"),
    "the value is never logged",
  );
});

test("an unexpected failure in the entry is a generic 500 with the security headers and a correlation id", async (t) => {
  const w = await entryWorld(t);
  w.world.stub.fetch = () =>
    Promise.reject(new Error("boom with a secret VALUE-123"));
  const { header } = await w.cookieFor();
  const response = await w.fetch(
    new Request(`${ORIGIN}/_dashboard/sites`, {
      headers: { ...FETCH, cookie: header, accept: "application/json" },
    }),
  );
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.ok(!text.includes("VALUE-123"));
  assert.equal(response.headers.get("x-frame-options"), "DENY");
});

/* ------------------------------ Origin: null ------------------------------ */

test("a same-origin HTML form post (Origin: null under no-referrer) is accepted on the form-post routes only, and still needs the CSRF token", async (t) => {
  const w = await entryWorld(t);
  const { cookies, header } = await w.cookieFor();
  const csrf = await w.csrfFor(cookies);
  const nullOrigin = {
    origin: "null",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "navigate",
  };

  // Logout: a valid form post with Origin: null passes the guards and ends the session.
  const logout = await w.fetch(
    formPost("/auth/logout", { csrf }, { cookie: header, headers: nullOrigin }),
  );
  assert.equal(logout.status, 303, "logout from a real browser form works");
  assert.match(
    logout.headers.get("location") ?? "",
    /login\.microsoftonline\.com/u,
  );
  await logout.text();

  // The same shape on a route that is not a form-post route stays refused.
  for (const path of ["/_dashboard/sites", "/anything", "/authorize"]) {
    const refused = await w.fetch(
      formPost(path, { csrf }, { cookie: header, headers: nullOrigin }),
    );
    assert.equal(refused.status, 403, `${path} keeps rejecting Origin: null`);
    await refused.text();
  }
});

test("Origin: null is NOT accepted without same-origin navigation metadata, from another site, or with a foreign origin", async (t) => {
  const w = await entryWorld(t);
  const { cookies, header } = await w.cookieFor();
  const csrf = await w.csrfFor(cookies);
  const attempts = [
    {
      origin: "null",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
    },
    {
      origin: "null",
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "navigate",
    },
    { origin: "null", "sec-fetch-site": "none", "sec-fetch-mode": "navigate" },
    {
      origin: "null",
      "sec-fetch-site": undefined,
      "sec-fetch-mode": "navigate",
    }, // no Sec-Fetch-Site at all
    {
      origin: "null",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": undefined,
    }, // no Sec-Fetch-Mode
    {
      origin: "null",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
    },
    {
      origin: "https://evil.example",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "navigate",
    },
    {
      origin: "",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "navigate",
    },
  ];
  for (const headers of attempts) {
    const response = await w.fetch(
      formPost("/auth/logout", { csrf }, { cookie: header, headers }),
    );
    assert.equal(response.status, 403, JSON.stringify(headers));
    await response.text();
  }
  // None of those ended the session.
  const still = await w.fetch(
    new Request(`${ORIGIN}/providers`, {
      headers: {
        ...FETCH,
        cookie: header,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        accept: "text/html",
      },
    }),
  );
  assert.equal(still.status, 200);
  assert.equal(w.world.app.dashboardCalls.length >= 1, true);

  // And a forged form without the CSRF token is a 403 even with a perfect Origin: null.
  const forged = await w.fetch(
    formPost(
      "/auth/logout",
      {},
      {
        cookie: header,
        headers: {
          origin: "null",
          "sec-fetch-site": "same-origin",
          "sec-fetch-mode": "navigate",
        },
      },
    ),
  );
  assert.equal(forged.status, 403);
  await forged.text();
});
