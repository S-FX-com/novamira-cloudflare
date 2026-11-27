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
  loadMcp,
  mcpCall,
  refreshToken,
  revokeToken,
  signInAndExchange,
} from "./cloudflare-mcp-support.mjs";

const START = Date.UTC(2026, 10, 27, 12, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const frozen = new WeakSet();

/** Freeze (or re-freeze) Date at START for this test; safe to call repeatedly. */
function freeze(t) {
  if (frozen.has(t)) {
    t.mock.timers.setTime(START);
    return;
  }
  frozen.add(t);
  t.mock.timers.enable({ apis: ["Date"], now: START });
}

async function signedIn(t, options = {}) {
  freeze(t);
  const harness = await createHarness(t, options);
  const result = await signInAndExchange(harness, options.flow ?? {});
  return { harness, ...result };
}

const grantsInLibrary = async (harness) =>
  (await harness.oauthHelpers().listUserGrants(harness.mock.state.account.oid))
    .items;

const indexRows = (harness) =>
  harness.stores.grants.listFor(harness.actorKeyFor());

/* ------------------------------ code exchange --------------------------- */

test("a refused grant registration aborts the exchange and revokes the grant", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const browser = createBrowser(harness);
  const flow = await authorize(harness, browser, {});
  // The principal is disabled between consent and the code exchange.
  harness.stores.principals.disable(harness.actorKeyFor(), "offboarded");
  const token = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(token.status, 400);
  assert.equal(token.json.error, "invalid_grant");
  assert.equal(token.json.access_token, undefined);
  assert.equal(
    (await grantsInLibrary(harness)).length,
    0,
    "the library revoked the grant",
  );
  assert.equal(indexRows(harness).length, 0);
  // The code cannot be tried again.
  const again = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(again.status, 400);
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "grant_registration_refused" &&
        event.reason === "principal_disabled",
    ),
  );
});

test("a grant registration that fails (Durable Object unreachable) is 503 and the same code can be retried", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const flow = await authorize(harness, createBrowser(harness), {});
  harness.workspace.failRegister = true;
  const failed = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(failed.status, 503);
  assert.equal(failed.json.error, "temporarily_unavailable");
  assert.equal(failed.response.headers.get("retry-after"), "30");
  assert.equal(
    (await grantsInLibrary(harness)).length,
    1,
    "the grant was not revoked",
  );
  harness.workspace.failRegister = false;
  const retried = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(retried.status, 200, retried.text);
  assert.equal(indexRows(harness).length, 1);
});

test("a grant is dated from the consent: a principal cut off after consent finds it dead even if re-enabled before the exchange", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const flow = await authorize(harness, createBrowser(harness), {});
  t.mock.timers.tick(1000);
  const key = harness.actorKeyFor();
  await harness.workspace.killPrincipal({ principalKey: key, by: "system" });
  t.mock.timers.tick(1000);
  await harness.workspace.enablePrincipal({ principalKey: key, by: "system" });
  t.mock.timers.tick(1000);
  const token = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(
    token.status,
    200,
    "the principal is enabled, so the exchange itself is accepted",
  );
  const registered = harness.rpcCalls.find(
    (call) => call.method === "registerGrant",
  ).input;
  assert.equal(
    registered.createdAt,
    START,
    "dated from the consent, not from the exchange",
  );
  const call = await mcpCall(harness, token.json.access_token, "tools/list");
  assert.equal(
    call.status,
    401,
    "a grant consented before the cut-off is dead on arrival",
  );
});

test("the per-principal grant cap refuses the exchange", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const identity = {
    tid: harness.authConfig.tenantId,
    oid: harness.mock.state.account.oid,
  };
  for (let index = 0; index < 500; index += 1) {
    const added = harness.stores.grants.add({
      identity,
      grantId: `stale-grant-${String(index)}`,
      clientId: "c",
      scopes: ["hq:read"],
    });
    assert.equal(added.ok, true);
  }
  const flow = await authorize(harness, createBrowser(harness), {});
  const token = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(token.status, 400);
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "grant_registration_refused" &&
        event.reason === "too_many_grants",
    ),
  );
});

