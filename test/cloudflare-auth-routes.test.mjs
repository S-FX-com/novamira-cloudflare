// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { SECURITY_HEADERS } from "../dist/cloudflare/http/guards.js";
import {
  CLIENT_SECRET,
  ERROR_DESCRIPTION_SENTINEL,
  OTHER_TENANT_ID,
  PUBLIC_ORIGIN,
  TENANT_ID,
  cookieJarAfter,
  cookieString,
  createAuthHarness,
  setCookies,
} from "./helpers/mock-entra.mjs";

const LOGIN = "__Host-hq_login";
const SESSION = "__Host-hq_session";
const CLEARED =
  "Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT";
const ALICE_OID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const flip = (text, index) =>
  `${text.slice(0, index)}${text[index] === "A" ? "B" : "A"}${text.slice(index + 1)}`;

function assertClears(response, name) {
  const cookie = setCookies(response).get(name);
  assert.ok(cookie, `${name} must be cleared on this response`);
  assert.equal(cookie.raw, `${name}=; ${CLEARED}`);
}

/** Every page and redirect the handlers produce carries the repo's strict headers. */
function assertSecurityHeaders(response) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(response.headers.get(name), value, name);
  }
  assert.equal(response.headers.get("cache-control"), "no-store");
}

async function assertSafePage(response, h) {
  assertSecurityHeaders(response);
  assert.match(
    response.headers.get("content-type"),
    /^text\/html; charset=utf-8$/u,
  );
  const body = await response.text();
  assert.match(body, /^<!doctype html>/iu);
  assert.ok(!/<script/iu.test(body), "no script element at all");
  assert.ok(!/\sstyle\s*=/iu.test(body), "no inline style attribute");
  assert.ok(!/<style/iu.test(body), "no style element");
  assert.ok(!/\son[a-z]+\s*=/iu.test(body), "no inline event handler");
  assert.ok(!/javascript:/iu.test(body));
  for (const leaked of [
    CLIENT_SECRET,
    ERROR_DESCRIPTION_SENTINEL,
    "alice@s-fx.com",
    "Alice",
    ALICE_OID,
    "mock-code-",
    "mock-refresh",
    "eyJ",
    ...(h ? [h.env.SESSION_SIGNING_KEY] : []),
  ]) {
    assert.ok(!body.includes(leaked), `${leaked} must never be rendered`);
  }
  return body;
}

async function begin(h, path = "/auth/login", cookies = new Map()) {
  const headers = cookies.size > 0 ? { cookie: cookieString(cookies) } : {};
  const response = await h.auth.beginLogin(
    h.request(path, { headers }),
    h.deps,
  );
  return {
    response,
    jar: cookieJarAfter(response, cookies),
    location: new URL(response.headers.get("location")),
  };
}

const callbackRequest = (h, url, jar) =>
  new Request(url, {
    headers: jar.size > 0 ? { cookie: cookieString(jar) } : {},
  });

/* -------------------------------------------------------------------------- */
/* GET /auth/login                                                             */
/* -------------------------------------------------------------------------- */

