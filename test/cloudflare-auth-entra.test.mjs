// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";

import {
  AuthDenied,
  buildAuthorizeUrl,
  buildEndSessionUrl,
  buildMcpUpstreamAuthorizeUrl,
  codeChallengeS256,
  exchangeAuthorizationCode,
  newCodeVerifier,
  parseAuthConfig,
  refreshWithEntra,
  validateIdToken,
} from "../dist/cloudflare/auth/index.js";
import {
  ACCESS_TOKEN_SENTINEL,
  CLIENT_ID,
  CLIENT_SECRET,
  ERROR_DESCRIPTION_SENTINEL,
  OTHER_TENANT_ID,
  PUBLIC_ORIGIN,
  TENANT_ID,
  authEnv,
  createAuthHarness,
} from "./helpers/mock-entra.mjs";

const NONCE = "nonce-0123456789abcdefghij";
const STATE = "state-0123456789abcdefghij";

async function denial(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      error instanceof AuthDenied,
      `expected AuthDenied, got ${String(error)}`,
    );
    return error;
  }
  return assert.fail("expected AuthDenied");
}

/* -------------------------------------------------------------------------- */
/* Authorize URLs                                                              */
/* -------------------------------------------------------------------------- */

test("PKCE S256 matches the RFC 7636 appendix B vector", async () => {
  assert.equal(
    await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
  const verifier = newCodeVerifier();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(verifier, newCodeVerifier());
});

test("the dashboard authorize URL is a tenant-pinned code+PKCE request", async () => {
  const { config } = await createAuthHarness();
  const challenge = await codeChallengeS256("v".repeat(43));
  const url = new URL(
    buildAuthorizeUrl(config, {
      state: STATE,
      nonce: NONCE,
      codeChallenge: challenge,
    }),
  );
  assert.equal(
    url.origin + url.pathname,
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize`,
  );
  const query = Object.fromEntries(url.searchParams);
  assert.deepEqual(query, {
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: `${PUBLIC_ORIGIN}/auth/callback`,
    response_mode: "query",
    scope: "openid profile",
    state: STATE,
    nonce: NONCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  assert.ok(!url.search.includes("client_secret"));
  assert.ok(
    url.search.includes("scope=openid%20profile"),
    "spaces are %20 encoded",
  );
});

test("silent re-validation adds prompt=none and the login hint, nothing else", async () => {
  const { config } = await createAuthHarness();
  const challenge = await codeChallengeS256("v".repeat(43));
  const url = new URL(
    buildAuthorizeUrl(config, {
      state: STATE,
      nonce: NONCE,
      codeChallenge: challenge,
      silent: true,
      loginHint: "hint+/=value",
    }),
  );
  assert.equal(url.searchParams.get("prompt"), "none");
  assert.equal(url.searchParams.get("login_hint"), "hint+/=value");
  assert.equal(url.searchParams.get("scope"), "openid profile");
  assert.equal(
    url.searchParams.get("redirect_uri"),
    `${PUBLIC_ORIGIN}/auth/callback`,
  );
  assert.equal(url.searchParams.has("offline_access"), false);
});

test("the MCP upstream variant asks for offline_access and returns to /oauth/entra/callback", async () => {
  const { config } = await createAuthHarness();
  const challenge = await codeChallengeS256("v".repeat(43));
  const url = new URL(
    buildMcpUpstreamAuthorizeUrl(config, {
      state: STATE,
      nonce: NONCE,
      codeChallenge: challenge,
    }),
  );
  assert.equal(url.searchParams.get("scope"), "openid profile offline_access");
  assert.equal(
    url.searchParams.get("redirect_uri"),
    `${PUBLIC_ORIGIN}/oauth/entra/callback`,
  );
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("response_mode"), "query");
  assert.equal(url.searchParams.has("prompt"), false, "never silent");
});

test("authorize inputs that are not well-formed are programmer errors without values", async () => {
  const { config } = await createAuthHarness();
  const challenge = await codeChallengeS256("v".repeat(43));
  const bad = [
    { state: "short", nonce: NONCE, codeChallenge: challenge },
    { state: STATE, nonce: "bad nonce!!bad nonce!!", codeChallenge: challenge },
    { state: STATE, nonce: NONCE, codeChallenge: "tooshort" },
    {
      state: STATE,
      nonce: NONCE,
      codeChallenge: challenge,
      loginHint: "has space",
    },
    {
      state: STATE,
      nonce: NONCE,
      codeChallenge: challenge,
      loginHint: "x".repeat(600),
    },
  ];
  for (const request of bad) {
    assert.throws(
      () => buildAuthorizeUrl(config, request),
      (error) =>
        error instanceof TypeError && !String(error.message).includes("short"),
    );
  }
});

test("the end-session URL names the registered post-logout URI and an optional hint", async () => {
  const { config } = await createAuthHarness();
  const url = new URL(buildEndSessionUrl(config, { logoutHint: "abc123" }));
  assert.equal(url.pathname, `/${TENANT_ID}/oauth2/v2.0/logout`);
  assert.equal(
    url.searchParams.get("post_logout_redirect_uri"),
    `${PUBLIC_ORIGIN}/auth/signed-out`,
  );
  assert.equal(url.searchParams.get("logout_hint"), "abc123");
  const plain = new URL(
    buildEndSessionUrl(config, { logoutHint: "has space" }),
  );
  assert.equal(plain.searchParams.has("logout_hint"), false);
});

/* -------------------------------------------------------------------------- */
/* Code exchange                                                               */
/* -------------------------------------------------------------------------- */

async function authorizeAndGetCode(h, { flow = "dashboard", account } = {}) {
  const verifier = newCodeVerifier(h.random);
  const request = {
    state: STATE,
    nonce: NONCE,
    codeChallenge: await codeChallengeS256(verifier),
  };
  const url =
    flow === "mcp"
      ? buildMcpUpstreamAuthorizeUrl(h.config, request)
      : buildAuthorizeUrl(h.config, request);
  const callback = new URL(h.mock.authorize(url, account ? { account } : {}));
  return { code: callback.searchParams.get("code"), verifier };
}

test("exchangeAuthorizationCode redeems with the secret, PKCE and no Origin", async () => {
  const h = await createAuthHarness();
  const { code, verifier } = await authorizeAndGetCode(h);
  const result = await exchangeAuthorizationCode(
    h.config,
    { code, codeVerifier: verifier },
    { fetch: h.mock.fetch },
  );
  assert.deepEqual(
    Object.keys(result),
    ["idToken"],
    "no refresh token, no access token",
  );
  assert.ok(!JSON.stringify(result).includes(ACCESS_TOKEN_SENTINEL));

  const [call] = h.mock.callsTo("/oauth2/v2.0/token");
  assert.equal(call.method, "POST");
  assert.equal(
    call.url,
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
  );
  assert.equal(call.redirect, "manual");
  assert.equal(
    call.headers["content-type"],
    "application/x-www-form-urlencoded",
  );
  assert.equal(
    call.headers.origin,
    undefined,
    "Entra rejects client credentials sent with an Origin",
  );
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.headers.referer, undefined);
  const form = Object.fromEntries(new URLSearchParams(call.body));
  assert.deepEqual(form, {
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: "authorization_code",
    code,
    redirect_uri: `${PUBLIC_ORIGIN}/auth/callback`,
    code_verifier: verifier,
    scope: "openid profile",
  });
});

test("the exchanged id_token validates end to end", async () => {
  const h = await createAuthHarness();
  const { code, verifier } = await authorizeAndGetCode(h);
  const { idToken } = await exchangeAuthorizationCode(
    h.config,
    { code, codeVerifier: verifier },
    { fetch: h.mock.fetch },
  );
  const principal = await validateIdToken(idToken, {
    config: h.config,
    jwks: h.jwks,
    nonce: NONCE,
    now: h.clock.now(),
  });
  assert.equal(
    principal.key,
    `${TENANT_ID}:0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d`,
  );
  assert.equal(principal.upn, "alice@s-fx.com");
  assert.equal(principal.loginHint, "mock-login-hint-alice");
});

test("the MCP flow returns the refresh token and redeems at the MCP redirect URI", async () => {
  const h = await createAuthHarness();
  const { code, verifier } = await authorizeAndGetCode(h, { flow: "mcp" });
  const result = await exchangeAuthorizationCode(
    h.config,
    { code, codeVerifier: verifier, flow: "mcp" },
    { fetch: h.mock.fetch },
  );
  assert.ok(result.refreshToken?.startsWith("mock-refresh-token-"));
  const [call] = h.mock.callsTo("/oauth2/v2.0/token");
  const form = new URLSearchParams(call.body);
  assert.equal(
    form.get("redirect_uri"),
    `${PUBLIC_ORIGIN}/oauth/entra/callback`,
  );
  assert.equal(form.get("scope"), "openid profile offline_access");
  assert.ok(!JSON.stringify(result).includes(ACCESS_TOKEN_SENTINEL));
});

test("the dashboard flow never returns a refresh token even if Entra sent one", async () => {
  const h = await createAuthHarness();
  const fetch = async (url, init) => {
    const response = await h.mock.fetch(url, init);
    const body = await response.json();
    return Response.json({ ...body, refresh_token: "stray-refresh-token" });
  };
  const { code, verifier } = await authorizeAndGetCode(h);
  const result = await exchangeAuthorizationCode(
    h.config,
    { code, codeVerifier: verifier },
    { fetch },
  );
  assert.equal("refreshToken" in result, false);
});

test("an MCP exchange without a refresh token fails closed", async () => {
  const h = await createAuthHarness();
  const { code, verifier } = await authorizeAndGetCode(h, { flow: "mcp" });
  const withoutRefresh = async (url, init) => {
    const body = await (await h.mock.fetch(url, init)).json();
    delete body.refresh_token;
    return Response.json(body);
  };
  const error = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code, codeVerifier: verifier, flow: "mcp" },
      { fetch: withoutRefresh },
    ),
  );
  assert.deepEqual(
    [error.code, error.reason],
    ["idp_error", "exchange_response_invalid"],
  );
});

test("code-exchange failures are classified and never leak bodies, codes or secrets", async () => {
  const h = await createAuthHarness();
  const cases = [];

  // Reused code.
  {
    const { code, verifier } = await authorizeAndGetCode(h);
    await exchangeAuthorizationCode(
      h.config,
      { code, codeVerifier: verifier },
      { fetch: h.mock.fetch },
    );
    cases.push([
      "reused code",
      { code, codeVerifier: verifier },
      "login_expired",
      "exchange_invalid_grant",
    ]);
  }
  // Wrong PKCE verifier.
  {
    const { code } = await authorizeAndGetCode(h);
    cases.push([
      "wrong verifier",
      { code, codeVerifier: newCodeVerifier(h.random) },
      "login_expired",
      "exchange_invalid_grant",
    ]);
  }
  // Unknown code.
  cases.push([
    "unknown code",
    { code: "mock-code-unknown", codeVerifier: "v".repeat(43) },
    "login_expired",
    "exchange_invalid_grant",
  ]);

  for (const [label, request, code, reason] of cases) {
    const error = await denial(
      exchangeAuthorizationCode(h.config, request, { fetch: h.mock.fetch }),
    );
    assert.equal(error.code, code, label);
    assert.equal(error.reason, reason, label);
    assert.equal(error.diagnostics.oauthError, "invalid_grant");
    assert.ok(Array.isArray(error.diagnostics.aadstsCodes));
    assert.equal(
      error.diagnostics.correlationId,
      "00000000-0000-4000-8000-000000000002",
    );
  }

  // Rejected client credentials: our own misconfiguration.
  h.mock.state.tokenMode = "invalid_client";
  const rejected = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code: "c", codeVerifier: "v".repeat(43) },
      { fetch: h.mock.fetch },
    ),
  );
  assert.equal(rejected.code, "auth_misconfigured");
  assert.equal(rejected.reason, "exchange_client_rejected");

  for (const [mode, code, reason] of [
    ["unavailable", "idp_unavailable", "server_error"],
    ["html", "idp_unavailable", "server_error"],
    ["no_id_token", "idp_error", "exchange_response_invalid"],
  ]) {
    h.mock.state.tokenMode = "ok";
    const { code: freshCode, verifier } = await authorizeAndGetCode(h);
    h.mock.state.tokenMode = mode;
    const error = await denial(
      exchangeAuthorizationCode(
        h.config,
        { code: freshCode, codeVerifier: verifier },
        { fetch: h.mock.fetch },
      ),
    );
    assert.equal(error.code, code, mode);
    assert.equal(error.reason, reason, mode);
  }

  // Transport failures.
  h.mock.state.tokenMode = "network";
  const network = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code: "c", codeVerifier: "v".repeat(43) },
      { fetch: h.mock.fetch },
    ),
  );
  assert.deepEqual(
    [network.code, network.reason],
    ["idp_unavailable", "network"],
  );

  const timeout = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code: "c", codeVerifier: "v".repeat(43) },
      {
        fetch: () =>
          Promise.reject(
            Object.assign(new Error("slow"), { name: "TimeoutError" }),
          ),
      },
    ),
  );
  assert.deepEqual(
    [timeout.code, timeout.reason],
    ["idp_unavailable", "timeout"],
  );

  const throttled = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code: "c", codeVerifier: "v".repeat(43) },
      {
        fetch: async () =>
          Response.json({ error: "temporarily_unavailable" }, { status: 429 }),
      },
    ),
  );
  assert.equal(throttled.reason, "rate_limited");

  const redirect = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code: "c", codeVerifier: "v".repeat(43) },
      {
        fetch: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example" },
          }),
      },
    ),
  );
  assert.equal(
    redirect.code,
    "idp_error",
    "a redirect from the token endpoint is not followed",
  );

  const oversized = await denial(
    exchangeAuthorizationCode(
      h.config,
      { code: "c", codeVerifier: "v".repeat(43) },
      {
        fetch: async () =>
          new Response("x".repeat(100 * 1024), { status: 200 }),
      },
    ),
  );
  assert.equal(oversized.code, "idp_error");

  // Nothing that surfaced carries a secret, a code, a verifier or Entra's free text.
  const surfaces = [];
  for (const [, request] of cases) {
    const error = await denial(
      exchangeAuthorizationCode(h.config, request, { fetch: h.mock.fetch }),
    );
    surfaces.push(
      error.message,
      error.stack,
      JSON.stringify(error),
      inspect(error, { depth: 6, showHidden: true }),
    );
  }
  for (const text of surfaces) {
    for (const secret of [
      CLIENT_SECRET,
      ERROR_DESCRIPTION_SENTINEL,
      ACCESS_TOKEN_SENTINEL,
      "mock-code-",
      "AADSTS",
    ]) {
      assert.ok(!text.includes(secret), `${secret} leaked`);
    }
  }
});

test("invalid exchange inputs never reach the network", async () => {
  const h = await createAuthHarness();
  for (const request of [
    { code: "", codeVerifier: "v".repeat(43) },
    { code: "x".repeat(5000), codeVerifier: "v".repeat(43) },
    { code: "c", codeVerifier: "" },
  ]) {
    const error = await denial(
      exchangeAuthorizationCode(h.config, request, { fetch: h.mock.fetch }),
    );
    assert.equal(error.code, "state_invalid");
  }
  assert.equal(h.mock.state.stats.tokenCalls, 0);
});

/* -------------------------------------------------------------------------- */
/* Refresh classification                                                      */
/* -------------------------------------------------------------------------- */

test("refresh success returns rotated tokens and an id_token to re-validate", async () => {
  const h = await createAuthHarness();
  const refreshToken = h.mock.issueRefreshToken();
  const result = await refreshWithEntra(h.config, refreshToken, {
    fetch: h.mock.fetch,
  });
  assert.equal(result.status, "ok");
  assert.notEqual(
    result.tokens.refreshToken,
    refreshToken,
    "Entra rotates refresh tokens",
  );
  assert.ok(!JSON.stringify(result).includes(ACCESS_TOKEN_SENTINEL));
  const principal = await validateIdToken(result.tokens.idToken, {
    config: h.config,
    jwks: h.jwks,
    nonce: null,
    now: h.clock.now(),
  });
  assert.equal(principal.oid, "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
  const [call] = h.mock.callsTo("/oauth2/v2.0/token");
  const form = new URLSearchParams(call.body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(call.headers.origin, undefined);
});

test("only positive evidence classifies a refresh as invalid_grant", async () => {
  const h = await createAuthHarness();
  const token = h.mock.issueRefreshToken();
  for (const codes of [[50057], [50173], [70043], [700082], [70008], [50105]]) {
    h.mock.state.refreshMode = "invalid_grant";
    h.mock.state.refreshInvalidGrantCodes = codes;
    const result = await refreshWithEntra(h.config, token, {
      fetch: h.mock.fetch,
    });
    assert.equal(result.status, "invalid_grant", String(codes));
    assert.deepEqual(result.diagnostics.aadstsCodes, codes);
  }

  // A listed AADSTS code under another OAuth error name still counts (50105 arrives as interaction_required).
  const interaction = await refreshWithEntra(h.config, token, {
    fetch: async () =>
      Response.json(
        { error: "interaction_required", error_codes: [50105] },
        { status: 400 },
      ),
  });
  assert.equal(interaction.status, "invalid_grant");

  // A user who must sign in again (MFA, Conditional Access, expired session)
  // cannot be refreshed silently: the MCP client has to restart authorisation,
  // so these revoke instead of answering 503 forever.
  for (const [error, codes] of [
    ["interaction_required", [50076]],
    ["interaction_required", [50079]],
    ["interaction_required", [53003]],
    ["login_required", [50132]],
    ["consent_required", []],
  ]) {
    const result = await refreshWithEntra(h.config, token, {
      fetch: async () =>
        Response.json({ error, error_codes: codes }, { status: 400 }),
    });
    assert.equal(result.status, "invalid_grant", `${error} ${String(codes)}`);
  }

  // An unrecognised refresh token is invalid_grant from Entra.
  h.mock.state.refreshMode = "ok";
  const unknown = await refreshWithEntra(
    h.config,
    "mock-refresh-token-never-issued",
    { fetch: h.mock.fetch },
  );
  assert.equal(unknown.status, "invalid_grant");
  assert.equal(
    (await refreshWithEntra(h.config, "", { fetch: h.mock.fetch })).status,
    "invalid_grant",
  );
});

test("outages and our own faults are transient: they must never revoke", async () => {
  const h = await createAuthHarness();
  const token = h.mock.issueRefreshToken();
  const expectations = [
    ["network", "network"],
    ["unavailable", "server_error"],
    ["throttled", "rate_limited"],
    ["html", "server_error"],
    ["invalid_client", "client_rejected"],
  ];
  for (const [mode, reason] of expectations) {
    h.mock.state.refreshMode = mode;
    const result = await refreshWithEntra(h.config, token, {
      fetch: h.mock.fetch,
    });
    assert.equal(result.status, "transient", mode);
    assert.equal(result.reason, reason, mode);
  }
  const timeout = await refreshWithEntra(h.config, token, {
    fetch: () =>
      Promise.reject(Object.assign(new Error("slow"), { name: "AbortError" })),
  });
  assert.deepEqual([timeout.status, timeout.reason], ["transient", "timeout"]);

  // Anything unrecognised is transient too, not a revocation.
  for (const [status, body, reason] of [
    [400, { error: "invalid_request", error_codes: [9002326] }, "rejected"],
    [400, { error: "invalid_scope" }, "rejected"],
    [400, { error: "unsupported_grant_type" }, "rejected"],
    [403, { error: "access_denied", error_codes: [530032] }, "rejected"],
    [400, "not json at all", "response_invalid"],
  ]) {
    const result = await refreshWithEntra(h.config, token, {
      fetch: async () =>
        typeof body === "string"
          ? new Response(body, { status })
          : Response.json(body, { status }),
    });
    assert.equal(result.status, "transient", JSON.stringify(body));
    assert.equal(result.reason, reason, JSON.stringify(body));
  }
});

test("refresh results carry no secrets or free text", async () => {
  const h = await createAuthHarness();
  const token = h.mock.issueRefreshToken();
  const rendered = [];
  for (const mode of ["invalid_grant", "unavailable", "invalid_client", "ok"]) {
    h.mock.state.refreshMode = mode;
    rendered.push(
      inspect(
        await refreshWithEntra(h.config, token, { fetch: h.mock.fetch }),
        { depth: 8 },
      ),
    );
  }
  for (const text of rendered) {
    assert.ok(!text.includes(CLIENT_SECRET));
    assert.ok(!text.includes(ERROR_DESCRIPTION_SENTINEL));
    assert.ok(!text.includes(ACCESS_TOKEN_SENTINEL));
    assert.ok(!text.includes("AADSTS"));
  }
});

/* -------------------------------------------------------------------------- */
/* validateIdToken: positive paths                                             */
/* -------------------------------------------------------------------------- */

async function validate(h, claims = {}, tokenOptions = {}, overrides = {}) {
  const token = await h.mock.mintIdToken(claims, {
    nonce: NONCE,
    ...tokenOptions,
  });
  return validateIdToken(token, {
    config: overrides.config ?? h.config,
    jwks: overrides.jwks ?? h.jwks,
    nonce: "nonce" in overrides ? overrides.nonce : NONCE,
    now: overrides.now ?? h.clock.now(),
  });
}

test("a valid member token yields a principal keyed by tid:oid", async () => {
  const h = await createAuthHarness();
  const principal = await validate(h, { roles: ["HQ.Member"] });
  assert.deepEqual(
    { ...principal },
    {
      key: `${TENANT_ID}:0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d`,
      tid: TENANT_ID,
      oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      upn: "alice@s-fx.com",
      name: "Alice Example",
      loginHint: "mock-login-hint-alice",
      roles: ["HQ.Member"],
    },
  );
});

test("identity is tid:oid, lower-cased; display fields never change it", async () => {
  const h = await createAuthHarness();
  const base = await validate(h);
  const renamed = await validate(h, {
    preferred_username: "ALICE.NEW-NAME@S-FX.COM",
    name: "A completely different name",
    email: "someone.else@evil.example",
    upn: "other@evil.example",
    sub: "a-different-pairwise-sub",
  });
  assert.equal(
    renamed.key,
    base.key,
    "email, upn, preferred_username, name and sub are display only",
  );
  assert.equal(
    renamed.upn,
    "ALICE.NEW-NAME@S-FX.COM",
    "display value kept as given",
  );
  const upper = await validate(h, {
    oid: "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D",
  });
  assert.equal(upper.key, base.key);
  assert.equal(upper.oid, base.oid);
});

test("the same oid in another tenant is a different identity, and the other tenant is refused", async () => {
  const a = await createAuthHarness();
  const b = await createAuthHarness({
    env: { ENTRA_TENANT_ID: OTHER_TENANT_ID },
    mock: { tenantId: OTHER_TENANT_ID },
  });
  await b.mock.addKey({ kid: "tenant-b-key" }); // tenant B signs with its own key
  const principalA = await validate(a);
  const principalB = await validate(b);
  assert.equal(principalA.oid, principalB.oid, "same oid");
  assert.notEqual(
    principalA.key,
    principalB.key,
    "different tid, different identity",
  );
  assert.equal(principalB.key, `${OTHER_TENANT_ID}:${principalB.oid}`);

  // A token minted for tenant B never validates against tenant A's configuration.
  const tokenB = await b.mock.mintIdToken({}, { nonce: NONCE });
  const crossKeys = a.jwks; // tenant A's key cache: the signature will not verify...
  const error = await denial(
    validateIdToken(tokenB, {
      config: a.config,
      jwks: crossKeys,
      nonce: NONCE,
      now: a.clock.now(),
    }),
  );
  assert.equal(error.code, "token_invalid");
  // ...and even with B's keys in hand, A's configuration rejects the issuer and tid.
  const withBKeys = await denial(
    validateIdToken(tokenB, {
      config: a.config,
      jwks: b.jwks,
      nonce: NONCE,
      now: a.clock.now(),
    }),
  );
  assert.deepEqual(
    [withBKeys.code, withBKeys.reason],
    ["tenant_mismatch", "iss_mismatch"],
  );
});

test("roles are informational unless required; a groups-overage payload authorises nothing", async () => {
  const h = await createAuthHarness();
  const overage = {
    hasgroups: true,
    _claim_names: { groups: "src1" },
    _claim_sources: {
      src1: {
        endpoint: "https://graph.microsoft.com/v1.0/users/x/getMemberObjects",
      },
    },
  };
  const principal = await validate(h, overage);
  assert.deepEqual([...principal.roles], []);
  for (const key of ["groups", "hasgroups", "_claim_names", "_claim_sources"]) {
    assert.ok(!(key in principal));
  }
  // The overage endpoint is never contacted: the only upstream call was the key fetch.
  assert.deepEqual(
    h.mock.calls.map((call) => new URL(call.url).pathname),
    [`/${TENANT_ID}/discovery/v2.0/keys`],
  );
  // Overage by itself does not rescue a token that fails any rule.
  const noAcct = await denial(validate(h, { ...overage, acct: undefined }));
  assert.equal(noAcct.reason, "acct_missing");
});

test("a refresh-issued token is accepted without a nonce only when the caller says so", async () => {
  const h = await createAuthHarness();
  const token = await h.mock.mintIdToken({});
  const principal = await validateIdToken(token, {
    config: h.config,
    jwks: h.jwks,
    nonce: null,
    now: h.clock.now(),
  });
  assert.ok(principal.key);
  const error = await denial(
    validateIdToken(token, {
      config: h.config,
      jwks: h.jwks,
      nonce: NONCE,
      now: h.clock.now(),
    }),
  );
  assert.equal(error.reason, "nonce_missing");
});

test("principal display fields are sanitised and bounded", async () => {
  const h = await createAuthHarness();
  const principal = await validate(h, {
    name: `  Line\nBreak\u0000 ${"n".repeat(400)}`,
    login_hint: "has a space",
  });
  assert.ok(!/[\u0000-\u001f]/u.test(principal.name));
  assert.ok(principal.name.length <= 256);
  assert.equal(principal.loginHint, null, "a malformed login_hint is dropped");
  const blank = await validate(h, { name: "   ", login_hint: undefined });
  assert.equal(blank.name, null);
  assert.equal(blank.loginHint, null);
});

/* -------------------------------------------------------------------------- */
/* validateIdToken: the negative matrix                                        */
/* -------------------------------------------------------------------------- */

const wrong = "ffffffff-ffff-4fff-8fff-ffffffffffff";

function timeClaims(h) {
  const seconds = Math.floor(h.clock.now() / 1000);
  return { seconds };
}

test("claim rules: every deviation is denied with the right code and reason", async () => {
  const h = await createAuthHarness();
  const { seconds } = timeClaims(h);
  const issuer = (tenant) => `https://login.microsoftonline.com/${tenant}/v2.0`;

  // [label, claims, expected code, expected reason]
  const matrix = [
    // iss
    [
      "issuer of another tenant",
      { iss: issuer(OTHER_TENANT_ID) },
      "tenant_mismatch",
      "iss_mismatch",
    ],
    [
      "v1 issuer",
      { iss: `https://sts.windows.net/${TENANT_ID}/` },
      "tenant_mismatch",
      "iss_mismatch",
    ],
    [
      "issuer with trailing slash",
      { iss: `${issuer(TENANT_ID)}/` },
      "tenant_mismatch",
      "iss_mismatch",
    ],
    [
      "templated issuer",
      { iss: "https://login.microsoftonline.com/{tenantid}/v2.0" },
      "tenant_mismatch",
      "iss_mismatch",
    ],
    ["issuer missing", { iss: undefined }, "tenant_mismatch", "iss_mismatch"],
    // tid
    ["wrong tid", { tid: OTHER_TENANT_ID }, "tenant_mismatch", "tid_mismatch"],
    ["tid missing", { tid: undefined }, "tenant_mismatch", "tid_mismatch"],
    ["tid not a string", { tid: 5 }, "tenant_mismatch", "tid_mismatch"],
    // aud
    ["wrong aud", { aud: wrong }, "token_invalid", "aud_mismatch"],
    [
      "aud array containing the client id",
      { aud: [CLIENT_ID] },
      "token_invalid",
      "aud_mismatch",
    ],
    ["aud missing", { aud: undefined }, "token_invalid", "aud_mismatch"],
    [
      "aud api:// form",
      { aud: `api://${CLIENT_ID}` },
      "token_invalid",
      "aud_mismatch",
    ],
    // ver
    ["ver 1.0", { ver: "1.0" }, "token_invalid", "ver_mismatch"],
    ["ver missing", { ver: undefined }, "token_invalid", "ver_mismatch"],
    ["ver numeric", { ver: 2 }, "token_invalid", "ver_mismatch"],
    // time
    [
      "expired beyond skew",
      { exp: seconds - 61 },
      "token_invalid",
      "token_expired",
    ],
    [
      "expired long ago",
      { exp: seconds - 7200, iat: seconds - 10800, nbf: seconds - 10800 },
      "token_invalid",
      "token_expired",
    ],
    ["exp missing", { exp: undefined }, "token_invalid", "exp_missing"],
    [
      "exp as string",
      { exp: String(seconds + 3600) },
      "token_invalid",
      "exp_missing",
    ],
    [
      "not yet valid beyond skew",
      { nbf: seconds + 61 },
      "token_invalid",
      "token_not_yet_valid",
    ],
    ["nbf missing", { nbf: undefined }, "token_invalid", "nbf_missing"],
    [
      "issued in the future",
      { iat: seconds + 61 },
      "token_invalid",
      "iat_in_future",
    ],
    ["iat missing", { iat: undefined }, "token_invalid", "iat_missing"],
    // oid / sub
    ["oid not a GUID", { oid: "not-a-guid" }, "token_invalid", "oid_invalid"],
    ["oid missing", { oid: undefined }, "token_invalid", "oid_invalid"],
    ["oid numeric", { oid: 12345 }, "token_invalid", "oid_invalid"],
    ["sub missing", { sub: undefined }, "token_invalid", "sub_missing"],
    // acct
    ["guest (acct 1)", { acct: 1 }, "not_a_member", "acct_not_member"],
    ["acct as a string", { acct: "0" }, "not_a_member", "acct_not_member"],
    ["acct null", { acct: null }, "not_a_member", "acct_not_member"],
    ["acct absent", { acct: undefined }, "auth_misconfigured", "acct_missing"],
    // idp
    [
      "idp differs from iss",
      { idp: "https://sts.windows.net/72f988bf-86f1-41af-91ab-2d7cd011db47/" },
      "not_a_member",
      "idp_mismatch",
    ],
    ["idp not a string", { idp: 1 }, "not_a_member", "idp_mismatch"],
    // UPN
    [
      "#EXT# guest UPN",
      { preferred_username: "bob_contoso.com#EXT#@s-fx.onmicrosoft.com" },
      "not_a_member",
      "username_ext",
    ],
    [
      "#EXT# in an allowed domain",
      { preferred_username: "bob_contoso.com#EXT#@s-fx.com" },
      "not_a_member",
      "username_ext",
    ],
    [
      "#ext# lower-case",
      { preferred_username: "bob#ext#@s-fx.com" },
      "not_a_member",
      "username_ext",
    ],
    [
      "wrong domain",
      { preferred_username: "mallory@evil.com" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "suffix attack",
      { preferred_username: "alice@s-fx.com.evil.com" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "prefix attack",
      { preferred_username: "alice@evil-s-fx.com" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "subdomain",
      { preferred_username: "alice@eu.s-fx.com" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "two at-signs",
      { preferred_username: "alice@evil.com@s-fx.com" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "no at-sign",
      { preferred_username: "alice" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "empty local part",
      { preferred_username: "@s-fx.com" },
      "domain_not_allowed",
      "domain_not_allowed",
    ],
    [
      "username missing",
      { preferred_username: undefined },
      "domain_not_allowed",
      "username_missing",
    ],
    [
      "username not a string",
      { preferred_username: ["alice@s-fx.com"] },
      "domain_not_allowed",
      "username_missing",
    ],
  ];
  for (const [label, claims, code, reason] of matrix) {
    const error = await denial(validate(h, claims));
    assert.equal(error.code, code, `${label}: code`);
    assert.equal(error.reason, reason, `${label}: reason`);
  }
});

test("the 60 second skew is honoured on both sides", async () => {
  const h = await createAuthHarness();
  const { seconds } = timeClaims(h);
  await validate(h, { exp: seconds - 30 });
  await validate(h, { nbf: seconds + 30 });
  await validate(h, { iat: seconds + 30 });
  // Exactly at the edge.
  await validate(h, { exp: seconds - 59 });
  const edge = await denial(validate(h, { exp: seconds - 60 }));
  assert.equal(edge.reason, "token_expired");
});

test("nonce: mismatch, absence and a near-miss are denied; the comparison is exact", async () => {
  const h = await createAuthHarness();
  for (const [claims, tokenOptions, reason] of [
    [{ nonce: "another-nonce-0123456789ab" }, {}, "nonce_mismatch"],
    [{ nonce: `${NONCE} ` }, {}, "nonce_mismatch"],
    [{ nonce: NONCE.toUpperCase() }, {}, "nonce_mismatch"],
    [{ nonce: NONCE.slice(0, -1) }, {}, "nonce_mismatch"],
    [{ nonce: undefined }, { nonce: undefined }, "nonce_missing"],
    [{ nonce: "" }, {}, "nonce_missing"],
    [{ nonce: 12345 }, {}, "nonce_missing"],
  ]) {
    const error = await denial(validate(h, claims, tokenOptions));
    assert.equal(error.code, "token_invalid");
    assert.equal(error.reason, reason, JSON.stringify(claims));
  }
});

test("ENTRA_REQUIRE_ACCT=false relaxes absence only; a present acct is still enforced", async () => {
  const h = await createAuthHarness({ env: { ENTRA_REQUIRE_ACCT: "false" } });
  const principal = await validate(h, { acct: undefined });
  assert.ok(principal.key);
  for (const acct of [1, "0", null, 2]) {
    const error = await denial(validate(h, { acct }));
    assert.equal(error.reason, "acct_not_member", String(acct));
  }
});

test("required roles: the roles claim must intersect, and groups never stand in", async () => {
  const h = await createAuthHarness({
    env: { ENTRA_REQUIRED_ROLES: "HQ.Member,HQ.Admin" },
  });
  assert.deepEqual(
    [...(await validate(h, { roles: ["HQ.Admin"] })).roles],
    ["HQ.Admin"],
  );
  assert.ok(await validate(h, { roles: ["Other", "HQ.Member"] }));
  for (const [label, claims] of [
    ["roles absent", {}],
    ["empty roles", { roles: [] }],
    ["other roles", { roles: ["Reader"] }],
    ["roles as a string", { roles: "HQ.Member" }],
    ["roles with a non-string", { roles: ["HQ.Member", 7] }],
    ["case differs", { roles: ["hq.member"] }],
    [
      "a groups claim named like the role",
      { roles: undefined, groups: ["HQ.Member"] },
    ],
    ["overage payload", { hasgroups: true, _claim_names: { groups: "src1" } }],
  ]) {
    const error = await denial(validate(h, claims));
    assert.equal(error.code, "role_required", label);
    assert.equal(error.reason, "roles_missing", label);
  }
});

test("rules run in DESIGN order: the first failure wins", async () => {
  const h = await createAuthHarness({
    env: { ENTRA_REQUIRED_ROLES: "HQ.Member" },
  });
  const { seconds } = timeClaims(h);
  const everythingWrong = {
    iss: "https://evil.example/",
    tid: OTHER_TENANT_ID,
    aud: wrong,
    ver: "1.0",
    exp: seconds - 9999,
    nbf: seconds + 9999,
    iat: seconds + 9999,
    nonce: "wrong-nonce-0123456789abc",
    oid: "nope",
    sub: undefined,
    acct: 1,
    idp: "elsewhere",
    preferred_username: "x#EXT#@evil.com",
  };
  const order = [
    ["iss", "iss_mismatch"],
    ["tid", "tid_mismatch"],
    ["aud", "aud_mismatch"],
    ["ver", "ver_mismatch"],
    ["exp", "token_expired"],
    ["nbf", "token_not_yet_valid"],
    ["iat", "iat_in_future"],
    ["nonce", "nonce_mismatch"],
    ["oid", "oid_invalid"],
    ["sub", "sub_missing"],
    ["acct", "acct_not_member"],
    ["idp", "idp_mismatch"],
    ["upn", "username_ext"],
    ["domain", "domain_not_allowed"],
    ["roles", "roles_missing"],
  ];
  const claims = { ...everythingWrong, preferred_username: "x#EXT#@evil.com" };
  const fixes = {
    iss: { iss: `https://login.microsoftonline.com/${TENANT_ID}/v2.0` },
    tid: { tid: TENANT_ID },
    aud: { aud: CLIENT_ID },
    ver: { ver: "2.0" },
    exp: { exp: seconds + 3600 },
    nbf: { nbf: seconds },
    iat: { iat: seconds },
    nonce: { nonce: NONCE },
    oid: { oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" },
    sub: { sub: "sub-1" },
    acct: { acct: 0 },
    idp: { idp: `https://login.microsoftonline.com/${TENANT_ID}/v2.0` },
    upn: { preferred_username: "alice@evil.com" },
    domain: { preferred_username: "alice@s-fx.com" },
  };
  let current = claims;
  for (const [step, reason] of order) {
    const error = await denial(validate(h, current, { nonce: undefined }));
    assert.equal(
      error.reason,
      reason,
      `expected ${reason} to be reported first`,
    );
    if (step in fixes) {
      current = { ...current, ...fixes[step] };
    }
  }
});

test("the signature is judged before any claim, so a forgery learns nothing about the rules", async () => {
  const h = await createAuthHarness();
  const token = await h.mock.mintIdToken(
    {
      tid: OTHER_TENANT_ID,
      aud: wrong,
      acct: 1,
      preferred_username: "x#EXT#@evil.com",
    },
    { signWith: "foreign", nonce: NONCE },
  );
  const error = await denial(
    validateIdToken(token, {
      config: h.config,
      jwks: h.jwks,
      nonce: NONCE,
      now: h.clock.now(),
    }),
  );
  assert.deepEqual(
    [error.code, error.reason],
    ["token_invalid", "signature_invalid"],
  );
});

test("a valid token under the wrong configuration is refused (misconfiguration is not trusted)", async () => {
  const h = await createAuthHarness();
  const other = parseAuthConfig(authEnv({ ENTRA_CLIENT_ID: wrong }));
  const token = await h.mock.mintIdToken({}, { nonce: NONCE });
  const error = await denial(
    validateIdToken(token, {
      config: other,
      jwks: h.jwks,
      nonce: NONCE,
      now: h.clock.now(),
    }),
  );
  assert.equal(error.reason, "aud_mismatch");
});

test("denials never contain claim values, tokens or secrets", async () => {
  const h = await createAuthHarness();
  const token = await h.mock.mintIdToken(
    { acct: 1, preferred_username: "alice@s-fx.com", name: "Alice Example" },
    { nonce: NONCE },
  );
  const error = await denial(
    validateIdToken(token, {
      config: h.config,
      jwks: h.jwks,
      nonce: NONCE,
      now: h.clock.now(),
    }),
  );
  const surfaces = [
    error.message,
    error.stack,
    JSON.stringify(error),
    inspect(error, { depth: 8, showHidden: true }),
  ];
  for (const text of surfaces) {
    for (const value of [
      token,
      token.split(".")[2],
      NONCE,
      "alice@s-fx.com",
      "Alice Example",
      "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      CLIENT_SECRET,
    ]) {
      assert.ok(!text.includes(value), "a value leaked into a denial");
    }
  }
});