test("replaying an authorization code revokes the grant and the index follows", async (t) => {
  const { harness, flow, tokens } = await signedIn(t);
  assert.equal(indexRows(harness).length, 1);
  assert.equal(
    (await mcpCall(harness, tokens.access_token, "tools/list")).status,
    200,
  );
  const replay = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, "invalid_grant");
  assert.equal((await grantsInLibrary(harness)).length, 0);
  assert.equal(
    (await mcpCall(harness, tokens.access_token, "tools/list")).status,
    401,
  );
  assert.equal(
    indexRows(harness).length,
    0,
    "the reconciliation removed the dead grant from the index",
  );
});

test("a code expires after ten minutes; the resource and the scope cannot be retargeted at the token endpoint", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const stale = await authorize(harness, createBrowser(harness), {});
  t.mock.timers.tick(11 * MINUTE);
  const expired = await exchangeCode(harness, {
    code: stale.code,
    verifier: stale.pkce.verifier,
  });
  assert.equal(expired.status, 400);

  const flow = await authorize(harness, createBrowser(harness), {
    scope: "hq:read hq:push",
    tick: ["hq:read", "hq:push"],
  });
  const wrongResource = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
    extra: { resource: "https://evil.example.com/mcp" },
  });
  assert.equal(wrongResource.status, 400);
  assert.equal(wrongResource.json.error, "invalid_target");
  // A wider scope than the grant is refused; a narrower one is honoured.
  const wider = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
    extra: { scope: "hq:restore" },
  });
  assert.equal(wider.status, 400);
  assert.equal(wider.json.error, "invalid_scope");
  const narrower = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
    extra: { scope: "hq:read" },
  });
  assert.equal(narrower.status, 200, narrower.text);
  assert.equal(narrower.json.scope, "hq:read");
  // The narrowed token carries only the narrowed scope into the Durable Object.
  const read = await mcpCall(
    harness,
    narrower.json.access_token,
    "tools/call",
    { name: "hosting_profiles_list", arguments: {} },
  );
  assert.equal(read.status, 200);
  assert.deepEqual(harness.seen.at(-1).actor.scopes, ["hq:read"]);
  const push = await mcpCall(
    harness,
    narrower.json.access_token,
    "tools/call",
    {
      name: "hosting_environment_push_apply",
      arguments: { confirmationId: "x" },
    },
  );
  assert.equal(push.status, 403);
});

/* -------------------------------- refresh ------------------------------- */

test("an access token never carries Entra's refresh token, after the exchange or after a refresh", async (t) => {
  const { harness, tokens } = await signedIn(t);
  const helpers = harness.oauthHelpers();
  const inspect = async (accessToken) => {
    const summary = await helpers.unwrapToken(accessToken);
    assert.ok(summary, "the access token is readable by the library");
    return summary.grant.props;
  };
  const first = await inspect(tokens.access_token);
  assert.deepEqual(Object.keys(first).sort(), [
    "authorizedAt",
    "grantId",
    "name",
    "oid",
    "tid",
    "upn",
    "v",
  ]);
  assert.doesNotMatch(JSON.stringify(first), /refresh|SENTINEL/iu);
  const refreshed = await refreshToken(harness, tokens.refresh_token);
  const second = await inspect(refreshed.json.access_token);
  assert.deepEqual(Object.keys(second).sort(), Object.keys(first).sort());
  assert.equal(second.grantId, first.grantId);
});