test("beginLogin redirects to the tenant authorize endpoint with a sealed login cookie", async () => {
  const h = await createAuthHarness();
  const { response, location } = await begin(
    h,
    "/auth/login?returnTo=%2Fsites%3Ftab%3D1",
  );
  assert.equal(response.status, 302);
  assertSecurityHeaders(response);
  assert.equal(
    location.origin + location.pathname,
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize`,
  );
  assert.equal(
    location.searchParams.get("redirect_uri"),
    `${PUBLIC_ORIGIN}/auth/callback`,
  );
  assert.equal(location.searchParams.get("scope"), "openid profile");
  assert.equal(location.searchParams.get("prompt"), null);

  const cookie = setCookies(response).get(LOGIN);
  assert.equal(cookie.maxAge, 600);
  assert.match(
    cookie.raw,
    /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/u,
  );
  assert.ok(!/Domain/iu.test(cookie.raw));
  // The PKCE verifier, state and nonce live only in the sealed cookie; the verifier never leaves it.
  for (const secret of [
    location.searchParams.get("state"),
    location.searchParams.get("nonce"),
  ]) {
    assert.ok(!cookie.value.includes(secret));
  }
  assert.deepEqual(h.events, [{ type: "login_started", silent: false }]);
});

test("each login gets fresh state, nonce, PKCE challenge and cookie", async () => {
  const h = await createAuthHarness();
  const a = await begin(h);
  const b = await begin(h);
  for (const name of ["state", "nonce", "code_challenge"]) {
    assert.notEqual(
      a.location.searchParams.get(name),
      b.location.searchParams.get(name),
      name,
    );
  }
  assert.notEqual(a.jar.get(LOGIN), b.jar.get(LOGIN));
});

test("beginLogin ignores a hostile Host: the redirect URI comes from configuration", async () => {
  const h = await createAuthHarness();
  const response = await h.auth.beginLogin(
    new Request("https://evil.example/auth/login"),
    h.deps,
  );
  assert.equal(
    new URL(response.headers.get("location")).searchParams.get("redirect_uri"),
    `${PUBLIC_ORIGIN}/auth/callback`,
  );
});

test("beginLogin validates returnTo and login_hint; silent adds prompt=none", async () => {
  const h = await createAuthHarness();
  // The decisive check: whatever was asked for, a hostile returnTo lands on "/".
  for (const bad of [
    "//evil.com",
    "https://evil.com",
    "/auth/login",
    "/a\r\nSet-Cookie:x=y",
    "/\\evil.com",
    "/_dashboard/x",
  ]) {
    const { callback } = await h.signIn({
      path: `/auth/login?returnTo=${encodeURIComponent(bad)}`,
    });
    assert.equal(callback.headers.get("location"), `${PUBLIC_ORIGIN}/`, bad);
  }
  const { callback } = await h.signIn({
    path: "/auth/login?returnTo=%2Fpush%3Fx%3D1",
  });
  assert.equal(callback.headers.get("location"), `${PUBLIC_ORIGIN}/push?x=1`);

  const silent = await begin(
    h,
    "/auth/login?silent=1&login_hint=abc123&returnTo=%2Fsites",
  );
  assert.equal(silent.location.searchParams.get("prompt"), "none");
  assert.equal(silent.location.searchParams.get("login_hint"), "abc123");
  const badHint = await begin(
    h,
    `/auth/login?silent=1&login_hint=${encodeURIComponent("has space")}`,
  );
  assert.equal(badHint.location.searchParams.get("login_hint"), null);
  const notSilent = await begin(h, "/auth/login?silent=yes");
  assert.equal(notSilent.location.searchParams.get("prompt"), null);
});

test("the sign-in routes are GET-only (POST is a 405 with Allow)", async () => {
  const h = await createAuthHarness();
  const begun = await h.auth.beginLogin(
    h.request("/auth/login", { method: "POST" }),
    h.deps,
  );
  assert.equal(begun.status, 405);
  assert.equal(begun.headers.get("allow"), "GET");
  const completed = await h.auth.completeLogin(
    h.request("/auth/callback", { method: "POST" }),
    h.deps,
  );
  assert.equal(completed.status, 405);
  assert.equal(completed.headers.get("allow"), "GET");
  assert.equal(h.mock.state.stats.tokenCalls, 0);
});

/* -------------------------------------------------------------------------- */
/* GET /auth/callback: the happy path                                          */
/* -------------------------------------------------------------------------- */

test("the full flow signs the member in, sets the session cookie and clears the login cookie", async () => {
  const h = await createAuthHarness();
  const { callback, begin: first } = await h.signIn({
    path: "/auth/login?returnTo=%2Fsites",
  });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("location"), `${PUBLIC_ORIGIN}/sites`);
  assertSecurityHeaders(callback);

  const cookies = setCookies(callback);
  assertClears(callback, LOGIN);
  const session = cookies.get(SESSION);
  assert.match(
    session.raw,
    /^__Host-hq_session=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=36000$/u,
  );

  // The cookie verifies statelessly and names the session the store created.
  const [createdSid] = [...h.sessions.keys()];
  assert.equal(
    await h.auth.sessionIdFromCookieHeader(
      `${SESSION}=${session.value}`,
      h.config.sessionKey,
    ),
    createdSid,
  );
  assert.equal(h.calls.createSession.length, 1);
  const { principal, context } = h.calls.createSession[0];
  assert.equal(principal.key, `${TENANT_ID}:${ALICE_OID}`);
  assert.deepEqual(context, { silent: false, previousSid: null });
  assert.equal(h.sessions.size, 1);
  assert.deepEqual(
    h.events.map((event) => event.type),
    ["login_started", "login_succeeded"],
  );
  assert.deepEqual(h.events[1], {
    type: "login_succeeded",
    principalKey: principal.key,
    silent: false,
  });
  assert.equal(first.status, 302);

  // Exactly one back-channel call, with the right shape.
  const tokenCalls = h.mock.callsTo("/oauth2/v2.0/token");
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].headers.origin, undefined);
  // The principal handed to the store carries identity and display data, never a token.
  assert.ok(!JSON.stringify(principal).includes("eyJ"));
});

test("a successful callback never reflects the code, state or tokens in the response", async () => {
  const h = await createAuthHarness();
  const { callback, callbackUrl } = await h.signIn();
  const url = new URL(callbackUrl);
  const everything = `${[...callback.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${await callback.text()}`;
  assert.ok(!everything.includes(url.searchParams.get("code")));
  assert.ok(!everything.includes(url.searchParams.get("state")));
  assert.ok(!everything.includes("eyJ"));
});

/* -------------------------------------------------------------------------- */
/* GET /auth/callback: state, cookie, replay                                   */
/* -------------------------------------------------------------------------- */

test("a replayed callback fails: the code is single-use at Entra and the cookie is cleared", async () => {
  const h = await createAuthHarness();
  const { begin: started, callbackUrl, cookies: afterFirst } = await h.signIn();
  void afterFirst;
  // The attacker kept the callback URL and the original login cookie.
  const stolen = cookieJarAfter(started, new Map());
  const replay = await h.auth.completeLogin(
    callbackRequest(h, callbackUrl, stolen),
    h.deps,
  );
  assert.equal(replay.status, 400);
  assertClears(replay, LOGIN);
  assert.equal(h.calls.createSession.length, 1, "no second session");
  await assertSafePage(replay, h);
});

test("after success the browser no longer has the login cookie, so a second visit is login_expired", async () => {
  const h = await createAuthHarness();
  const { callbackUrl, cookies } = await h.signIn();
  assert.equal(cookies.has(LOGIN), false);
  const again = await h.auth.completeLogin(
    callbackRequest(h, callbackUrl, cookies),
    h.deps,
  );
  assert.equal(again.status, 400);
  assert.ok(
    h.events.some(
      (event) =>
        event.type === "login_denied" &&
        event.reason === "login_cookie_missing",
    ),
  );
  assert.equal(h.mock.state.stats.tokenCalls, 1, "no further token call");
});

test("state problems are refused before any token call, and still clear the cookie", async () => {
  const h = await createAuthHarness();
  const scenarios = [];

  const a = await begin(h);
  const urlA = new URL(h.mock.authorize(a.location.toString()));
  const mutate = (fn) => {
    const copy = new URL(urlA);
    fn(copy.searchParams);
    return copy.toString();
  };
  scenarios.push([
    "tampered state",
    mutate((q) => q.set("state", flip(q.get("state"), 4))),
    a.jar,
    "state_mismatch",
  ]);
  scenarios.push([
    "missing state",
    mutate((q) => q.delete("state")),
    a.jar,
    "state_missing",
  ]);
  scenarios.push([
    "empty state",
    mutate((q) => q.set("state", "")),
    a.jar,
    "state_mismatch",
  ]);
  scenarios.push([
    "duplicated state",
    `${urlA.toString()}&state=${urlA.searchParams.get("state")}`,
    a.jar,
    "state_missing",
  ]);
  scenarios.push([
    "missing code",
    mutate((q) => q.delete("code")),
    a.jar,
    "code_missing",
  ]);
  scenarios.push([
    "duplicated code",
    `${urlA.toString()}&code=other`,
    a.jar,
    "code_missing",
  ]);

  // A callback from another browser's transaction (state/cookie mismatch).
  const b = await begin(h);
  const urlB = h.mock.authorize(b.location.toString());
  scenarios.push([
    "cookie of another transaction",
    urlB,
    a.jar,
    "state_mismatch",
  ]);

  for (const [label, url, jar, reason] of scenarios) {
    const before = h.mock.state.stats.tokenCalls;
    const response = await h.auth.completeLogin(
      callbackRequest(h, url, jar),
      h.deps,
    );
    assert.equal(response.status, 400, label);
    assertClears(response, LOGIN);
    assert.equal(
      h.mock.state.stats.tokenCalls,
      before,
      `${label}: no token call`,
    );
    assert.ok(
      h.events.some(
        (event) => event.type === "login_denied" && event.reason === reason,
      ),
      `${label}: ${reason}`,
    );
    await assertSafePage(response, h);
  }
  assert.equal(h.calls.createSession.length, 0);
});

test("the login cookie: missing, tampered, expired, duplicated and foreign are all refused", async () => {
  const h = await createAuthHarness();
  const started = await begin(h);
  const url = h.mock.authorize(started.location.toString());
  const sealed = started.jar.get(LOGIN);
  const cases = [
    ["no cookie", new Map(), "login_cookie_missing", 400],
    [
      "tampered ciphertext",
      new Map([[LOGIN, flip(sealed, sealed.length - 3)]]),
      "login_cookie_invalid",
      400,
    ],
    [
      "tampered iv",
      new Map([[LOGIN, flip(sealed, 5)]]),
      "login_cookie_invalid",
      400,
    ],
    [
      "truncated",
      new Map([[LOGIN, sealed.slice(0, 40)]]),
      "login_cookie_invalid",
      400,
    ],
    ["garbage", new Map([[LOGIN, "garbage"]]), "login_cookie_invalid", 400],
  ];
  for (const [label, jar, reason, status] of cases) {
    const response = await h.auth.completeLogin(
      callbackRequest(h, url, jar),
      h.deps,
    );
    assert.equal(response.status, status, label);
    assertClears(response, LOGIN);
    assert.ok(
      h.events.some((event) => event.reason === reason),
      `${label}: ${reason}`,
    );
  }
  // Two cookies of the name: ambiguous, refused.
  const duplicated = await h.auth.completeLogin(
    new Request(url, {
      headers: { cookie: `${LOGIN}=${sealed}; ${LOGIN}=${sealed}` },
    }),
    h.deps,
  );
  assert.equal(duplicated.status, 400);

  // A sealed cookie minted under another key (another deployment) is refused.
  const other = await createAuthHarness({
    env: {
      SESSION_SIGNING_KEY: Buffer.alloc(32, 9)
        .map((_, i) => i * 5 + 3)
        .toString("base64"),
    },
  });
  const foreign = await begin(other);
  const foreignResponse = await h.auth.completeLogin(
    callbackRequest(h, url, foreign.jar),
    h.deps,
  );
  assert.equal(foreignResponse.status, 400);

  // Expired: the transaction lives ten minutes.
  h.clock.advance(10 * 60_000);
  const expired = await h.auth.completeLogin(
    callbackRequest(h, url, started.jar),
    h.deps,
  );
  assert.equal(expired.status, 400);
  assertClears(expired, LOGIN);
  assert.ok(h.events.some((event) => event.reason === "login_expired"));
  assert.equal(h.mock.state.stats.tokenCalls, 0, "none of this reached Entra");

  // One millisecond inside the window it still works. (Entra's own code lives
  // 60 s, so the user is sent back with a code minted late in the window.)
  const fresh = await begin(h);
  h.clock.advance(10 * 60_000 - 1);
  const lateUrl = h.mock.authorize(fresh.location.toString());
  const ok = await h.auth.completeLogin(
    callbackRequest(h, lateUrl, fresh.jar),
    h.deps,
  );
  assert.equal(ok.status, 303);
});

/* -------------------------------------------------------------------------- */
/* GET /auth/callback: errors reported by Entra                                */
/* -------------------------------------------------------------------------- */

test("an Entra error is a specific page that never echoes error_description", async () => {
  const h = await createAuthHarness();
  const table = [
    ["access_denied", 400],
    ["invalid_request", 400],
    ["unauthorized_client", 400],
    ["login_required", 400], // not a silent flow: nothing to end
    ["temporarily_unavailable", 503],
    ["server_error", 503],
  ];
  for (const [error, status] of table) {
    const started = await begin(h);
    const url = h.mock.authorize(started.location.toString(), { error });
    const response = await h.auth.completeLogin(
      callbackRequest(h, url, started.jar),
      h.deps,
    );
    assert.equal(response.status, status, error);
    assertClears(response, LOGIN);
    const body = await assertSafePage(response, h);
    assert.ok(
      !body.includes(error),
      "the OAuth error literal is not rendered either",
    );
  }
  assert.equal(h.mock.state.stats.tokenCalls, 0);
  const denied = h.events.filter((event) => event.type === "login_denied");
  assert.deepEqual(
    denied.map((event) => event.diagnostics.oauthError),
    table.map(([error]) => error),
  );
  assert.ok(!JSON.stringify(h.events).includes(ERROR_DESCRIPTION_SENTINEL));

  // A forged error parameter without a valid transaction is a state error, not a free page.
  const response = await h.auth.completeLogin(
    new Request(
      `${PUBLIC_ORIGIN}/auth/callback?error=access_denied&state=x&error_description=%3Cscript%3E`,
    ),
    h.deps,
  );
  assert.equal(response.status, 400);
  assert.ok(h.events.at(-1).reason === "login_cookie_missing");
});

test("a malformed error parameter is neutral, and several of them are not trusted", async () => {
  const h = await createAuthHarness();
  const started = await begin(h);
  const base = new URL(
    h.mock.authorize(started.location.toString(), { error: "access_denied" }),
  );
  base.searchParams.set("error", "<script>alert(1)</script>");
  const response = await h.auth.completeLogin(
    callbackRequest(h, base.toString(), started.jar),
    h.deps,
  );
  assert.equal(response.status, 400);
  const body = await assertSafePage(response, h);
  assert.ok(!body.includes("alert"));
  const last = h.events.at(-1);
  assert.equal(
    last.diagnostics.oauthError,
    undefined,
    "a non-literal error is not recorded",
  );
});

/* -------------------------------------------------------------------------- */
/* GET /auth/callback: token endpoint failures                                 */
/* -------------------------------------------------------------------------- */

test("token-endpoint failures map to specific pages", async () => {
  const h = await createAuthHarness();
  const run = async (mode) => {
    const started = await begin(h);
    const url = h.mock.authorize(started.location.toString());
    h.mock.state.tokenMode = mode;
    const response = await h.auth.completeLogin(
      callbackRequest(h, url, started.jar),
      h.deps,
    );
    h.mock.state.tokenMode = "ok";
    assertClears(response, LOGIN);
    return { response, body: await assertSafePage(response.clone(), h) };
  };
  const rejected = await run("invalid_client");
  assert.equal(rejected.response.status, 500);
  assert.match(rejected.body, /client secret/u);
  assert.match(rejected.body, /ENTRA_CLIENT_SECRET/u);
  assert.ok(!rejected.body.includes(CLIENT_SECRET));

  assert.equal((await run("unavailable")).response.status, 503);
  assert.equal((await run("network")).response.status, 503);
  assert.equal((await run("html")).response.status, 503);
  assert.equal((await run("no_id_token")).response.status, 400);
  assert.equal(h.calls.createSession.length, 0);
});

/* -------------------------------------------------------------------------- */
/* GET /auth/callback: id_token denials                                        */
/* -------------------------------------------------------------------------- */

test("every id_token denial is a specific, status-correct, non-leaking page", async () => {
  const seconds = (h) => Math.floor(h.clock.now() / 1000);
  const table = [
    [
      "acct absent",
      {},
      { acct: undefined },
      500,
      [/acct/u, /optional claim/u, /ENTRA_REQUIRE_ACCT/u],
    ],
    ["guest acct", {}, { acct: 1 }, 403, [/member accounts/u]],
    [
      "#EXT# guest",
      {},
      { preferred_username: "bob_contoso.com#EXT#@s-fx.onmicrosoft.com" },
      403,
      [/member accounts/u],
    ],
    [
      "wrong domain",
      {},
      { preferred_username: "mallory@evil.com" },
      403,
      [/domain/u],
    ],
    ["wrong tid", {}, { tid: OTHER_TENANT_ID }, 403, [/tenant/u]],
    [
      "wrong issuer",
      {},
      { iss: `https://login.microsoftonline.com/${OTHER_TENANT_ID}/v2.0` },
      403,
      [/tenant/u],
    ],
    [
      "wrong audience",
      {},
      { aud: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
      400,
      [/could not be verified/u],
    ],
    [
      "expired",
      {},
      (h) => ({
        exp: seconds(h) - 7200,
        iat: seconds(h) - 10800,
        nbf: seconds(h) - 10800,
      }),
      400,
      [/could not be verified/u],
    ],
    [
      "idp differs",
      {},
      { idp: "https://sts.windows.net/x/" },
      403,
      [/member accounts/u],
    ],
    ["role missing", { ENTRA_REQUIRED_ROLES: "HQ.Member" }, {}, 403, [/role/u]],
  ];
  for (const [label, env, claims, status, patterns] of table) {
    const h = await createAuthHarness({ env });
    h.mock.state.extraClaims =
      typeof claims === "function" ? claims(h) : claims;
    const { callback } = await h.signIn();
    assert.equal(callback.status, status, label);
    assertClears(callback, LOGIN);
    assert.equal(
      setCookies(callback).has(SESSION),
      false,
      `${label}: no session cookie`,
    );
    const body = await assertSafePage(callback, h);
    for (const pattern of patterns) {
      assert.match(body, pattern, label);
    }
    assert.equal(
      h.calls.createSession.length,
      0,
      `${label}: no session created`,
    );
  }
});

test("a nonce the token does not echo is refused (never silently skipped)", async () => {
  const h = await createAuthHarness();
  h.mock.state.omitNonce = true;
  const { callback } = await h.signIn();
  assert.equal(callback.status, 400);
  assert.ok(h.events.some((event) => event.reason === "nonce_missing"));
  assert.equal(h.calls.createSession.length, 0);
});

test("the acct page tells the operator exactly what to enable, and only that page does", async () => {
  const h = await createAuthHarness();
  h.mock.state.extraClaims = { acct: undefined };
  const { callback } = await h.signIn();
  const body = await callback.text();
  assert.match(body, /optional claim &quot;acct&quot;/u);
  assert.match(body, /Token configuration/u);
  const other = await createAuthHarness();
  other.mock.state.extraClaims = { acct: 1 };
  assert.ok(!(await (await other.signIn()).callback.text()).includes("acct"));
});

/* -------------------------------------------------------------------------- */
/* GET /auth/callback: session store failures                                  */
/* -------------------------------------------------------------------------- */

test("a failing or lying session store yields a generic page and leaks nothing", async () => {
  const sentinel = "db-password-hunter2-SENTINEL";
  const throwing = await createAuthHarness({
    createSession: () => {
      throw new Error(`connection refused ${sentinel}`);
    },
  });
  const failed = (await throwing.signIn()).callback;
  assert.equal(failed.status, 500);
  assertClears(failed, LOGIN);
  assert.equal(setCookies(failed).has(SESSION), false);
  const body = await failed.text();
  assert.ok(!body.includes(sentinel));
  assert.ok(!JSON.stringify(throwing.events).includes(sentinel));
  assert.deepEqual(throwing.events.at(-1), {
    type: "login_denied",
    code: "internal_error",
    reason: "internal",
    diagnostics: {},
    errorName: "Error",
  });

  for (const bad of [
    { sid: "not-a-session-id", expiresAt: Date.now() + 1e9 },
    { sid: "A".repeat(43), expiresAt: 1 },
  ]) {
    const lying = await createAuthHarness({ createSession: () => bad });
    const response = (await lying.signIn()).callback;
    assert.equal(response.status, 500);
    assert.equal(
      setCookies(response).has(SESSION),
      false,
      "no cookie for a session the store did not really create",
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Silent re-validation                                                        */
/* -------------------------------------------------------------------------- */

test("silent re-validation tells the store which session it is extending", async () => {
  const h = await createAuthHarness();
  const first = await h.signIn({ path: "/auth/login?returnTo=%2Fsites" });
  const previousSid = [...h.sessions.keys()][0];

  const silent = await h.signIn({
    path: "/auth/login?silent=1&login_hint=mock-login-hint-alice&returnTo=%2Fsites",
    cookies: first.cookies,
  });
  assert.equal(
    silent.begin.headers.get("location").includes("prompt=none"),
    true,
  );
  assert.equal(silent.callback.status, 303);
  assert.equal(
    silent.callback.headers.get("location"),
    `${PUBLIC_ORIGIN}/sites`,
  );
  assert.deepEqual(h.calls.createSession[1].context, {
    silent: true,
    previousSid,
  });
  assert.equal(
    h.calls.createSession[1].principal.key,
    `${TENANT_ID}:${ALICE_OID}`,
  );
});

test("a silent failure ends the session and falls back to an interactive sign-in", async () => {
  const h = await createAuthHarness();
  const first = await h.signIn();
  const previousSid = [...h.sessions.keys()][0];

  for (const error of [
    "login_required",
    "interaction_required",
    "consent_required",
  ]) {
    const started = await begin(
      h,
      "/auth/login?silent=1&returnTo=%2Fpush",
      first.cookies,
    );
    const url = h.mock.authorize(started.location.toString(), { error });
    const response = await h.auth.completeLogin(
      callbackRequest(h, url, started.jar),
      h.deps,
    );
    assert.equal(response.status, 303, error);
    assert.equal(
      response.headers.get("location"),
      `${PUBLIC_ORIGIN}/auth/login?returnTo=%2Fpush`,
    );
    assertClears(response, SESSION);
    assertClears(response, LOGIN);
    assertSecurityHeaders(response);
  }
  assert.equal(
    h.calls.destroySession.filter((sid) => sid === previousSid).length,
    3,
  );
  assert.equal(
    h.events.filter((event) => event.type === "silent_reauth_ended").length,
    3,
  );
  assert.equal(
    h.mock.state.stats.tokenCalls,
    1,
    "no token call for a failed silent attempt",
  );
});

test("a silent re-validation whose token is denied ends the session it was extending", async () => {
  // Positive evidence the account no longer qualifies: the session ends now.
  const denials = [
    ["role removed", { ENTRA_REQUIRED_ROLES: "HQ.Member" }, { roles: [] }, 403],
    ["turned into a guest", {}, { acct: 1 }, 403],
    ["guest UPN", {}, { preferred_username: "bob#EXT#@s-fx.com" }, 403],
    ["domain changed", {}, { preferred_username: "alice@evil.com" }, 403],
    ["another tenant", {}, { tid: OTHER_TENANT_ID }, 403],
  ];
  for (const [label, env, claims, status] of denials) {
    const h = await createAuthHarness({ env });
    h.mock.state.extraClaims = { roles: ["HQ.Member"] };
    const first = await h.signIn();
    assert.equal(first.callback.status, 303, `${label}: initial sign-in`);
    const sid = [...h.sessions.keys()][0];

    h.mock.state.extraClaims = claims;
    const { callback } = await h.signIn({
      path: "/auth/login?silent=1&returnTo=%2Fsites",
      cookies: first.cookies,
    });
    assert.equal(callback.status, status, label);
    assertClears(callback, SESSION);
    assertClears(callback, LOGIN);
    assert.deepEqual(
      h.calls.destroySession,
      [sid],
      `${label}: the session is destroyed`,
    );
    assert.equal(h.sessions.size, 0, label);
    assert.equal(h.calls.createSession.length, 1, `${label}: no new session`);
    assert.ok(
      h.events.some(
        (event) =>
          event.type === "silent_reauth_ended" &&
          event.cause ===
            h.events.findLast((e) => e.type === "login_denied").code,
      ),
      label,
    );
    await assertSafePage(callback, h);
  }
});

test("only positive evidence ends a session: outages, unverifiable tokens and interactive denials do not", async () => {
  const survives = [
    ["Entra outage", { tokenMode: "unavailable" }, {}, 503],
    ["network failure", { tokenMode: "network" }, {}, 503],
    [
      "unverifiable token (wrong audience)",
      {},
      { aud: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
      400,
    ],
    ["expired token", {}, { exp: 1, iat: 0, nbf: 0 }, 400],
    ["misconfigured acct claim", {}, { acct: undefined }, 500],
  ];
  for (const [label, mode, claims, status] of survives) {
    const h = await createAuthHarness();
    const first = await h.signIn();
    h.mock.state.extraClaims = claims;
    Object.assign(h.mock.state, mode);
    const { callback } = await h.signIn({
      path: "/auth/login?silent=1",
      cookies: first.cookies,
    });
    assert.equal(callback.status, status, label);
    assert.equal(
      h.calls.destroySession.length,
      0,
      `${label}: the session is kept`,
    );
    assert.equal(h.sessions.size, 1, label);
    assert.equal(
      setCookies(callback).has(SESSION),
      false,
      `${label}: the session cookie is untouched`,
    );
    assertClears(callback, LOGIN);
  }

  // An *interactive* sign-in that is denied (someone tries another account) does not touch an open session.
  const h = await createAuthHarness();
  const first = await h.signIn();
  h.mock.state.extraClaims = { acct: 1 };
  const { callback } = await h.signIn({
    path: "/auth/login",
    cookies: first.cookies,
  });
  assert.equal(callback.status, 403);
  assert.equal(h.calls.destroySession.length, 0);
  assert.equal(setCookies(callback).has(SESSION), false);
});

test("silent failure with no session cookie just redirects to interactive sign-in", async () => {
  const h = await createAuthHarness();
  h.mock.state.browserSession = null; // Entra has no SSO session: prompt=none cannot succeed
  const { callback } = await h.signIn({
    path: "/auth/login?silent=1&returnTo=%2Fsites",
  });
  assert.equal(callback.status, 303);
  assert.equal(
    callback.headers.get("location"),
    `${PUBLIC_ORIGIN}/auth/login?returnTo=%2Fsites`,
  );
  assert.equal(h.calls.destroySession.length, 0);
  assert.equal(h.calls.createSession.length, 0);
});

test("a store that cannot destroy the session does not block the fallback", async () => {
  const h = await createAuthHarness({
    destroySession: () => {
      throw new Error("store down");
    },
  });
  const first = await h.signIn();
  const started = await begin(h, "/auth/login?silent=1", first.cookies);
  const url = h.mock.authorize(started.location.toString(), {
    error: "login_required",
  });
  const response = await h.auth.completeLogin(
    callbackRequest(h, url, started.jar),
    h.deps,
  );
  assert.equal(response.status, 303);
  assert.ok(
    h.events.some(
      (event) =>
        event.type === "session_destroy_failed" && event.errorName === "Error",
    ),
  );
});

/* -------------------------------------------------------------------------- */
/* POST /auth/logout                                                           */
/* -------------------------------------------------------------------------- */

async function signedIn(options) {
  const h = await createAuthHarness(options);
  const first = await h.signIn();
  const cookies = first.cookies;
  const sid = cookies.get(SESSION).split(".")[0];
  const csrf = await h.auth.csrfTokenFor(sid, h.config.sessionKey);
  const post = (init = {}) =>
    h.auth.logout(
      h.request("/auth/logout", {
        method: "POST",
        ...init,
        headers: { cookie: cookieString(cookies), ...(init.headers ?? {}) },
      }),
      h.deps,
    );
  return { h, cookies, sid, csrf, post };
}

test("logout destroys the session and redirects to the Entra end-session endpoint", async () => {
  const { h, sid, csrf, post } = await signedIn();
  const response = await post({
    headers: { "X-Novamira-Dashboard-Token": csrf },
  });
  assert.equal(response.status, 303);
  assertSecurityHeaders(response);
  const location = new URL(response.headers.get("location"));
  assert.equal(
    location.origin + location.pathname,
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/logout`,
  );
  assert.equal(
    location.searchParams.get("post_logout_redirect_uri"),
    `${PUBLIC_ORIGIN}/auth/signed-out`,
  );
  assert.equal(
    location.searchParams.get("logout_hint"),
    "mock-login-hint-alice",
  );
  assertClears(response, SESSION);
  assert.deepEqual(h.calls.destroySession, [sid]);
  assert.equal(h.sessions.size, 0);
  assert.deepEqual(h.events.at(-1), { type: "logout", hadSession: true });
});

test("logout accepts the CSRF token from a form field too, but only a small one", async () => {
  const form = await signedIn();
  const ok = await form.post({
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: form.csrf }).toString(),
  });
  assert.equal(ok.status, 303);
  assert.equal(form.h.sessions.size, 0);

  const big = await signedIn();
  const huge = await big.post({
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `pad=${"x".repeat(8192)}&csrf=${big.csrf}`,
  });
  assert.equal(huge.status, 403, "an oversized form body is not read");
  assert.equal(big.h.sessions.size, 1);
});

test("logout without a valid CSRF token is refused and leaves the session alone", async () => {
  const { h, csrf, post } = await signedIn();
  const wrong = [
    {},
    { headers: { "X-Novamira-Dashboard-Token": "" } },
    { headers: { "X-Novamira-Dashboard-Token": flip(csrf, 0) } },
    { headers: { "X-Novamira-Dashboard-Token": csrf.toUpperCase() } },
    { headers: { "X-Novamira-Dashboard-Token": `${csrf}0` } },
    { headers: { "X-Novamira-Dashboard-Token": "0".repeat(64) } },
    {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "csrf=wrong",
    },
    { headers: { "content-type": "text/plain" }, body: `csrf=${csrf}` },
  ];
  for (const init of wrong) {
    const response = await post(init);
    assert.equal(response.status, 403, JSON.stringify(init).slice(0, 50));
    assert.equal(
      response.headers.get("set-cookie"),
      null,
      "the cookie is not touched",
    );
    await assertSafePage(response, h);
  }
  assert.equal(h.calls.destroySession.length, 0);
  assert.equal(h.sessions.size, 1);
});

test("a CSRF token from another session does not work", async () => {
  const a = await signedIn();
  const b = await signedIn({ seed: 99 });
  const response = await a.post({
    headers: { "X-Novamira-Dashboard-Token": b.csrf },
  });
  assert.equal(response.status, 403);
  assert.equal(a.h.sessions.size, 1);
});

test("logout with no (or a forged) session cookie never sends the browser to Entra", async () => {
  const h = await createAuthHarness();
  for (const cookie of [
    undefined,
    `${SESSION}=${"A".repeat(43)}.${"A".repeat(43)}`,
    `${SESSION}=garbage`,
  ]) {
    const response = await h.auth.logout(
      h.request("/auth/logout", {
        method: "POST",
        headers: cookie ? { cookie } : {},
      }),
      h.deps,
    );
    assert.equal(response.status, 303);
    assert.equal(
      response.headers.get("location"),
      `${PUBLIC_ORIGIN}/auth/signed-out`,
      "local page only",
    );
    assertClears(response, SESSION);
  }
  assert.equal(h.calls.destroySession.length, 0);
});

test("logout is POST-only", async () => {
  const h = await createAuthHarness();
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await h.auth.logout(
      h.request("/auth/logout", { method }),
      h.deps,
    );
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
  }
});

test("a store that fails to destroy the session is an error page, not a silent success", async () => {
  const { h, csrf, post } = await signedIn({
    destroySession: () => {
      throw new Error("db down SENTINEL-DB");
    },
  });
  const response = await post({
    headers: { "X-Novamira-Dashboard-Token": csrf },
  });
  assert.equal(response.status, 500);
  assertClears(response, SESSION);
  assert.ok(!(await response.text()).includes("SENTINEL-DB"));
  assert.ok(!JSON.stringify(h.events).includes("SENTINEL-DB"));
});

/* -------------------------------------------------------------------------- */
/* Static pages                                                                */
/* -------------------------------------------------------------------------- */

test("the signed-out page is static, strict and offers a way back in", async () => {
  const h = await createAuthHarness();
  const response = h.auth.signedOutPage();
  assert.equal(response.status, 200);
  const body = await assertSafePage(response, h);
  assert.match(body, /signed out/iu);
  assert.match(body, /href="\/auth\/login"/u);
  assert.equal(
    response.headers.get("set-cookie"),
    null,
    "a GET page must have no side effects",
  );
});

test("every error code has a page with the right status and no dynamic content", async () => {
  const h = await createAuthHarness();
  const statuses = {
    auth_misconfigured: 500,
    not_a_member: 403,
    domain_not_allowed: 403,
    tenant_mismatch: 403,
    role_required: 403,
    token_invalid: 400,
    state_invalid: 400,
    login_expired: 400,
    idp_error: 400,
    idp_unavailable: 503,
    csrf_invalid: 403,
    principal_disabled: 403,
    internal_error: 500,
  };
  const bodies = new Set();
  for (const [code, status] of Object.entries(statuses)) {
    const response = h.auth.errorPage(new h.auth.AuthDenied(code, "internal"));
    assert.equal(response.status, status, code);
    bodies.add(await assertSafePage(response, h));
  }
  assert.equal(
    bodies.size,
    Object.keys(statuses).length,
    "every code has its own wording",
  );

  const withCookie = h.auth.errorPage(
    new h.auth.AuthDenied("login_expired", "login_expired"),
    {
      setCookies: ["a=b; Path=/"],
    },
  );
  assert.equal(withCookie.headers.get("set-cookie"), "a=b; Path=/");

  // Diagnostics on the error never reach the page.
  const noisy = new h.auth.AuthDenied("idp_error", "idp_error_reported", {
    oauthError: "access_denied",
    aadstsCodes: [50105],
    correlationId: "00000000-0000-4000-8000-000000000002",
  });
  const body = await h.auth.errorPage(noisy).text();
  assert.ok(
    !body.includes("50105") &&
      !body.includes("access_denied") &&
      !body.includes("00000000-0000"),
  );
});
