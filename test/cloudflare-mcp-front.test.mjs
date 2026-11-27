// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  CLIENT_ID,
  ORIGIN,
  authorize,
  authorizeUrl,
  createBrowser,
  createHarness,
  loadMcp,
  pkce,
} from "./cloudflare-mcp-support.mjs";

/* ------------------------------- Host guard ----------------------------- */

const PATHS = [
  ["GET", "/authorize?response_type=code"],
  ["POST", "/authorize"],
  ["GET", "/oauth/entra/callback?state=x"],
  ["POST", "/oauth/token"],
  ["GET", "/.well-known/oauth-authorization-server"],
  ["GET", "/.well-known/oauth-protected-resource/mcp"],
  ["POST", "/mcp"],
  ["POST", "/oauth/register"],
  ["GET", "/"],
];

test("a foreign Host is 421 on every route and never mints metadata for it", async (t) => {
  const harness = await createHarness(t);
  for (const base of [
    "https://evil.example.com",
    "https://hq.s-fx.com.evil.example.com",
    "https://hq.s-fx.com:8443",
    "https://HQ.EXAMPLE.NET",
  ]) {
    for (const [method, path] of PATHS) {
      const response = await harness.fetch(
        new Request(`${base}${path}`, { method }),
      );
      assert.equal(response.status, 421, `${method} ${base}${path}`);
      const text = await response.text();
      assert.doesNotMatch(text, /issuer|authorization_endpoint/u);
    }
  }
  assert.ok(harness.events.some((event) => event.type === "host_rejected"));
  assert.equal(harness.seen.length, 0);
  assert.equal(
    harness.kv.writes,
    0,
    "nothing was written for a misdirected request",
  );
});

test("a Host header that disagrees with the URL is 421 too", async (t) => {
  const harness = await createHarness(t);
  const response = await harness.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-authorization-server`, {
      headers: { host: "evil.example.com" },
    }),
  );
  assert.equal(response.status, 421);
});

test("the configured host is served", async (t) => {
  const harness = await createHarness(t);
  const response = await harness.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).issuer, ORIGIN);
});

/* ------------------------------ rate limiting --------------------------- */

async function limited(t, rules) {
  const { createRateLimiter } = await loadMcp();
  let clock = 1_000_000;
  const now = () => clock;
  const rateLimiter = createRateLimiter({ rules, now });
  const harness = await createHarness(t, { rateLimiter });
  return { harness, advance: (ms) => (clock += ms) };
}

test("anonymous /authorize is rate-limited per caller and per route, with Retry-After", async (t) => {
  const { harness, advance } = await limited(t, {
    authorize: { windowMs: 60_000, perKey: 3, global: 5 },
  });
  const get = (ip) =>
    harness.fetch(
      new Request(`${ORIGIN}/authorize?response_type=code`, {
        headers: ip === undefined ? {} : { "cf-connecting-ip": ip },
      }),
    );
  for (let index = 0; index < 3; index += 1) {
    assert.notEqual((await get("203.0.113.1")).status, 429);
  }
  const blocked = await get("203.0.113.1");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "60");
  assert.match(await blocked.text(), /Too many requests/u);
  assert.match(
    blocked.headers.get("content-security-policy"),
    /script-src 'self'/u,
  );
  // Another caller is not affected until the route's global budget is spent.
  assert.notEqual((await get("203.0.113.2")).status, 429);
  assert.equal(
    (await get("203.0.113.3")).status,
    429,
    "the global budget of 5 is spent",
  );
  assert.ok(
    harness.events.some(
      (event) => event.type === "rate_limited" && event.route === "authorize",
    ),
  );
  // The window resets.
  advance(61_000);
  assert.notEqual((await get("203.0.113.1")).status, 429);
});

test("POST /oauth/token and the callback have their own limits; /mcp and metadata are not limited", async (t) => {
  const { harness } = await limited(t, {
    token: { windowMs: 60_000, perKey: 2, global: 100 },
    callback: { windowMs: 60_000, perKey: 1, global: 100 },
  });
  const token = () =>
    harness.fetch(
      new Request(`${ORIGIN}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "198.51.100.9",
        },
        body: "grant_type=authorization_code&code=x",
      }),
    );
  assert.notEqual((await token()).status, 429);
  assert.notEqual((await token()).status, 429);
  const blocked = await token();
  assert.equal(blocked.status, 429);
  assert.equal(
    blocked.headers.get("content-type"),
    "application/json; charset=utf-8",
  );
  assert.equal((await blocked.json()).error, "temporarily_unavailable");
  const callback = () =>
    harness.fetch(
      new Request(`${ORIGIN}/oauth/entra/callback?state=x`, {
        headers: { "cf-connecting-ip": "198.51.100.9" },
      }),
    );
  assert.notEqual((await callback()).status, 429);
  assert.equal((await callback()).status, 429);
  for (let index = 0; index < 20; index += 1) {
    assert.equal(
      (
        await harness.fetch(
          new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
        )
      ).status,
      200,
    );
    assert.equal(
      (await harness.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST" })))
        .status,
      401,
    );
  }
});