test("an Entra invalid_grant on refresh revokes the grant, its tokens and its index row", async (t) => {
  for (const codes of [[50173], [50076], [50057]]) {
    const { harness, tokens } = await signedIn(t);
    harness.mock.state.refreshMode = "invalid_grant";
    harness.mock.state.refreshInvalidGrantCodes = codes;
    const refreshed = await refreshToken(harness, tokens.refresh_token);
    assert.equal(refreshed.status, 400, String(codes));
    assert.equal(refreshed.json.error, "invalid_grant");
    assert.equal((await grantsInLibrary(harness)).length, 0);
    assert.equal(indexRows(harness).length, 0);
    assert.equal(
      (await mcpCall(harness, tokens.access_token, "tools/list")).status,
      401,
    );
    harness.mock.state.refreshMode = "ok";
    assert.equal(
      (await refreshToken(harness, tokens.refresh_token)).status,
      400,
      "the client must authorize again",
    );
    assert.ok(
      harness.events.some(
        (event) =>
          event.type === "grant_revoked" &&
          event.cause === "entra_invalid_grant",
      ),
    );
  }
});

test("an Entra outage never revokes: 503, the grant and the refresh token stay usable", async (t) => {
  for (const mode of [
    "unavailable",
    "throttled",
    "network",
    "html",
    "invalid_client",
  ]) {
    const { harness, tokens } = await signedIn(t);
    harness.mock.state.refreshMode = mode;
    const refreshed = await refreshToken(harness, tokens.refresh_token);
    assert.equal(refreshed.status, 503, mode);
    assert.equal(refreshed.json.error, "temporarily_unavailable", mode);
    assert.equal(refreshed.response.headers.get("retry-after"), "30", mode);
    assert.equal((await grantsInLibrary(harness)).length, 1, mode);
    assert.equal(indexRows(harness).length, 1, mode);
    assert.equal(
      (await mcpCall(harness, tokens.access_token, "tools/list")).status,
      200,
      mode,
    );
    // Recovery: the very same refresh token works once Entra answers again.
    harness.mock.state.refreshMode = "ok";
    const recovered = await refreshToken(harness, tokens.refresh_token);
    assert.equal(recovered.status, 200, `${mode}: ${recovered.text}`);
    assert.ok(
      harness.events.some((event) => event.type === "refresh_unavailable"),
      mode,
    );
  }
});

test("Entra's rotated refresh token is stored: successive refreshes keep working", async (t) => {
  const { harness, tokens } = await signedIn(t);
  let current = tokens.refresh_token;
  for (let round = 0; round < 3; round += 1) {
    t.mock.timers.tick(14 * MINUTE);
    const refreshed = await refreshToken(harness, current);
    assert.equal(
      refreshed.status,
      200,
      `round ${String(round)}: ${refreshed.text}`,
    );
    assert.notEqual(refreshed.json.refresh_token, current);
    current = refreshed.json.refresh_token;
    assert.equal(
      (await mcpCall(harness, refreshed.json.access_token, "tools/list"))
        .status,
      200,
    );
  }
  // The mock invalidates an Entra refresh token once it is redeemed, so three
  // successes prove the rotated token (not the first one) was kept each time.
  const bodies = harness.mock.calls
    .filter((call) => call.body.includes("grant_type=refresh_token"))
    .map((call) => new URLSearchParams(call.body).get("refresh_token"));
  assert.equal(new Set(bodies).size, 3);
});

test("a refresh re-applies the membership rules: a member who became a guest is revoked", async (t) => {
  const cases = [
    ["acct", { acct: 1 }],
    ["domain", { preferred_username: "alice@evil.example.com" }],
    ["tenant", { tid: "99999999-8888-4777-8666-555555555555" }],
    ["external", { preferred_username: "alice_gmail.com#EXT#@s-fx.com" }],
  ];
  for (const [label, claims] of cases) {
    const { harness, tokens } = await signedIn(t);
    harness.mock.state.extraClaims = claims;
    const refreshed = await refreshToken(harness, tokens.refresh_token);
    assert.equal(refreshed.status, 400, label);
    assert.equal(refreshed.json.error, "invalid_grant", label);
    assert.equal((await grantsInLibrary(harness)).length, 0, label);
    assert.equal(indexRows(harness).length, 0, label);
    assert.ok(
      harness.events.some(
        (event) =>
          event.type === "grant_revoked" &&
          event.cause.startsWith("membership:"),
      ),
      label,
    );
  }
});

