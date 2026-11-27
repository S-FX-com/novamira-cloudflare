// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The session lifecycle end to end: the real Worker pipeline, the real
 * Workspace core and stores, the mock Entra and a manual clock. Sign-in, idle
 * and absolute expiry, the 60-minute silent re-validation loop (which keeps the
 * same session and the ORIGINAL expiry), sign-out, the kill switch, principal
 * disable and re-enable, and the write-throttled idle touch.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { sessionIdDigest } from "../dist/cloudflare/auth/index.js";
import {
  NAV,
  SESSION_COOKIE,
  createWorld,
  sidOfCookie,
} from "./cloudflare-worker-support.mjs";
import {
  DEFAULT_ACCOUNT,
  cookieJarAfter,
  cookieString,
  setCookies,
} from "./helpers/mock-entra.mjs";
import { csrfTokenFor } from "../dist/cloudflare/auth/index.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ALICE_KEY = `11111111-2222-4333-8444-555555555555:${DEFAULT_ACCOUNT.oid}`;
const BOB = {
  oid: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
  upn: "bob@s-fx.com",
  name: "Bob Example",
  loginHint: "mock-login-hint-bob",
};

function rows(world, query, ...bindings) {
  return world.sql.exec(query, ...bindings).toArray();
}

/** Follow the silent re-validation redirect through the pipeline and Entra. */
async function silentRoundTrip(world, cookies, redirect) {
  const location = new URL(redirect.headers.get("location"));
  const begin = await world.pipeline(
    world.nav(`${location.pathname}${location.search}`, { cookies }),
  );
  const afterBegin = cookieJarAfter(begin, cookies);
  const callbackUrl = world.mock.authorize(begin.headers.get("location"));
  const callback = await world.pipeline(
    new Request(callbackUrl, {
      headers: {
        ...NAV,
        "sec-fetch-site": "cross-site",
        cookie: cookieString(afterBegin),
      },
    }),
  );
  return { begin, callback, cookies: cookieJarAfter(callback, afterBegin) };
}

/* -------------------------------------------------------------------------- */
/* Sign-in                                                                     */
/* -------------------------------------------------------------------------- */

test("sign-in installs a hardened 10 hour session cookie and a session row keyed by the digest", async () => {
  const world = await createWorld();
  const { begin, callback, cookies } = await world.signIn({
    returnTo: "/providers?tab=a",
  });
  assert.equal(begin.status, 302);
  assert.equal(callback.status, 303);
  assert.equal(
    callback.headers.get("location"),
    "https://hq.s-fx.com/providers?tab=a",
  );
  const cookie = setCookies(callback).get(SESSION_COOKIE);
  assert.ok(cookie, "a session cookie");
  assert.match(
    cookie.raw,
    /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=/u,
  );
  assert.equal(cookie.maxAge, 10 * 60 * 60);

  const sid = sidOfCookie(cookies.get(SESSION_COOKIE));
  const digest = await sessionIdDigest(sid);
  const [session] = rows(world, "SELECT * FROM sessions");
  assert.equal(session.sid_hash, digest);
  assert.notEqual(session.sid_hash, sid, "the sid itself is never stored");
  assert.equal(session.principal_key, ALICE_KEY);
  assert.equal(session.expires_at - session.created_at, 10 * HOUR);
  assert.equal(session.revalidate_at - session.created_at, HOUR);

  const [hint] = rows(world, "SELECT * FROM session_hints");
  assert.equal(hint.sid_hash, digest);
  assert.equal(hint.login_hint, DEFAULT_ACCOUNT.loginHint);

  const page = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(page.status, 200);

  const audit = rows(
    world,
    "SELECT kind, actor_key, subject FROM audit ORDER BY id",
  );
  assert.deepEqual(audit, [
    { kind: "session.login", actor_key: ALICE_KEY, subject: ALICE_KEY },
  ]);
  assert.ok(
    !JSON.stringify(rows(world, "SELECT * FROM audit")).includes(sid),
    "no sid in the audit trail",
  );
});

