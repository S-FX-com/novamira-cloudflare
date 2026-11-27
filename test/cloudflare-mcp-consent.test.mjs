// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  CLIENT_ID,
  ORIGIN,
  RESOURCE,
  authorize,
  authorizeUrl,
  consentHandle,
  createBrowser,
  createHarness,
  exchangeCode,
  pkce,
  signInAndExchange,
} from "./cloudflare-mcp-support.mjs";

/** The per-transaction sealed upstream cookie in a jar (its name carries a hash of the state). */
const upstreamName = (jar) =>
  [...jar.keys()].find((name) => name.startsWith("__Host-hq_mcp_up-"));

/* ------------------------------ consent ------------------------------- */

async function tokenScopes(harness, options) {
  const { tokens } = await signInAndExchange(harness, options);
  return tokens.scope;
}

test("consent never widens: ticked scopes outside the request are ignored, even if forged", async (t) => {
  const harness = await createHarness(t);
  // The client asked for hq:read only; the form is forged to tick everything.
  const scope = await tokenScopes(harness, {
    scope: "hq:read",
    tick: [
      "hq:read",
      "hq:push",
      "hq:restore",
      "hq:setup",
      "hq:backup",
      "admin",
    ],
  });
  assert.equal(scope, "hq:read");
  const registered = harness.rpcCalls.find(
    (call) => call.method === "registerGrant",
  ).input;
  assert.deepEqual(registered.scopes, ["hq:read"]);
});

test("consent grants requested ∩ ticked and nothing else", async (t) => {
  const harness = await createHarness(t);
  assert.equal(
    await tokenScopes(harness, { scope: "hq:read hq:push", tick: ["hq:read"] }),
    "hq:read",
  );
  assert.equal(
    await tokenScopes(harness, {
      scope: "hq:read hq:push",
      tick: ["hq:read", "hq:push"],
    }),
    "hq:read hq:push",
  );
  // Ticking a scope that was not requested but offered: dropped.
  assert.equal(
    await tokenScopes(harness, {
      scope: "hq:read hq:backup",
      tick: ["hq:backup", "hq:restore"],
    }),
    "hq:backup",
  );
});

test("a request that names no offered scope is a request for hq:read only", async (t) => {
  const harness = await createHarness(t);
  for (const scope of [null, "", "offline_access openid"]) {
    const browser = createBrowser(harness);
    const flow = await authorize(harness, browser, {
      scope,
      tick: ["hq:read", "hq:push"],
    });
    assert.match(flow.consentHtml, /value="hq:read" checked/u);
    assert.doesNotMatch(flow.consentHtml, /value="hq:push"/u);
    assert.ok(flow.code, String(scope));
    const token = await exchangeCode(harness, {
      code: flow.code,
      verifier: flow.pkce.verifier,
    });
    assert.equal(token.json.scope, "hq:read");
  }
});

test("allow with nothing ticked, and deny, answer the client with access_denied and create no grant", async (t) => {
  const harness = await createHarness(t);
  for (const options of [
    { tick: [] },
    { decision: "deny" },
    { tick: ["hq:push"], scope: "hq:read" },
  ]) {
    const browser = createBrowser(harness);
    const flow = await authorize(harness, browser, options);
    assert.equal(flow.submitted.status, 302);
    const target = new URL(flow.location);
    assert.equal(target.origin, "https://app.example.com");
    assert.equal(target.searchParams.get("error"), "access_denied");
    assert.equal(target.searchParams.get("state"), "client-state-123");
    assert.equal(target.searchParams.get("iss"), ORIGIN);
    assert.equal(target.searchParams.get("code"), null);
  }
  assert.equal(
    harness.rpcCalls.filter((call) => call.method === "registerGrant").length,
    0,
  );
  assert.doesNotMatch(harness.kv.dump(), /^grant:/mu);
});

test("consent is always asked and never remembered", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const first = await authorize(harness, browser, {});
  assert.ok(first.code);
  const second = await authorize(harness, browser, {});
  assert.equal(
    second.consent.status,
    200,
    "the page is shown again for the same client and user",
  );
  assert.ok(second.code);
  const names = [...browser.cookies.keys()];
  assert.ok(!names.some((name) => name.includes("approvals")), names.join(","));
});