test("the rate limiter bounds its own memory", async () => {
  const { createRateLimiter } = await loadMcp();
  let clock = 0;
  const limiter = createRateLimiter({
    rules: { r: { windowMs: 1000, perKey: 1, global: 1_000_000 } },
    now: () => clock,
    maxKeys: 10,
  });
  for (let index = 0; index < 1000; index += 1) {
    assert.equal(limiter.check("r", `key-${String(index)}`).allowed, true);
  }
  // A key that is already tracked stays limited; an untracked one shares the global counter only.
  assert.equal(limiter.check("r", "key-0").allowed, false);
  assert.equal(limiter.check("r", "key-500").allowed, true);
  clock += 2000;
  assert.equal(limiter.check("r", "fresh").allowed, true);
  assert.equal(limiter.check("r", "fresh").allowed, false);
  assert.equal(limiter.check("unknown-route", "x").allowed, true);
});

/* ------------------------------ client policy --------------------------- */

const URL_VARIANTS = [
  "https://app.example.com:8443/client.json",
  "http://app.example.com/client.json",
  "https://127.0.0.1/client.json",
  "https://[::1]/client.json",
  "https://10.0.0.5/client.json",
  "https://localhost/client.json",
  "https://metadata.internal/client.json",
  "https://printer.local/client.json",
  "https://intranet/client.json",
  "https://user:secret@app.example.com/client.json",
  `https://app.example.com/${"x".repeat(300)}`,
  "https://169.254.169.254/latest/meta-data",
  "ftp://app.example.com/client.json",
  "file:///etc/passwd",
  "data:text/plain,hi",
  "javascript:alert(1)",
];

test("a client_id that could aim the metadata fetch at something unintended never reaches the library", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const verifierPair = await pkce();
  const before = harness.fetchLog.requests.length;
  for (const clientId of URL_VARIANTS) {
    const response = await browser.get(
      authorizeUrl({ clientId, challenge: verifierPair.challenge }),
    );
    assert.ok(
      [400].includes(response.status),
      `${clientId.slice(0, 60)}: ${String(response.status)}`,
    );
    assert.equal(response.headers.get("location"), null);
  }
  // Missing and repeated client_id.
  const missing = await browser.get(`${ORIGIN}/authorize?response_type=code`);
  assert.equal(missing.status, 400);
  const url = new URL(authorizeUrl({ challenge: verifierPair.challenge }));
  url.searchParams.append(
    "client_id",
    "https://second.example.com/client.json",
  );
  assert.equal((await browser.get(url.toString())).status, 400);
  assert.equal(
    harness.fetchLog.requests.length,
    before,
    "no metadata fetch was made for any of them",
  );
  assert.deepEqual(harness.fetchLog.unexpected, []);
  assert.ok(
    harness.events.filter((event) => event.type === "authorize_rejected")
      .length >= URL_VARIANTS.length,
  );
});

test("MCP_TRUSTED_CLIENT_HOSTS closes the anonymous metadata fetch to a known list", async (t) => {
  const closed = await createHarness(t, {
    mcpEnv: {
      MCP_TRUSTED_CLIENT_HOSTS: "other.example.com, third.example.org",
    },
  });
  const verifierPair = await pkce();
  const refused = await createBrowser(closed).get(
    authorizeUrl({ challenge: verifierPair.challenge }),
  );
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /could not be verified/u);
  assert.equal(closed.fetchLog.requests.length, 0);

  const open = await createHarness(t, {
    mcpEnv: { MCP_TRUSTED_CLIENT_HOSTS: "App.Example.com" },
  });
  const flow = await authorize(open, createBrowser(open), {});
  assert.ok(flow.code);
});