test("an interactive sign-in always gets a new session and retires the previous one", async () => {
  const world = await createWorld();
  const first = await world.signedInCookies();
  world.clock.advance(MINUTE);
  const second = await world.signedInCookies({ cookies: first });
  assert.notEqual(
    sidOfCookie(first.get(SESSION_COOKIE)),
    sidOfCookie(second.get(SESSION_COOKIE)),
  );
  const old = await world.pipeline(world.nav("/providers", { cookies: first }));
  assert.equal(old.status, 302, "the retired session is dead");
  const fresh = await world.pipeline(
    world.nav("/providers", { cookies: second }),
  );
  assert.equal(fresh.status, 200);
  const states = rows(
    world,
    "SELECT revoked_reason FROM sessions ORDER BY created_at",
  );
  assert.deepEqual(
    states.map((row) => row.revoked_reason),
    ["replaced", null],
  );
});

/* -------------------------------------------------------------------------- */
/* Expiry                                                                      */
/* -------------------------------------------------------------------------- */

test("an idle session ends after 2 hours: navigations redirect, fetches get a 401, the cookie is cleared", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  // Activity keeps it alive across the re-validation hour boundary.
  world.clock.advance(50 * MINUTE);
  assert.equal(
    (await world.pipeline(world.nav("/providers", { cookies }))).status,
    200,
  );
  world.clock.advance(2 * HOUR - 1);
  // Past 60 minutes since sign-in the session wants re-validation, not "idle":
  const due = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(due.status, 302);
  assert.match(due.headers.get("location"), /silent=1/u);
  world.clock.advance(2);
  const idleNavigation = await world.pipeline(
    world.nav("/providers", { cookies }),
  );
  assert.equal(idleNavigation.status, 302);
  const location = new URL(idleNavigation.headers.get("location"));
  assert.equal(location.pathname, "/auth/login");
  assert.equal(
    location.searchParams.get("silent"),
    null,
    "idle is a full sign-in",
  );
  assert.match(
    idleNavigation.headers.get("set-cookie"),
    /__Host-hq_session=; .*Max-Age=0/u,
  );

  const idleFetch = await world.pipeline(
    world.xhr("/_dashboard/sites", { cookies }),
  );
  assert.equal(idleFetch.status, 401);
  assert.equal((await idleFetch.json()).code, "unauthenticated");
  assert.match(idleFetch.headers.get("set-cookie"), /Max-Age=0/u);
  assert.equal(
    world.app.dashboardCalls.length,
    1,
    "the application never ran for a dead session",
  );
});

test("the 10 hour absolute lifetime survives every silent re-validation and then ends the session", async () => {
  const world = await createWorld();
  let cookies = await world.signedInCookies();
  const sid = sidOfCookie(cookies.get(SESSION_COOKIE));
  const [created] = rows(world, "SELECT created_at, expires_at FROM sessions");
  let revalidations = 0;
  // Stay active every 30 minutes for just under 10 hours.
  for (let elapsed = 30 * MINUTE; elapsed < 10 * HOUR; elapsed += 30 * MINUTE) {
    world.clock.advance(30 * MINUTE);
    const response = await world.pipeline(world.nav("/providers", { cookies }));
    if (response.status === 302) {
      assert.match(
        response.headers.get("location"),
        /silent=1/u,
        `at +${String(elapsed / MINUTE)} min`,
      );
      const trip = await silentRoundTrip(world, cookies, response);
      assert.equal(trip.callback.status, 303);
      cookies = trip.cookies;
      revalidations += 1;
      assert.equal(
        sidOfCookie(cookies.get(SESSION_COOKIE)),
        sid,
        "same session",
      );
      const cookie = setCookies(trip.callback).get(SESSION_COOKIE);
      assert.equal(
        cookie.maxAge,
        Math.floor((created.expires_at - world.clock.now()) / 1000),
        "the cookie keeps the ORIGINAL expiry",
      );
      assert.equal(
        (await world.pipeline(world.nav("/providers", { cookies }))).status,
        200,
      );
    } else {
      assert.equal(response.status, 200);
    }
  }
  assert.ok(revalidations >= 8, `re-validated ${String(revalidations)} times`);
  const [after] = rows(world, "SELECT created_at, expires_at FROM sessions");
  assert.deepEqual(after, created, "the absolute expiry never moved");

  world.clock.advance(HOUR);
  const expired = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(expired.status, 302);
  assert.equal(
    new URL(expired.headers.get("location")).searchParams.get("silent"),
    null,
  );
});