test("the consent page is a hardened, escaped, script-free page", async (t) => {
  const harness = await createHarness(t, {
    clientDocument: { client_name: '<img src=x onerror="alert(1)">‮evil' },
  });
  const browser = createBrowser(harness);
  const flow = await authorize(harness, browser, {
    scope: "hq:read hq:restore",
  });
  const { consent, consentHtml } = flow;
  assert.equal(consent.status, 200);
  assert.match(consent.headers.get("content-type"), /^text\/html/u);
  const csp = consent.headers.get("content-security-policy");
  assert.match(csp, /frame-ancestors 'none'/u);
  assert.match(csp, /script-src 'self' 'unsafe-eval'/u);
  assert.doesNotMatch(csp, /unsafe-inline/u);
  assert.doesNotMatch(
    csp,
    /form-action/u,
    "form-action would block the redirect chain in Chrome",
  );
  assert.equal(consent.headers.get("x-frame-options"), "DENY");
  assert.equal(consent.headers.get("cache-control"), "no-store");
  assert.equal(consent.headers.get("x-content-type-options"), "nosniff");
  // A navigation form post under `no-referrer` carries `Origin: null`; the page
  // must not inherit that policy (header and meta, so neither can be undone alone).
  assert.equal(consent.headers.get("referrer-policy"), "same-origin");
  assert.match(consentHtml, /<meta name="referrer" content="same-origin">/u);
  // Client-supplied text is escaped and stripped of bidi controls.
  assert.doesNotMatch(consentHtml, /<img/u);
  assert.match(
    consentHtml,
    /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;evil/u,
  );
  assert.ok(!consentHtml.includes("‮"));
  // No script, no inline style, no event handler attribute.
  assert.doesNotMatch(
    consentHtml,
    /<script|<style|<[^>]*\s(style|on[a-z]+)=/iu,
  );
  // What the human needs to decide: client id, redirect host, overwrite warning.
  assert.match(consentHtml, /app\.example\.com/u);
  assert.ok(consentHtml.includes(CLIENT_ID));
  assert.match(consentHtml, /overwrite a live site/u);
  // Only hq:read is pre-ticked.
  assert.equal([...consentHtml.matchAll(/ checked>/gu)].length, 1);
  assert.match(consentHtml, /value="hq:read" checked>/u);
  // The binding cookie: __Host-, Secure, HttpOnly, Lax.
  const cookies = consent.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(
    cookies[0],
    /^__Host-oauth-consent-[0-9a-f]{16}=[0-9a-f]{64}; .*Secure.*HttpOnly.*SameSite=Lax/iu,
  );
});

test("a loopback redirect is shown with a warning", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const flow = await authorize(harness, browser, {
    redirectUri: "http://127.0.0.1:45871/callback",
  });
  assert.match(flow.consentHtml, /127\.0\.0\.1/u);
  assert.match(flow.consentHtml, /app running on your own computer/u);
  assert.ok(flow.code);
  assert.equal(new URL(flow.redirect).origin, "http://127.0.0.1:45871");
});

/* ---------------------------- POST /authorize --------------------------- */

async function consentFor(browser, options = {}) {
  const verifierPair = await pkce();
  const consent = await browser.get(
    authorizeUrl({ ...options, challenge: verifierPair.challenge }),
  );
  return {
    consent,
    handle: consentHandle(await consent.text()),
    pkce: verifierPair,
  };
}

