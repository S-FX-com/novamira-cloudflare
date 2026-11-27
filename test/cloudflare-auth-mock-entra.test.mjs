// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The mock IdP is test infrastructure that later workerd integration tests rely
 * on, so its own behaviour (the Entra rules it enforces) is pinned here: a mock
 * that silently accepted a bad request would make every negative test above
 * meaningless.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AUTHORITY,
  CLIENT_ID,
  CLIENT_SECRET,
  PUBLIC_ORIGIN,
  TENANT_ID,
  b64urlDecodeToString,
  createClock,
  createMockEntra,
  rewriteFetch,
  startMockEntraServer,
} from "./helpers/mock-entra.mjs";

const challengeFor = async (verifier) =>
  Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");

const VERIFIER = "v".repeat(43);

function authorizeUrl(challenge, overrides = {}) {
  const url = new URL(`${AUTHORITY}/${TENANT_ID}/oauth2/v2.0/authorize`);
  const params = {
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: `${PUBLIC_ORIGIN}/auth/callback`,
    response_mode: "query",
    scope: "openid profile",
    state: "state-0123456789abcdef",
    nonce: "nonce-0123456789abcdef",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...overrides,
  };
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

async function tokenCall(mock, form, headers = {}) {
  return mock.fetch(`${AUTHORITY}/${TENANT_ID}/oauth2/v2.0/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });
}

async function issueCode(mock, challenge, options) {
  return new URL(
    mock.authorize(authorizeUrl(challenge), options),
  ).searchParams.get("code");
}

const redeemForm = (code, extra = {}) => ({
  client_id: CLIENT_ID,
  client_secret: CLIENT_SECRET,
  grant_type: "authorization_code",
  code,
  redirect_uri: `${PUBLIC_ORIGIN}/auth/callback`,
  code_verifier: VERIFIER,
  ...extra,
});

test("the mock enforces PKCE, the secret, the redirect URI, single use and the no-Origin rule", async () => {
  const clock = createClock();
  const mock = await createMockEntra({ now: clock.now });
  const challenge = await challengeFor(VERIFIER);

  const good = await tokenCall(
    mock,
    redeemForm(await issueCode(mock, challenge)),
  );
  assert.equal(good.status, 200);
  const body = await good.json();
  assert.ok(body.id_token && body.access_token);
  assert.equal(
    body.refresh_token,
    undefined,
    "no offline_access, no refresh token",
  );

  const code = await issueCode(mock, challenge);
  await tokenCall(mock, redeemForm(code));
  const reused = await (await tokenCall(mock, redeemForm(code))).json();
  assert.equal(reused.error, "invalid_grant");
  assert.deepEqual(reused.error_codes, [54005]);

  const wrongVerifier = await (
    await tokenCall(
      mock,
      redeemForm(await issueCode(mock, challenge), {
        code_verifier: "w".repeat(43),
      }),
    )
  ).json();
  assert.equal(wrongVerifier.error, "invalid_grant");

  const wrongRedirect = await (
    await tokenCall(
      mock,
      redeemForm(await issueCode(mock, challenge), {
        redirect_uri: `${PUBLIC_ORIGIN}/oauth/entra/callback`,
      }),
    )
  ).json();
  assert.equal(wrongRedirect.error, "invalid_grant");

  const wrongSecret = await tokenCall(
    mock,
    redeemForm(await issueCode(mock, challenge), { client_secret: "nope" }),
  );
  assert.equal(wrongSecret.status, 401);
  assert.equal((await wrongSecret.json()).error, "invalid_client");

  const withOrigin = await tokenCall(
    mock,
    redeemForm(await issueCode(mock, challenge)),
    { origin: PUBLIC_ORIGIN },
  );
  assert.equal(
    withOrigin.status,
    400,
    "Entra refuses client credentials with an Origin header",
  );

  const late = await issueCode(mock, challenge);
  clock.advance(61_000);
  assert.equal(
    (await (await tokenCall(mock, redeemForm(late))).json()).error,
    "invalid_grant",
    "codes live about a minute",
  );

  const wrongType = await mock.fetch(
    `${AUTHORITY}/${TENANT_ID}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
  );
  assert.equal(wrongType.status, 400);
  assert.deepEqual(mock.state.unhandled, []);
});