/* -------------------------------------------------------------------------- */
/* Silent re-validation                                                        */
/* -------------------------------------------------------------------------- */

test("silent re-validation: 302 with the login hint, same sid, same expiry, then 200 (no redirect loop)", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const sid = sidOfCookie(cookies.get(SESSION_COOKIE));
  const [before] = rows(
    world,
    "SELECT expires_at, revalidate_at FROM sessions",
  );

  world.clock.advance(61 * MINUTE);
  // A fetch gets a 401 it can act on; the cookie stays so the round trip can extend it.
  const fetchAnswer = await world.pipeline(
    world.xhr("/_dashboard/sites", { cookies }),
  );
  assert.equal(fetchAnswer.status, 401);
  assert.equal((await fetchAnswer.json()).code, "reauthentication_required");
  assert.equal(fetchAnswer.headers.get("set-cookie"), null);

  const navigation = await world.pipeline(
    world.nav("/providers?tab=history", { cookies }),
  );
  assert.equal(navigation.status, 302);
  const location = new URL(navigation.headers.get("location"));
  assert.equal(
    location.origin + location.pathname,
    "https://hq.s-fx.com/auth/login",
  );
  assert.equal(location.searchParams.get("silent"), "1");
  assert.equal(location.searchParams.get("returnTo"), "/providers?tab=history");
  assert.equal(
    location.searchParams.get("login_hint"),
    DEFAULT_ACCOUNT.loginHint,
  );
  assert.equal(navigation.headers.get("set-cookie"), null);
  for (const [name] of navigation.headers) {
    assert.ok(!name.startsWith("x-hq-"), name);
  }

  const trip = await silentRoundTrip(world, cookies, navigation);
  const entra = new URL(trip.begin.headers.get("location"));
  assert.equal(entra.searchParams.get("prompt"), "none");
  assert.equal(entra.searchParams.get("login_hint"), DEFAULT_ACCOUNT.loginHint);
  assert.equal(trip.callback.status, 303);
  assert.equal(
    trip.callback.headers.get("location"),
    "https://hq.s-fx.com/providers?tab=history",
  );
  assert.equal(sidOfCookie(trip.cookies.get(SESSION_COOKIE)), sid);
  const [after] = rows(world, "SELECT expires_at, revalidate_at FROM sessions");
  assert.equal(after.expires_at, before.expires_at, "original absolute expiry");
  assert.equal(after.revalidate_at, world.clock.now() + HOUR);
  assert.equal(
    rows(world, "SELECT 1 FROM sessions").length,
    1,
    "no second session",
  );

  const next = await world.pipeline(
    world.nav("/providers?tab=history", { cookies: trip.cookies }),
  );
  assert.equal(
    next.status,
    200,
    "the next request is served, not redirected again",
  );
  const audit = rows(world, "SELECT kind FROM audit ORDER BY id");
  assert.deepEqual(
    audit.map((row) => row.kind),
    ["session.login", "session.revalidated"],
  );
});

test("a silent re-validation Entra cannot complete ends the session and falls back to an interactive sign-in", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  world.clock.advance(61 * MINUTE);
  const navigation = await world.pipeline(world.nav("/providers", { cookies }));
  world.mock.state.browserSession = null; // Entra no longer has an SSO session
  const trip = await silentRoundTrip(world, cookies, navigation);
  assert.equal(trip.callback.status, 303);
  const location = new URL(trip.callback.headers.get("location"));
  assert.equal(location.pathname, "/auth/login");
  assert.equal(location.searchParams.get("silent"), null);
  assert.equal(
    trip.cookies.has(SESSION_COOKIE),
    false,
    "the session cookie is cleared",
  );
  const [session] = rows(
    world,
    "SELECT revoked_at, revoked_reason FROM sessions",
  );
  assert.notEqual(
    session.revoked_at,
    null,
    "the Durable Object session is revoked",
  );
});