test("a consent post needs the handle, the browser's cookie, a same-origin source and a form", async (t) => {
  const harness = await createHarness(t);
  const alice = createBrowser(harness);
  const { handle } = await consentFor(alice);
  const body = { handle, decision: "approve", scope: "hq:read" };

  // Another browser has the handle (say, from a forwarded link) but not the cookie.
  const mallory = createBrowser(harness);
  const stolen = await mallory.post(`${ORIGIN}/authorize`, body);
  assert.equal(stolen.status, 400);
  assert.equal(stolen.headers.get("location"), null);

  // Cross-origin and cross-site posts are refused before the library is asked.
  for (const headers of [
    { origin: "https://evil.example.com" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ]) {
    const refused = await alice.post(`${ORIGIN}/authorize`, body, { headers });
    assert.equal(refused.status, 403, JSON.stringify(headers));
  }
  // Not a form, no handle, no decision, repeated handle, oversized.
  const notForm = await alice.post(`${ORIGIN}/authorize`, "x", {
    headers: { "content-type": "text/plain" },
  });
  assert.equal(notForm.status, 400);
  assert.equal(
    (await alice.post(`${ORIGIN}/authorize`, { decision: "approve" })).status,
    400,
  );
  assert.equal(
    (await alice.post(`${ORIGIN}/authorize`, { handle })).status,
    400,
  );
  assert.equal(
    (await alice.post(`${ORIGIN}/authorize`, { handle, decision: "maybe" }))
      .status,
    400,
  );
  const repeated = new URLSearchParams({ handle, decision: "approve" });
  repeated.append("handle", "other");
  assert.equal((await alice.post(`${ORIGIN}/authorize`, repeated)).status, 400);
  assert.equal(
    (
      await alice.post(`${ORIGIN}/authorize`, {
        handle,
        decision: "approve",
        pad: "x".repeat(8000),
      })
    ).status,
    400,
  );

  // The handle still works once, for the browser that opened the page...
  const ok = await alice.post(`${ORIGIN}/authorize`, body);
  assert.equal(ok.status, 302);
  assert.match(
    ok.headers.get("location"),
    /^https:\/\/login\.microsoftonline\.com\//u,
  );
  // ...and never again.
  const replay = await alice.post(`${ORIGIN}/authorize`, body);
  assert.equal(replay.status, 400);
  assert.equal(replay.headers.get("location"), null);
});

test("methods other than GET and POST are 405 on /authorize and POST on the callback is 405", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const response = await browser.request(`${ORIGIN}/authorize`, { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "GET, POST");
  }
  const callback = await browser.request(`${ORIGIN}/oauth/entra/callback`, {
    method: "POST",
  });
  assert.equal(callback.status, 405);
});

/* ------------------------------ redirect URIs --------------------------- */

test("redirect URIs: loopback is port-agnostic but host-strict; everything else is exact", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const acceptable = [
    "https://app.example.com/callback",
    "http://127.0.0.1:1/callback",
    "http://127.0.0.1:65535/callback",
  ];
  for (const redirectUri of acceptable) {
    const verifierPair = await pkce();
    const response = await browser.get(
      authorizeUrl({ redirectUri, challenge: verifierPair.challenge }),
    );
    assert.equal(response.status, 200, redirectUri);
  }
  const refused = [
    "http://localhost:5000/callback", // 127.0.0.1 is not localhost
    "http://127.0.0.2:5000/callback",
    "http://127.0.0.1:5000/other",
    "https://app.example.com/callback/extra",
    "https://app.example.com/Callback",
    "https://app.example.com:8443/callback",
    "http://app.example.com/callback",
    "https://evil.example.com/callback",
    "https://app.example.com.evil.example.com/callback",
    "javascript:alert(1)",
    "",
  ];
  for (const redirectUri of refused) {
    const verifierPair = await pkce();
    const response = await browser.get(
      authorizeUrl({ redirectUri, challenge: verifierPair.challenge }),
    );
    assert.equal(response.status, 400, redirectUri);
    assert.equal(
      response.headers.get("location"),
      null,
      "an untrusted redirect URI is never redirected to",
    );
  }
});