test("a required role removed in Entra is revoked on the next refresh", async (t) => {
  freeze(t);
  const harness = await createHarness(t, {
    env: { ENTRA_REQUIRED_ROLES: "HQ.User" },
  });
  harness.mock.state.extraClaims = { roles: ["HQ.User"] };
  const { tokens } = await signInAndExchange(harness, {});
  harness.mock.state.extraClaims = { roles: [] };
  const refreshed = await refreshToken(harness, tokens.refresh_token);
  assert.equal(refreshed.status, 400);
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "grant_revoked" &&
        event.cause === "membership:role_required",
    ),
  );
});

test("a refresh for a different person, or an unverifiable ID token, never refreshes", async (t) => {
  // A different oid: the grant belongs to someone else now.
  {
    const { harness, tokens } = await signedIn(t);
    harness.mock.state.extraClaims = {
      oid: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    };
    const refreshed = await refreshToken(harness, tokens.refresh_token);
    assert.equal(refreshed.status, 400);
    assert.ok(
      harness.events.some(
        (event) =>
          event.type === "grant_revoked" && event.cause === "identity_changed",
      ),
    );
    assert.equal((await grantsInLibrary(harness)).length, 0);
  }
  // No ID token in the answer, a forged signature, a missing acct claim: transient, nothing revoked.
  const unverifiable = [
    [
      "no id_token",
      async (response) => {
        const body = await response.json();
        delete body.id_token;
        return Response.json(body);
      },
    ],
    [
      "bad signature",
      async (response, _request, harness) => {
        const body = await response.json();
        body.id_token = await harness.mock.mintIdToken(
          {},
          { signWith: "foreign" },
        );
        return Response.json(body);
      },
    ],
  ];
  for (const [label, transform] of unverifiable) {
    freeze(t);
    let harnessRef;
    const harness = await createHarness(t, {
      entraTransform: async (response, request) => {
        const body = await request.clone().text();
        return body.includes("grant_type=refresh_token")
          ? transform(response, request, harnessRef)
          : response;
      },
    });
    harnessRef = harness;
    const { tokens } = await signInAndExchange(harness, {});
    const refreshed = await refreshToken(harness, tokens.refresh_token);
    assert.equal(refreshed.status, 503, label);
    assert.equal((await grantsInLibrary(harness)).length, 1, label);
    if (label === "no id_token") {
      assert.ok(
        harness.events.some(
          (event) =>
            event.type === "refresh_unavailable" &&
            event.cause === "no_id_token",
        ),
      );
    }
    assert.equal(indexRows(harness).length, 1, label);
  }
  // A deployment problem (the acct claim vanished from tokens) is not a revocation.
  const { harness, tokens } = await signedIn(t);
  harness.mock.state.extraClaims = { acct: undefined };
  const refreshed = await refreshToken(harness, tokens.refresh_token);
  assert.equal(refreshed.status, 503);
  assert.equal((await grantsInLibrary(harness)).length, 1);
});

test("the 30-day absolute age is measured from consent and is never slid by refreshes", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const flow = await authorize(harness, createBrowser(harness), {});
  t.mock.timers.tick(5 * MINUTE); // consent -> exchange
  const token = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(token.status, 200);

  // Day 29: still fine, and a successful refresh does not extend the grant.
  t.mock.timers.setTime(START + 29 * DAY);
  const mid = await refreshToken(harness, token.json.refresh_token);
  assert.equal(mid.status, 200, mid.text);
  // The library's own grant expiry (30 days after the exchange) has not passed
  // yet at day 30 plus one minute: our check, anchored at the consent, fires first.
  t.mock.timers.setTime(START + 30 * DAY + MINUTE);
  const late = await refreshToken(harness, mid.json.refresh_token);
  assert.equal(late.status, 400);
  assert.equal(late.json.error, "invalid_grant");
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "grant_revoked" && event.cause === "grant_expired",
    ),
  );
  assert.equal(indexRows(harness).length, 0);
  assert.equal((await grantsInLibrary(harness)).length, 0);
});