test("a silent re-validation that returns a different account retires the old session", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const aliceSid = sidOfCookie(cookies.get(SESSION_COOKIE));
  world.clock.advance(61 * MINUTE);
  const navigation = await world.pipeline(world.nav("/providers", { cookies }));
  world.mock.state.browserSession = { ...BOB };
  const trip = await silentRoundTrip(world, cookies, navigation);
  assert.equal(trip.callback.status, 303);
  const bobSid = sidOfCookie(trip.cookies.get(SESSION_COOKIE));
  assert.notEqual(
    bobSid,
    aliceSid,
    "a different principal never inherits the session",
  );
  const old = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(old.status, 302);
  const fresh = await world.pipeline(
    world.nav("/providers", { cookies: trip.cookies }),
  );
  assert.equal(fresh.status, 200);
  assert.equal(world.app.dashboardCalls.at(-1).context.actor.oid, BOB.oid);
});

/* -------------------------------------------------------------------------- */
/* Sign-out                                                                    */
/* -------------------------------------------------------------------------- */

test("logout revokes the session, redirects to Entra with the stored logout hint, and needs the CSRF token", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const sid = sidOfCookie(cookies.get(SESSION_COOKIE));
  const token = await csrfTokenFor(sid, world.config.sessionKey);

  const forged = await world.pipeline(
    world.xhr("/auth/logout", {
      method: "POST",
      headers: {
        cookie: cookieString(cookies),
        "x-novamira-dashboard-token": "0".repeat(64),
      },
    }),
  );
  assert.equal(forged.status, 403);
  assert.equal(
    (await world.pipeline(world.nav("/providers", { cookies }))).status,
    200,
    "a forged logout leaves the session alone",
  );

  const response = await world.pipeline(
    world.xhr("/auth/logout", {
      method: "POST",
      headers: {
        cookie: cookieString(cookies),
        "x-novamira-dashboard-token": token,
      },
    }),
  );
  assert.equal(response.status, 303);
  const location = new URL(response.headers.get("location"));
  assert.equal(
    location.origin + location.pathname,
    "https://login.microsoftonline.com/11111111-2222-4333-8444-555555555555/oauth2/v2.0/logout",
  );
  assert.equal(
    location.searchParams.get("logout_hint"),
    DEFAULT_ACCOUNT.loginHint,
  );
  assert.equal(
    location.searchParams.get("post_logout_redirect_uri"),
    "https://hq.s-fx.com/auth/signed-out",
  );
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/u);
  const [row] = rows(world, "SELECT revoked_reason FROM sessions");
  assert.equal(row.revoked_reason, "signed_out");
  assert.equal(
    rows(world, "SELECT 1 FROM session_hints").length,
    0,
    "the hint goes with the session",
  );

  const stale = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(
    stale.status,
    302,
    "the old cookie is dead even if the browser kept it",
  );
  const audit = rows(world, "SELECT kind FROM audit ORDER BY id");
  assert.deepEqual(
    audit.map((entry) => entry.kind),
    ["session.login", "session.logout"],
  );
});

/* -------------------------------------------------------------------------- */
/* Kill switch and principal disable                                           */
/* -------------------------------------------------------------------------- */