test("PKCE: S256 is required, plain is refused, a wrong verifier fails", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const verifierPair = await pkce();
  // The client and redirect URI are valid, so the error goes back to the client.
  for (const extra of [
    { method: "plain", challenge: verifierPair.verifier },
    { method: undefined, challenge: undefined },
    { method: "S512", challenge: verifierPair.challenge },
  ]) {
    const response = await browser.get(authorizeUrl(extra));
    assert.equal(response.status, 302, JSON.stringify(extra));
    const target = new URL(response.headers.get("location"));
    assert.equal(target.origin, "https://app.example.com");
    assert.equal(target.searchParams.get("error"), "invalid_request");
    assert.equal(target.searchParams.get("code"), null);
  }
  // The implicit flow does not exist.
  const implicit = await browser.get(
    authorizeUrl({
      challenge: verifierPair.challenge,
      extra: { response_type: "token" },
    }),
  );
  assert.ok([302, 400].includes(implicit.status));
  if (implicit.status === 302) {
    assert.equal(
      new URL(implicit.headers.get("location")).searchParams.get("error"),
      "unsupported_response_type",
    );
  }
  // A wrong verifier at the token endpoint.
  const flow = await authorize(harness, browser, {});
  const bad = await exchangeCode(harness, {
    code: flow.code,
    verifier: "x".repeat(43),
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, "invalid_grant");
});

/* ----------------------- upstream (Microsoft) callback ------------------- */

const MEMBER_FAILURES = [
  [
    "a guest account (acct = 1)",
    { acct: 1 },
    403,
    /Guest and external accounts are not allowed/u,
  ],
  [
    "an external UPN",
    { preferred_username: "x_gmail.com#EXT#@s-fx.com" },
    403,
    /cannot be used/u,
  ],
  [
    "a UPN domain that is not allowed",
    { preferred_username: "mallory@evil.example.com" },
    403,
    /domain/u,
  ],
  [
    "another tenant",
    { tid: "99999999-8888-4777-8666-555555555555" },
    403,
    /Wrong Microsoft tenant/u,
  ],
  [
    "a missing acct claim",
    { acct: undefined },
    500,
    /optional claim &quot;acct&quot;/u,
  ],
];

for (const [label, claims, status, pattern] of MEMBER_FAILURES) {
  test(`the upstream callback applies the dashboard's membership rules: ${label}`, async (t) => {
    const harness = await createHarness(t);
    harness.mock.state.extraClaims = claims;
    const browser = createBrowser(harness);
    const flow = await authorize(harness, browser, {});
    const text = await flow.callback.text();
    assert.equal(flow.callback.status, status, text);
    assert.match(text, pattern);
    assert.equal(
      flow.callback.headers.get("location"),
      null,
      "the client is not redirected to",
    );
    assert.equal(
      harness.rpcCalls.filter((call) => call.method === "registerGrant").length,
      0,
    );
    assert.doesNotMatch(harness.kv.dump(), /^grant:/mu);
    // The transaction cookies are cleared on the failure.
    assert.equal(upstreamName(browser.cookies), undefined);
    assert.ok(
      harness.events.some((event) => event.type === "upstream_denied"),
      "the failure is observable",
    );
  });
}

test("the upstream callback applies required roles", async (t) => {
  const harness = await createHarness(t, {
    env: { ENTRA_REQUIRED_ROLES: "HQ.User" },
  });
  const flow = await authorize(harness, createBrowser(harness), {});
  assert.equal(flow.callback.status, 403);
  assert.match(await flow.callback.text(), /has not been assigned the role/u);
  const allowed = await createHarness(t, {
    env: { ENTRA_REQUIRED_ROLES: "HQ.User" },
  });
  allowed.mock.state.extraClaims = { roles: ["HQ.User"] };
  const ok = await authorize(allowed, createBrowser(allowed), {});
  assert.ok(ok.code);
});