test("the mock validates authorize requests like Entra and models prompt=none", async () => {
  const mock = await createMockEntra();
  const challenge = await challengeFor(VERIFIER);
  for (const bad of [
    { client_id: "wrong" },
    { response_type: "id_token" },
    { response_mode: "form_post" },
    { code_challenge_method: "plain" },
    { code_challenge: undefined },
    { scope: "profile" },
    { state: undefined },
    { nonce: undefined },
    { redirect_uri: "https://evil.example/cb" },
  ]) {
    assert.throws(
      () => mock.authorize(authorizeUrl(challenge, bad)),
      /invalid authorize request/u,
      JSON.stringify(bad),
    );
  }
  assert.throws(
    () => mock.authorize(authorizeUrl(challenge).replace(TENANT_ID, "common")),
    /tenant-pinned/u,
  );

  mock.state.browserSession = null;
  const silent = new URL(
    mock.authorize(authorizeUrl(challenge, { prompt: "none" })),
  );
  assert.equal(silent.searchParams.get("error"), "login_required");
  assert.equal(silent.searchParams.get("state"), "state-0123456789abcdef");
  mock.state.browserSession = {
    oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    upn: "alice@s-fx.com",
    name: "Alice",
    loginHint: "h",
  };
  assert.ok(
    new URL(
      mock.authorize(authorizeUrl(challenge, { prompt: "none" })),
    ).searchParams.has("code"),
  );
  const errored = new URL(
    mock.authorize(authorizeUrl(challenge), { error: "access_denied" }),
  );
  assert.equal(errored.searchParams.get("error"), "access_denied");
});

test("minted tokens are real RS256 JWTs, and malformed variants have the advertised shape", async () => {
  const mock = await createMockEntra();
  const token = await mock.mintIdToken({ custom: 1 });
  const [h, p, s] = token.split(".");
  assert.deepEqual(JSON.parse(b64urlDecodeToString(h)), {
    typ: "JWT",
    alg: "RS256",
    kid: mock.activeKid,
  });
  assert.equal(JSON.parse(b64urlDecodeToString(p)).custom, 1);
  const jwk = mock.jwks().keys[0];
  const key = await crypto.subtle.importKey(
    "jwk",
    { ...jwk, ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  assert.equal(
    await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      Buffer.from(s, "base64url"),
      new TextEncoder().encode(`${h}.${p}`),
    ),
    true,
  );

  assert.equal(
    (await mock.mintIdToken({}, { alg: "none", signWith: "unsigned" })).split(
      ".",
    )[2],
    "",
  );
  assert.equal(
    JSON.parse(
      b64urlDecodeToString(
        (await mock.mintIdToken({}, { omitKid: true })).split(".")[0],
      ),
    ).kid,
    undefined,
  );
  const claims = JSON.parse(
    b64urlDecodeToString(
      (await mock.mintIdToken({ acct: undefined, tid: "x" })).split(".")[1],
    ),
  );
  assert.equal("acct" in claims, false, "undefined removes a claim");
  assert.equal(claims.tid, "x");
  assert.equal(claims.iss, `${AUTHORITY}/${TENANT_ID}/v2.0`);
  assert.equal(claims.acct, undefined);

  // Foreign signatures do not verify under the published key.
  const [fh, fp, fs] = (
    await mock.mintIdToken({}, { signWith: "foreign" })
  ).split(".");
  assert.equal(
    await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      Buffer.from(fs, "base64url"),
      new TextEncoder().encode(`${fh}.${fp}`),
    ),
    false,
  );
});

test("key rotation: addKey publishes and activates, unpublish retires", async () => {
  const mock = await createMockEntra();
  const first = mock.activeKid;
  const second = await mock.addKey({ kid: "second" });
  assert.equal(mock.activeKid, second);
  assert.deepEqual(
    mock
      .jwks()
      .keys.map((key) => key.kid)
      .sort(),
    [first, second].sort(),
  );
  mock.unpublish(first);
  assert.deepEqual(
    mock.jwks().keys.map((key) => key.kid),
    [second],
  );
  const hidden = await mock.addKey({
    kid: "unpublished",
    publish: false,
    activate: false,
  });
  assert.ok(!mock.jwks().keys.some((key) => key.kid === hidden));
});