test("access tokens live 15 minutes", async (t) => {
  const { harness, tokens } = await signedIn(t);
  t.mock.timers.tick(14 * MINUTE);
  assert.equal(
    (await mcpCall(harness, tokens.access_token, "tools/list")).status,
    200,
  );
  t.mock.timers.tick(2 * MINUTE);
  const expired = await mcpCall(harness, tokens.access_token, "tools/list");
  assert.equal(expired.status, 401);
  assert.match(
    expired.response.headers.get("www-authenticate"),
    /error="invalid_token"/u,
  );
});

/* ------------------------------ kill switch ---------------------------- */

test("the kill switch cuts a live access token and its refresh at once, before the library is told", async (t) => {
  const { harness, tokens } = await signedIn(t);
  // The Durable Object disables the principal; the library's KV still holds the token.
  await harness.workspace.killPrincipal({
    principalKey: harness.actorKeyFor(),
    by: "system",
  });
  const call = await mcpCall(harness, tokens.access_token, "tools/call", {
    name: "hosting_profiles_list",
    arguments: {},
  });
  assert.equal(call.status, 401);
  assert.match(
    call.response.headers.get("www-authenticate"),
    /error="invalid_token"/u,
  );
  assert.equal(call.json.error, "invalid_token");
  const refreshed = await refreshToken(harness, tokens.refresh_token);
  assert.equal(refreshed.status, 400);
  assert.equal(refreshed.json.error, "invalid_grant");
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "grant_revoked" && event.cause === "grant_inactive",
    ),
  );
});

test("killPrincipalGrants: killPrincipal first, then the library, then removeGrant; every grant dies", async (t) => {
  const { harness, tokens } = await signedIn(t);
  const second = await signInAndExchange(harness, {});
  assert.equal(indexRows(harness).length, 2);
  const { killPrincipalGrants } = await loadMcp();
  const helpers = harness.oauthHelpers();
  const oauth = {
    listUserGrants: (...args) => helpers.listUserGrants(...args),
    revokeGrant: async (grantId, userId) => {
      harness.rpcCalls.push({ method: "library.revokeGrant", grantId });
      return helpers.revokeGrant(grantId, userId);
    },
  };
  const result = await killPrincipalGrants(
    {
      grants: harness.workspace,
      oauth,
      onEvent: (event) => harness.events.push(event),
    },
    harness.actorKeyFor(),
    { by: "system", reason: "offboarded" },
  );
  assert.equal(result.failures.length, 0);
  assert.equal(result.revoked.length, 2);
  const order = harness.rpcCalls
    .map((call) => call.method)
    .filter((method) =>
      ["killPrincipal", "library.revokeGrant", "removeGrant"].includes(method),
    );
  assert.equal(order[0], "killPrincipal");
  assert.deepEqual(order.slice(1), [
    "library.revokeGrant",
    "removeGrant",
    "library.revokeGrant",
    "removeGrant",
  ]);
  assert.equal((await grantsInLibrary(harness)).length, 0);
  assert.equal(indexRows(harness).length, 0);
  for (const access of [tokens.access_token, second.tokens.access_token]) {
    assert.equal((await mcpCall(harness, access, "tools/list")).status, 401);
  }
  assert.ok(
    harness.events.some(
      (event) =>
        event.type === "kill_switch" &&
        event.grantsRevoked === 2 &&
        event.failures === 0,
    ),
  );
  // Re-enabling the user does not resurrect anything: they must sign in and consent again.
  await harness.workspace.enablePrincipal({
    principalKey: harness.actorKeyFor(),
    by: "system",
  });
  assert.equal((await refreshToken(harness, tokens.refresh_token)).status, 400);
  // A consent given after the cut-off works (the clock is frozen: let it move).
  t.mock.timers.tick(1000);
  const fresh = await signInAndExchange(harness, {});
  assert.equal(
    (await mcpCall(harness, fresh.tokens.access_token, "tools/list")).status,
    200,
  );
});