test("a client metadata document that cannot be fetched or does not validate is a local error page", async (t) => {
  for (const [label, clientFetch, clientDocument] of [
    ["404", () => new Response("not found", { status: 404 })],
    ["server error", () => new Response("error", { status: 500 })],
    ["not json", () => new Response("<html>", { status: 200 })],
    [
      "client_id mismatch",
      undefined,
      { client_id: "https://other.example.com/client.json" },
    ],
    ["no redirect_uris", undefined, { redirect_uris: [] }],
    [
      "javascript redirect",
      undefined,
      { redirect_uris: ["javascript:alert(1)"] },
    ],
    ["embedded secret", undefined, { client_secret: "s3cret" }],
  ]) {
    const harness = await createHarness(t, {
      ...(clientFetch === undefined ? {} : { clientFetch }),
      ...(clientDocument === undefined ? {} : { clientDocument }),
    });
    const verifierPair = await pkce();
    const response = await createBrowser(harness).get(
      authorizeUrl({ challenge: verifierPair.challenge }),
    );
    assert.equal(response.status, 400, label);
    assert.equal(response.headers.get("location"), null, label);
    assert.equal((await response.text()).includes("<form"), false, label);
    assert.deepEqual(harness.fetchLog.unexpected, [], label);
  }
});

/* ------------------------------- API handler ---------------------------- */

test("the /mcp bridge fails closed on a token it cannot turn into an actor", async (t) => {
  const harness = await createHarness(t);
  const { createMcpApiHandler } = await loadMcp();
  const captured = [];
  const api = createMcpApiHandler({
    auth: harness.authConfig,
    mcp: harness.mcpConfig,
    workspace: () => ({
      fetch: async (request) => {
        captured.push({ request, body: await request.text() });
        return new Response("ok");
      },
    }),
  });
  const request = () =>
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer x",
        cookie: "a=b",
        "x-hq-actor": "forged",
        "content-type": "application/json",
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
  const oid = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const tid = harness.authConfig.tenantId;
  const props = { v: 1, tid, oid, grantId: "grant-abcdefgh", authorizedAt: 1 };
  const auth = { scope: ["hq:read", "junk"], clientId: CLIENT_ID, userId: oid };

  // Well-formed: the body and method are forwarded, credentials are stripped, scopes come from auth.
  const ok = await api.fetch(request(), {}, { props, auth });
  assert.equal(ok.status, 200);
  assert.equal(captured[0].body, '{"jsonrpc":"2.0","id":1,"method":"ping"}');
  assert.equal(captured[0].request.method, "POST");
  assert.equal(captured[0].request.headers.get("authorization"), null);
  assert.equal(captured[0].request.headers.get("cookie"), null);
  assert.notEqual(captured[0].request.headers.get("x-hq-actor"), "forged");

  const refusals = [
    ["no auth", { props, auth: undefined }],
    ["no props", { props: undefined, auth }],
    [
      "props of another user",
      {
        props: { ...props, oid: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
        auth,
      },
    ],
    [
      "props without a grant id",
      { props: { v: 1, tid, oid, authorizedAt: 1 }, auth },
    ],
    ["a v2 props", { props: { ...props, v: 2 }, auth }],
    [
      "props carrying a refresh token field only",
      { props: { ...props, grantId: undefined, entraRefreshToken: "x" }, auth },
    ],
    [
      "a client id longer than the signed actor allows",
      {
        props,
        auth: { ...auth, clientId: `https://${"a".repeat(300)}.example.com/x` },
      },
    ],
    [
      "a client id with a space",
      { props, auth: { ...auth, clientId: "bad client" } },
    ],
  ];
  const before = captured.length;
  for (const [label, context] of refusals) {
    const response = await api.fetch(request(), {}, context);
    assert.equal(response.status, 401, label);
    assert.match(
      response.headers.get("www-authenticate"),
      /error="invalid_token"/u,
      label,
    );
  }
  assert.equal(captured.length, before, "nothing was forwarded");

  // A disallowed Origin is refused before the token is even looked at.
  const origin = await api.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { origin: "https://evil.example.com" },
      body: "{}",
    }),
    {},
    { props, auth },
  );
  assert.equal(origin.status, 403);
});