test("the in-process fetch is hermetic: any other host fails loudly and is recorded", async () => {
  const mock = await createMockEntra();
  await assert.rejects(mock.fetch("https://evil.example/x"), TypeError);
  await assert.rejects(
    mock.fetch("https://graph.microsoft.com/v1.0/me"),
    TypeError,
  );
  assert.deepEqual(mock.state.unhandled, [
    "GET https://evil.example/x",
    "GET https://graph.microsoft.com/v1.0/me",
  ]);
  const unknown = await mock.fetch(`${AUTHORITY}/${TENANT_ID}/something-else`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(
    await mock
      .fetch(`${AUTHORITY}/${TENANT_ID}/discovery/v2.0/keys`)
      .then((r) => r.json()),
    mock.jwks(),
  );
});

test("refresh grants: rotation, and every switchable failure mode", async () => {
  const mock = await createMockEntra();
  const call = async (token) =>
    tokenCall(mock, {
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token: token,
    });
  const first = mock.issueRefreshToken();
  const ok = await (await call(first)).json();
  assert.ok(ok.refresh_token && ok.refresh_token !== first);
  assert.equal(
    (await (await call(first)).json()).error,
    "invalid_grant",
    "the old refresh token is spent",
  );

  mock.state.refreshMode = "invalid_grant";
  mock.state.refreshInvalidGrantCodes = [50057];
  const dead = await (await call(ok.refresh_token)).json();
  assert.deepEqual([dead.error, dead.error_codes], ["invalid_grant", [50057]]);
  mock.state.refreshMode = "unavailable";
  assert.equal((await call(ok.refresh_token)).status, 503);
  mock.state.refreshMode = "throttled";
  assert.equal((await call(ok.refresh_token)).status, 429);
  mock.state.refreshMode = "invalid_client";
  assert.equal((await call(ok.refresh_token)).status, 401);
  mock.state.refreshMode = "network";
  await assert.rejects(call(ok.refresh_token), TypeError);
});

test("the loopback server serves the same endpoints for workerd integration tests", async () => {
  const mock = await createMockEntra();
  const server = await startMockEntraServer(mock);
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const viaRewrite = rewriteFetch(server.url);

    const jwks = await (
      await viaRewrite(`${AUTHORITY}/${TENANT_ID}/discovery/v2.0/keys`)
    ).json();
    assert.deepEqual(jwks, mock.jwks());

    // Interactive authorize signs the configured account in at once (302 with a code).
    const challenge = await challengeFor(VERIFIER);
    const authorize = await viaRewrite(authorizeUrl(challenge), {
      redirect: "manual",
    });
    assert.equal(authorize.status, 302);
    const callback = new URL(authorize.headers.get("location"));
    assert.equal(
      callback.origin + callback.pathname,
      `${PUBLIC_ORIGIN}/auth/callback`,
    );
    const code = callback.searchParams.get("code");
    assert.ok(code);

    const redeemed = await viaRewrite(
      `${AUTHORITY}/${TENANT_ID}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(redeemForm(code)).toString(),
      },
    );
    assert.equal(redeemed.status, 200);
    assert.ok((await redeemed.json()).id_token);

    // The control surface flips a failure mode.
    await viaRewrite(`${AUTHORITY}/__mock/config`, {
      method: "POST",
      body: JSON.stringify({ jwksMode: "status503" }),
    });
    assert.equal(
      (await viaRewrite(`${AUTHORITY}/${TENANT_ID}/discovery/v2.0/keys`))
        .status,
      503,
    );

    const logout = await viaRewrite(
      `${AUTHORITY}/${TENANT_ID}/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(`${PUBLIC_ORIGIN}/auth/callback`)}`,
      { redirect: "manual" },
    );
    assert.equal(logout.status, 302);

    // rewriteFetch refuses any host other than the Entra authority.
    await assert.rejects(viaRewrite("https://evil.example/x"), TypeError);
  } finally {
    await server.close();
  }
});
