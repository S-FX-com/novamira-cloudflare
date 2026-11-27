// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  CLIENT_ID,
  ORIGIN,
  RESOURCE,
  authorize,
  createBrowser,
  createHarness,
  exchangeCode,
  mcpCall,
  refreshToken,
  revokeToken,
  signInAndExchange,
} from "./cloudflare-mcp-support.mjs";

test("full round trip: consent, Entra, code, token, /mcp, refresh, revoke", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);

  // 1. The consent page: client facts, scopes, hq:read only pre-ticked.
  const flow = await authorize(harness, browser, { scope: "hq:read hq:push" });
  assert.equal(flow.consent.status, 200);
  assert.match(flow.consentHtml, /Test MCP Client/u);
  assert.match(flow.consentHtml, /app\.example\.com/u);
  assert.match(flow.consentHtml, /value="hq:read" checked/u);
  assert.match(flow.consentHtml, /value="hq:push">/u);
  assert.doesNotMatch(flow.consentHtml, /value="hq:restore"/u);

  // 2. Consent leads to the tenant-pinned Entra authorization endpoint.
  assert.match(
    flow.location,
    /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]+\/oauth2\/v2\.0\/authorize\?/u,
  );
  const upstream = new URL(flow.location);
  assert.equal(
    upstream.searchParams.get("scope"),
    "openid profile offline_access",
  );
  assert.equal(
    upstream.searchParams.get("redirect_uri"),
    `${ORIGIN}/oauth/entra/callback`,
  );
  assert.equal(upstream.searchParams.get("code_challenge_method"), "S256");

  // 3. The callback hands the client its code, with RFC 9207 iss and the client's state.
  assert.equal(flow.callback.status, 302);
  assert.ok(flow.code);
  assert.equal(flow.state, "client-state-123");
  assert.equal(flow.iss, ORIGIN);
  assert.equal(new URL(flow.redirect).origin, "https://app.example.com");

  // 4. Code to token: audience-bound, 15 minutes, refresh token, granted scope only.
  const token = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(token.status, 200, token.text);
  assert.equal(token.json.token_type, "bearer");
  assert.equal(token.json.expires_in, 900);
  assert.equal(token.json.scope, "hq:read");
  assert.equal(token.json.resource, RESOURCE);
  assert.ok(token.json.refresh_token);

  // 5. The grant was registered with the Durable Object, in milliseconds.
  const registered = harness.rpcCalls.find(
    (call) => call.method === "registerGrant",
  ).input;
  assert.equal(registered.clientId, CLIENT_ID);
  assert.deepEqual(registered.scopes, ["hq:read"]);
  assert.ok(registered.createdAt > 1_000_000_000_000, "milliseconds");
  assert.equal(
    registered.expiresAt - registered.createdAt,
    30 * 24 * 60 * 60 * 1000,
  );
  assert.equal(registered.identity.oid, harness.mock.state.account.oid);

  // 6. /mcp with the bearer token reaches the handler through the signed actor.
  const call = await mcpCall(harness, token.json.access_token, "tools/call", {
    name: "hosting_profiles_list",
    arguments: {},
  });
  assert.equal(call.status, 200, call.text);
  assert.equal(
    JSON.parse(call.json.result.content[0].text)[0].name,
    "production",
  );
  const reached = harness.seen.at(-1);
  assert.equal(reached.actor.channel, "mcp");
  assert.equal(reached.actor.oid, harness.mock.state.account.oid);
  assert.equal(reached.actor.clientId, CLIENT_ID);
  assert.deepEqual(reached.actor.scopes, ["hq:read"]);
  assert.equal(reached.headers.get("authorization"), null);
  assert.equal(reached.headers.get("cookie"), null);

  // 7. Refresh: a new access token, a rotated refresh token.
  const refreshed = await refreshToken(harness, token.json.refresh_token);
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.notEqual(refreshed.json.refresh_token, token.json.refresh_token);
  assert.equal(
    (await mcpCall(harness, refreshed.json.access_token, "tools/list")).status,
    200,
  );

  // 8. Revocation of the refresh token kills the grant and every token under it.
  const revoked = await revokeToken(
    harness,
    refreshed.json.refresh_token,
    "refresh_token",
  );
  assert.equal(revoked.status, 200);
  const after = await mcpCall(
    harness,
    refreshed.json.access_token,
    "tools/list",
  );
  assert.equal(after.status, 401);
  assert.equal(
    (await refreshToken(harness, refreshed.json.refresh_token)).status,
    400,
  );
  // ...and the index was reconciled.
  assert.equal(
    harness.stores.grants.listFor(harness.actorKeyFor()).length,
    0,
    "the revoked grant left the Durable Object's index",
  );
  assert.deepEqual(harness.fetchLog.unexpected, []);
});

test("no token, a wrong audience token and an Entra token are refused at /mcp", async (t) => {
  const harness = await createHarness(t);
  const anonymous = await mcpCall(harness, undefined, "tools/list");
  assert.equal(anonymous.status, 401);
  assert.equal(
    anonymous.response.headers.get("www-authenticate"),
    'Bearer realm="OAuth", resource_metadata="https://hq.s-fx.com/.well-known/oauth-protected-resource/mcp", scope="hq:read"',
  );
  const entraToken = await harness.mock.mintIdToken({}, { nonce: "x" });
  assert.equal((await mcpCall(harness, entraToken, "tools/list")).status, 401);
  assert.equal(
    (await mcpCall(harness, "not:a:token", "tools/list")).status,
    401,
  );
  assert.equal(harness.seen.length, 0, "nothing reached the Durable Object");
});

test("signInAndExchange helper works for later tests", async (t) => {
  const harness = await createHarness(t);
  const { tokens } = await signInAndExchange(harness);
  assert.ok(tokens.access_token);
});