test("the upstream transaction is bound to the browser, single-use and tamper-evident", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const flow = await authorize(harness, browser, {});
  assert.ok(flow.code);
  // Replaying the callback URL (the cookies are cleared) is refused.
  const replay = await browser.get(flow.callbackUrl);
  assert.equal(replay.status, 400);
  assert.equal(replay.headers.get("location"), null);

  // A callback opened in a different browser.
  const victimPage = createBrowser(harness);
  const verifierPair = await pkce();
  const consent = await victimPage.get(
    authorizeUrl({ challenge: verifierPair.challenge }),
  );
  const submitted = await victimPage.post(`${ORIGIN}/authorize`, {
    handle: consentHandle(await consent.text()),
    decision: "approve",
    scope: "hq:read",
  });
  const callbackUrl = harness.mock.authorize(submitted.headers.get("location"));
  const stranger = createBrowser(harness);
  const foreign = await stranger.get(callbackUrl);
  assert.equal(foreign.status, 400);
  assert.equal(foreign.headers.get("location"), null);

  // The library's cookie is right but the sealed verifier cookie is missing or forged.
  const mutations = [
    (jar) => jar.delete(upstreamName(jar)),
    (jar) => jar.set(upstreamName(jar), `${jar.get(upstreamName(jar))}x`),
    (jar) => jar.set(upstreamName(jar), "v1.AAAA.BBBB"),
    (jar) => jar.set(upstreamName(jar), "garbage"),
  ];
  for (const mutate of mutations) {
    const victim = createBrowser(harness);
    const pair = await pkce();
    const page = await victim.get(authorizeUrl({ challenge: pair.challenge }));
    const posted = await victim.post(`${ORIGIN}/authorize`, {
      handle: consentHandle(await page.text()),
      decision: "approve",
      scope: "hq:read",
    });
    const url = harness.mock.authorize(posted.headers.get("location"));
    const jar = new Map(victim.cookies);
    mutate(jar);
    victim.cookies = jar;
    const response = await victim.get(url);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
  }
});

test("the upstream callback binds the ID token to this transaction's nonce and to the sealed cookie's state", async (t) => {
  // An ID token without the nonce (or with another one) is not accepted.
  const noNonce = await createHarness(t);
  noNonce.mock.state.omitNonce = true;
  const refused = await authorize(noNonce, createBrowser(noNonce), {});
  assert.equal(refused.callback.status, 400);
  assert.equal(refused.callback.headers.get("location"), null);
  assert.match(await refused.callback.text(), /could not be verified/u);
  assert.equal(
    noNonce.rpcCalls.filter((call) => call.method === "registerGrant").length,
    0,
  );

  // A sealed cookie from another transaction (its state differs) is refused even
  // though it is authentic and the library's own cookie matches.
  const harness = await createHarness(t);
  const start = async () => {
    const browser = createBrowser(harness);
    const pair = await pkce();
    const page = await browser.get(authorizeUrl({ challenge: pair.challenge }));
    const posted = await browser.post(`${ORIGIN}/authorize`, {
      handle: consentHandle(await page.text()),
      decision: "approve",
      scope: "hq:read",
    });
    return { browser, location: posted.headers.get("location") };
  };
  const first = await start();
  const second = await start();
  const jar = new Map(first.browser.cookies);
  jar.set(
    upstreamName(first.browser.cookies),
    second.browser.cookies.get(upstreamName(second.browser.cookies)),
  );
  first.browser.cookies = jar;
  const swapped = await first.browser.get(
    harness.mock.authorize(first.location),
  );
  assert.equal(swapped.status, 400);
  assert.equal(swapped.headers.get("location"), null);
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "upstream_denied" && event.reason === "state_mismatch",
    ),
  );
});

test("the sealed upstream cookie expires after ten minutes even if the library's record did not", async (t) => {
  const start = Date.UTC(2026, 10, 27, 12, 0, 0);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const harness = await createHarness(t);
  harness.kv.ignoreExpiry = true;
  const browser = createBrowser(harness);
  const pair = await pkce();
  const page = await browser.get(authorizeUrl({ challenge: pair.challenge }));
  const posted = await browser.post(`${ORIGIN}/authorize`, {
    handle: consentHandle(await page.text()),
    decision: "approve",
    scope: "hq:read",
  });
  t.mock.timers.tick(11 * 60 * 1000);
  const callback = await browser.get(
    harness.mock.authorize(posted.headers.get("location")),
  );
  assert.equal(callback.status, 400);
  assert.equal(callback.headers.get("location"), null);
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "upstream_denied" && event.reason === "login_expired",
    ),
  );
});