test("the kill switch cuts every session at once, blocks sign-in with a typed page, and enable re-admits only new logins", async () => {
  const world = await createWorld();
  // Three live sessions for Alice (separate browsers, so separate cookie jars)
  // and one for Bob.
  const aliceA = await world.signedInCookies();
  world.clock.advance(1_000);
  const aliceB = await world.signedInCookies();
  world.clock.advance(1_000);
  const second = await world.signedInCookies();
  const bobCookies = await world.signedInCookies({ account: BOB });
  for (const jar of [aliceA, aliceB, second, bobCookies]) {
    assert.equal(
      (await world.pipeline(world.nav("/providers", { cookies: jar }))).status,
      200,
    );
  }

  const report = await world.stub.killPrincipal({
    principalKey: ALICE_KEY,
    by: "system",
    reason: "offboarded",
  });
  assert.equal(report.principalKey, ALICE_KEY);
  assert.ok(report.sessionsRevoked >= 3);
  assert.deepEqual(report.grantIds, []);

  for (const jar of [aliceA, aliceB, second]) {
    const navigation = await world.pipeline(
      world.nav("/providers", { cookies: jar }),
    );
    assert.equal(navigation.status, 302);
    const fetchAnswer = await world.pipeline(
      world.xhr("/_dashboard/sites", { cookies: jar }),
    );
    assert.equal(fetchAnswer.status, 401);
  }
  assert.equal(
    (await world.pipeline(world.nav("/providers", { cookies: bobCookies })))
      .status,
    200,
    "other principals are untouched",
  );

  // A new sign-in by the disabled principal is refused with its own page.
  const refused = await world.signIn({ cookies: new Map() });
  assert.equal(refused.callback.status, 403);
  const html = await refused.callback.text();
  assert.match(html, /Access has been disabled/u);
  assert.equal(refused.cookies.has(SESSION_COOKIE), false);
  const kinds = rows(
    world,
    "SELECT kind, actor_key FROM audit ORDER BY id",
  ).map((entry) => entry.kind);
  assert.ok(kinds.includes("principal.disabled"));
  assert.ok(kinds.includes("login.refused"));

  // Enabling re-admits sign-in, but the old sessions stay dead.
  await world.stub.enablePrincipal({ principalKey: ALICE_KEY, by: "system" });
  world.clock.advance(1_000);
  const again = await world.signedInCookies({ cookies: new Map() });
  assert.equal(
    (await world.pipeline(world.nav("/providers", { cookies: again }))).status,
    200,
  );
  assert.equal(
    (await world.pipeline(world.nav("/providers", { cookies: aliceA }))).status,
    302,
    "a re-enabled user's old sessions stay dead",
  );
  assert.ok(
    rows(world, "SELECT kind FROM audit").some(
      (entry) => entry.kind === "principal.enabled",
    ),
  );
});

test("a principal disabled without a session sweep is refused with a typed 403 and its cookie is cleared", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  world.workspace.stores.runtime.principals.disable(ALICE_KEY, "test");

  const page = await world.pipeline(world.nav("/providers", { cookies }));
  assert.equal(page.status, 403);
  assert.match(await page.text(), /Access has been disabled/u);
  assert.match(page.headers.get("set-cookie"), /Max-Age=0/u);
  assert.equal(world.app.dashboardCalls.length, 0);

  const fetchAnswer = await world.pipeline(
    world.xhr("/_dashboard/sites", { cookies }),
  );
  assert.equal(fetchAnswer.status, 403);
  assert.equal((await fetchAnswer.json()).code, "principal_disabled");
});

/* -------------------------------------------------------------------------- */
/* The write-throttled idle touch                                              */
/* -------------------------------------------------------------------------- */

test("the idle touch is write-throttled: a burst of requests writes the session at most once per 30 seconds", async () => {
  const statements = [];
  const base = createNodeSqliteStore();
  const sql = {
    exec: (query, ...bindings) => {
      statements.push(query);
      return base.exec(query, ...bindings);
    },
    transactionSync: (fn) => base.transactionSync(fn),
  };
  const world = await createWorld({ sql });
  const cookies = await world.signedInCookies();
  const touches = () =>
    statements.filter((query) =>
      /UPDATE sessions SET last_seen_at/u.test(query),
    ).length;

  const baseline = touches();
  for (let index = 0; index < 25; index += 1) {
    world.clock.advance(100);
    assert.equal(
      (await world.pipeline(world.nav("/providers", { cookies }))).status,
      200,
    );
  }
  assert.ok(
    touches() - baseline <= 1,
    `25 requests in 2.5 s issued ${String(touches() - baseline)} touch statements`,
  );

  const [before] = rows(world, "SELECT last_seen_at FROM sessions");
  world.clock.advance(31_000);
  assert.equal(
    (await world.pipeline(world.nav("/providers", { cookies }))).status,
    200,
  );
  const [after] = rows(world, "SELECT last_seen_at FROM sessions");
  assert.equal(
    after.last_seen_at,
    world.clock.now(),
    "a request after 30 s extends the idle window",
  );
  assert.ok(after.last_seen_at > before.last_seen_at);
  const burst = touches();
  for (let index = 0; index < 10; index += 1) {
    world.clock.advance(50);
    await world.pipeline(world.nav("/providers", { cookies }));
  }
  assert.equal(
    touches(),
    burst,
    "no further statement inside the throttle window",
  );
});