test("killPrincipalGrants survives a failing library revocation and keeps that index row", async (t) => {
  const { harness } = await signedIn(t);
  await signInAndExchange(harness, {});
  const { killPrincipalGrants } = await loadMcp();
  const helpers = harness.oauthHelpers();
  const [firstGrant] = indexRows(harness);
  const oauth = {
    listUserGrants: (...args) => helpers.listUserGrants(...args),
    revokeGrant: async (grantId, userId) => {
      if (grantId === firstGrant.grantId) throw new Error("kv unavailable");
      return helpers.revokeGrant(grantId, userId);
    },
  };
  const result = await killPrincipalGrants(
    { grants: harness.workspace, oauth },
    harness.actorKeyFor(),
  );
  assert.equal(result.revoked.length, 1);
  assert.equal(result.failures.length >= 1, true);
  assert.equal(result.failures[0].grantId, firstGrant.grantId);
  // The failed grant stays in the index so a retry finds it; it is dead at /mcp anyway.
  assert.deepEqual(
    indexRows(harness).map((row) => row.grantId),
    [firstGrant.grantId],
  );
  const retry = await killPrincipalGrants(
    { grants: harness.workspace, oauth: helpers },
    harness.actorKeyFor(),
  );
  assert.equal(retry.failures.length, 0);
  assert.equal(indexRows(harness).length, 0);
});

test("killPrincipalGrants also sweeps library grants the index never saw, and rejects a malformed key", async (t) => {
  const { harness } = await signedIn(t);
  const { killPrincipalGrants } = await loadMcp();
  for (const row of indexRows(harness))
    harness.stores.grants.remove(row.grantId);
  assert.equal((await grantsInLibrary(harness)).length, 1);
  const result = await killPrincipalGrants(
    { grants: harness.workspace, oauth: harness.oauthHelpers() },
    harness.actorKeyFor(),
  );
  assert.equal(result.report.grantIds.length, 0);
  assert.equal(result.revoked.length, 1);
  assert.equal((await grantsInLibrary(harness)).length, 0);
  for (const bad of ["", "no-colon", "a:b:c", "UPPER:CASE", "tid: oid"]) {
    await assert.rejects(
      killPrincipalGrants(
        { grants: harness.workspace, oauth: harness.oauthHelpers() },
        bad,
      ),
      TypeError,
      bad,
    );
  }
});

/* ------------------------- index reconciliation ------------------------- */

test("revoking an access token only, or failing a refresh, never drops the index row", async (t) => {
  const { harness, tokens } = await signedIn(t);
  const revoked = await revokeToken(
    harness,
    tokens.access_token,
    "access_token",
  );
  assert.equal(revoked.status, 200);
  assert.equal(
    indexRows(harness).length,
    1,
    "the grant is alive: only one access token was revoked",
  );
  // A refresh with a wrong secret fails but must not touch the index.
  const [userId, grantId] = tokens.refresh_token.split(":");
  const wrong = await refreshToken(
    harness,
    `${userId}:${grantId}:${"x".repeat(32)}`,
  );
  assert.equal(wrong.status, 400);
  assert.equal(indexRows(harness).length, 1);
  // A real refresh still works afterwards.
  assert.equal((await refreshToken(harness, tokens.refresh_token)).status, 200);
  const removals = harness.rpcCalls.filter(
    (call) => call.method === "removeGrant",
  );
  assert.deepEqual(removals, []);
});

/* ------------------------------ /mcp scopes ---------------------------- */