test("two authorizations in flight in one browser do not clobber each other", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const begin = async () => {
    const pair = await pkce();
    const page = await browser.get(
      authorizeUrl({
        challenge: pair.challenge,
        state: `state-${pair.challenge.slice(0, 6)}`,
      }),
    );
    const posted = await browser.post(`${ORIGIN}/authorize`, {
      handle: consentHandle(await page.text()),
      decision: "approve",
      scope: "hq:read",
    });
    return { pair, location: posted.headers.get("location") };
  };
  const first = await begin();
  const second = await begin();
  const names = [...browser.cookies.keys()].filter((name) =>
    name.startsWith("__Host-hq_mcp_up-"),
  );
  assert.equal(names.length, 2, "one sealed cookie per transaction");
  // Finish them out of order.
  const secondDone = await browser.get(harness.mock.authorize(second.location));
  const firstDone = await browser.get(harness.mock.authorize(first.location));
  for (const done of [secondDone, firstDone]) {
    assert.equal(done.status, 302);
    assert.ok(new URL(done.headers.get("location")).searchParams.get("code"));
  }
  assert.equal(
    upstreamName(browser.cookies),
    undefined,
    "each transaction cleared its own cookie",
  );
});

test("Entra cancelling the sign-in sends the client access_denied, without Entra's text", async (t) => {
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const verifierPair = await pkce();
  const page = await browser.get(
    authorizeUrl({ challenge: verifierPair.challenge }),
  );
  const posted = await browser.post(`${ORIGIN}/authorize`, {
    handle: consentHandle(await page.text()),
    decision: "approve",
    scope: "hq:read",
  });
  const callbackUrl = harness.mock.authorize(posted.headers.get("location"), {
    error: "access_denied",
  });
  const callback = await browser.get(callbackUrl);
  assert.equal(callback.status, 302);
  const target = new URL(callback.headers.get("location"));
  assert.equal(target.origin, "https://app.example.com");
  assert.equal(target.searchParams.get("error"), "access_denied");
  assert.equal(target.searchParams.get("state"), "client-state-123");
  assert.doesNotMatch(callback.headers.get("location"), /SENTINEL/u);
  assert.doesNotMatch(JSON.stringify(harness.events), /SENTINEL/u);
});

test("Entra failures at the code exchange are specific pages, not grants", async (t) => {
  for (const [mode, status, pattern] of [
    ["unavailable", 503, /unavailable/u],
    ["invalid_client", 500, /client secret/u],
    ["no_id_token", 400, /could not be verified|did not complete/u],
  ]) {
    const harness = await createHarness(t);
    harness.mock.state.tokenMode = mode;
    const flow = await authorize(harness, createBrowser(harness), {});
    assert.equal(flow.callback.status, status, mode);
    assert.match(await flow.callback.text(), pattern, mode);
    assert.equal(flow.callback.headers.get("location"), null, mode);
  }
});

/* ------------------------------ metadata -------------------------------- */

test("discovery metadata: CIMD on, DCR off, S256 only, five scopes, the configured issuer", async (t) => {
  const harness = await createHarness(t);
  const as = await harness.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
  );
  assert.equal(as.status, 200);
  const metadata = await as.json();
  assert.equal(metadata.issuer, ORIGIN);
  assert.equal(metadata.authorization_endpoint, `${ORIGIN}/authorize`);
  assert.equal(metadata.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(metadata.registration_endpoint, undefined);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(metadata.response_types_supported, ["code"]);
  assert.deepEqual(metadata.grant_types_supported, [
    "authorization_code",
    "refresh_token",
  ]);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(metadata.scopes_supported, [
    "hq:read",
    "hq:backup",
    "hq:setup",
    "hq:push",
    "hq:restore",
  ]);
  assert.deepEqual(metadata.protected_resources, [RESOURCE]);

  const resource = await harness.fetch(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`),
  );
  assert.equal(resource.status, 200);
  const prm = await resource.json();
  assert.equal(prm.resource, RESOURCE);
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  assert.deepEqual(prm.scopes_supported, ["hq:read"]);
  assert.deepEqual(prm.bearer_methods_supported, ["header"]);

  // Dynamic client registration does not exist.
  const register = await harness.fetch(
    new Request(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://evil.example.com/cb"],
        client_name: "x",
      }),
    }),
  );
  assert.equal(register.status, 404);
  // Non-OAuth routes fall through to the dashboard fallback.
  assert.equal(
    await (await harness.fetch(new Request(`${ORIGIN}/`))).text(),
    "dashboard",
  );
});