test("scopes granted by the human are the scopes the tools enforce", async (t) => {
  freeze(t);
  const harness = await createHarness(t);
  const readOnly = await signInAndExchange(harness, {
    scope: "hq:read hq:push",
    tick: ["hq:read"],
  });
  const both = await signInAndExchange(harness, {
    scope: "hq:read hq:push",
    tick: ["hq:read", "hq:push"],
  });
  const push = (token) =>
    mcpCall(harness, token, "tools/call", {
      name: "hosting_environment_push_plan",
      arguments: { route: "Publish" },
    });
  const denied = await push(readOnly.tokens.access_token);
  assert.equal(denied.status, 403);
  assert.equal(
    denied.response.headers.get("www-authenticate"),
    `Bearer error="insufficient_scope", scope="hq:read hq:push", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", error_description="This tool needs the OAuth scope hq:push."`,
  );
  const allowed = await push(both.tokens.access_token);
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(
    JSON.parse(allowed.json.result.content[0].text).plan.kind,
    "push",
  );
});

test("the Durable Object only ever sees the Worker's signed actor, never a client-supplied one", async (t) => {
  const { harness, tokens } = await signedIn(t);
  const forged = await mcpCall(
    harness,
    tokens.access_token,
    "tools/call",
    {
      name: "hosting_environment_push_apply",
      arguments: { confirmationId: "x" },
    },
    {
      headers: {
        "x-hq-actor": "forged",
        "x-hq-actor-ts": String(Date.now()),
        "x-hq-actor-sig": "forged",
        "x-hq-admin": "1",
        cookie: "__Host-hq_session=stolen",
      },
    },
  );
  assert.equal(
    forged.status,
    403,
    "the grant has hq:read only; forged headers do not add scopes",
  );
  const reached = harness.seen.at(-1);
  assert.deepEqual(reached.actor.scopes, ["hq:read"]);
  assert.notEqual(reached.headers.get("x-hq-actor"), "forged");
  assert.equal(reached.headers.get("x-hq-admin"), null);
  assert.equal(reached.headers.get("authorization"), null);
  assert.equal(reached.headers.get("cookie"), null);
  // Forged actor headers without a valid token go nowhere.
  const before = harness.seen.length;
  const anonymous = await mcpCall(
    harness,
    undefined,
    "tools/list",
    {},
    {
      headers: {
        "x-hq-actor": "forged",
        "x-hq-actor-ts": "1",
        "x-hq-actor-sig": "x",
      },
    },
  );
  assert.equal(anonymous.status, 401);
  assert.equal(harness.seen.length, before);
});

test("the Origin of an /mcp request is allow-listed before the Durable Object is reached", async (t) => {
  freeze(t);
  const harness = await createHarness(t, {
    mcpEnv: { MCP_ALLOWED_ORIGINS: "http://localhost:6274" },
  });
  const { tokens } = await signInAndExchange(harness, {});
  const before = harness.seen.length;
  const evil = await mcpCall(
    harness,
    tokens.access_token,
    "tools/list",
    {},
    { headers: { origin: "https://evil.example.com" } },
  );
  assert.equal(evil.status, 403);
  assert.equal(harness.seen.length, before);
  for (const origin of [ORIGIN, "http://localhost:6274"]) {
    const ok = await mcpCall(
      harness,
      tokens.access_token,
      "tools/list",
      {},
      { headers: { origin } },
    );
    assert.equal(ok.status, 200, origin);
  }
});

test("MCP era negotiation works through the real token path", async (t) => {
  const { harness, tokens } = await signedIn(t);
  const legacy = await harness.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "c", version: "1" },
        },
      }),
    }),
  );
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).result.protocolVersion, "2025-11-25");
  assert.equal(legacy.headers.get("mcp-session-id"), null);
  const get = await harness.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }),
  );
  assert.equal(get.status, 405);
  assert.equal(CLIENT_ID.length < 256 && RESOURCE.endsWith("/mcp"), true);
});
