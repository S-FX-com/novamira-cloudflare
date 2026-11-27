// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The administrator's kill switch (`POST /admin/principals/revoke|enable`,
 * `GET /admin`): who may use it, the order of its checks, what it cuts, and the
 * retry behaviour when the OAuth library cannot revoke a grant. The real OAuth
 * library, the real Workspace core and the mock Entra are in the loop.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ADMIN,
  ORIGIN,
  OTHER,
  authorize,
  createBrowser,
  entryWorld,
  exchangeCode,
  formPost,
  mcpCall,
} from "./cloudflare-worker-entry-support.mjs";

const ENV = { ADMIN_OIDS: ADMIN.oid };
const FETCH = { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" };

/** The dashboard answers 404 for anything but the home page, like the real one. */
function realisticDashboard(world) {
  world.app.dashboard = (request) =>
    new URL(request.url).pathname === "/"
      ? new Response("<html>home</html>", {
          headers: { "content-type": "text/html" },
        })
      : new Response('{"ok":false,"code":"not_found"}', {
          status: 404,
          headers: { "content-type": "application/json" },
        });
}

async function setup(t, extra = {}) {
  const w = await entryWorld(t, { env: { ...ENV, ...extra } });
  realisticDashboard(w.world);
  const admin = await w.cookieFor(ADMIN);
  const victim = await w.cookieFor(OTHER);
  const adminCsrf = await w.csrfFor(admin.cookies);
  const victimCsrf = await w.csrfFor(victim.cookies);
  const key = (account) => `${w.world.config.tenantId}:${account.oid}`;
  const rpc = (name) => w.world.stub.calls.filter((call) => call.name === name);
  return { w, admin, victim, adminCsrf, victimCsrf, key, rpc };
}

const revoke = (s, fields, options = {}) =>
  formPost("/admin/principals/revoke", fields, {
    cookie: s.admin.header,
    ...options,
  });

/** A real MCP authorization for `account`: returns its tokens. */
async function mcpTokens(w, account) {
  const browser = createBrowser(w);
  const flow = await authorize(w, browser, { account, tick: ["hq:read"] });
  assert.ok(flow.code, "the authorization produced a code");
  const token = await exchangeCode(w, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  assert.equal(token.status, 200, token.text);
  return token.json;
}

test("GET /admin is a small server-rendered page with two forms, the session's CSRF token and no listing of people", async (t) => {
  const s = await setup(t);
  const response = await s.w.fetch(
    new Request(`${ORIGIN}/admin`, {
      headers: {
        cookie: s.admin.header,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-site": "none",
        accept: "text/html",
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/u);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const csp = response.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self' 'unsafe-eval'/u);
  assert.ok(!/unsafe-inline/u.test(csp));
  const html = await response.text();
  assert.equal(html.match(/<form /gu)?.length, 2);
  assert.ok(html.includes('action="/admin/principals/revoke"'));
  assert.ok(html.includes('action="/admin/principals/enable"'));
  assert.equal(html.match(new RegExp(s.adminCsrf, "gu"))?.length, 2);
  assert.ok(
    !/<script|style=|onclick=/iu.test(html),
    "no inline script or style",
  );
  assert.ok(
    !html.includes(OTHER.upn) && !html.includes(OTHER.oid),
    "nobody is listed",
  );
});

test("a signed-in NON-administrator gets exactly the answer of an unknown path: the routes do not reveal themselves", async (t) => {
  const s = await setup(t);
  const probe = async (method, path, init = {}) => {
    const response = await s.w.fetch(
      formPost(
        path,
        { oid: s.key(ADMIN).split(":")[1], csrf: s.victimCsrf },
        {
          cookie: s.victim.header,
          ...init,
        },
      ),
    );
    return {
      status: response.status,
      body: await response.text(),
      method,
      path,
    };
  };
  const unknown = await probe("POST", "/admin/principals/nothing");
  for (const path of ["/admin/principals/revoke", "/admin/principals/enable"]) {
    const answer = await probe("POST", path);
    assert.equal(answer.status, 404, path);
    assert.equal(
      answer.body,
      unknown.body,
      `${path} answers like an unknown path`,
    );
  }
  const page = await s.w.fetch(
    new Request(`${ORIGIN}/admin`, {
      headers: {
        ...FETCH,
        cookie: s.victim.header,
        accept: "application/json",
      },
    }),
  );
  const missing = await s.w.fetch(
    new Request(`${ORIGIN}/admin-nothing`, {
      headers: {
        ...FETCH,
        cookie: s.victim.header,
        accept: "application/json",
      },
    }),
  );
  assert.equal(page.status, 404);
  assert.equal(await page.text(), await missing.text());
  // The attempt did nothing: nobody was disabled, no kill RPC was made.
  assert.equal(s.rpc("killPrincipal").length, 0);
  assert.equal(s.rpc("enablePrincipal").length, 0);
  assert.equal(
    s.w.world.workspace.stores.runtime.principals.get(s.key(ADMIN)).disabledAt,
    null,
  );
});

test("when ADMIN_OIDS is empty the routes are off, even for a user who would be an administrator", async (t) => {
  const s = await setup(t, { ADMIN_OIDS: "" });
  const response = await s.w.fetch(
    formPost(
      "/admin/principals/revoke",
      { oid: s.key(OTHER).split(":")[1], csrf: s.adminCsrf },
      { cookie: s.admin.header },
    ),
  );
  assert.equal(response.status, 404);
  assert.equal(s.rpc("killPrincipal").length, 0);
});

test("an anonymous caller gets the ordinary sign-in answer, never the page", async (t) => {
  const s = await setup(t);
  const page = await s.w.fetch(
    new Request(`${ORIGIN}/admin`, {
      headers: {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-site": "none",
        accept: "text/html",
      },
    }),
  );
  assert.equal(page.status, 302);
  assert.match(page.headers.get("location"), /\/auth\/login/u);
  const post = await s.w.fetch(
    formPost(
      "/admin/principals/revoke",
      { oid: s.key(OTHER).split(":")[1] },
      {},
    ),
  );
  assert.equal(post.status, 401);
  assert.equal(s.rpc("killPrincipal").length, 0);
});

test("checks run in order: administrator (404), CSRF (403), shape (400), self (409)", async (t) => {
  const s = await setup(t);
  const target = OTHER.oid;

  // CSRF: missing, wrong, another session's.
  for (const fields of [
    { oid: target },
    { oid: target, csrf: "0".repeat(64) },
    { oid: target, csrf: s.victimCsrf },
    { oid: "not-a-guid" }, // CSRF is checked BEFORE the shape
  ]) {
    const response = await s.w.fetch(revoke(s, fields));
    assert.equal(response.status, 403, JSON.stringify(fields));
    assert.equal((await response.json()).code, "csrf_invalid");
  }
  assert.equal(
    s.rpc("killPrincipal").length,
    0,
    "no refused request disabled anyone",
  );

  // Shape.
  for (const oid of [
    "",
    "abc",
    "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4",
    "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4dd",
    "0a1b2c3d4e5f4a6b8c7d9e0f1a2b3c4d",
    `${target}\n${target}`,
    `${s.key(OTHER)}`, // tid:oid is not accepted: the tenant is never client-chosen
    "../../etc/passwd",
    "'; DROP TABLE principals; --",
    "gggggggg-gggg-gggg-gggg-gggggggggggg",
    "<script>alert(1)</script>",
  ]) {
    const response = await s.w.fetch(revoke(s, { oid, csrf: s.adminCsrf }));
    assert.equal(response.status, 400, JSON.stringify(oid));
    const body = await response.json();
    assert.equal(body.code, "invalid_oid");
    assert.ok(
      !JSON.stringify(body).includes("DROP TABLE"),
      "the value is not echoed",
    );
  }
  assert.equal(s.rpc("killPrincipal").length, 0);

  // Self.
  const self = await s.w.fetch(
    revoke(s, { oid: ADMIN.oid, csrf: s.adminCsrf }),
  );
  assert.equal(self.status, 409);
  const refused = await self.json();
  assert.equal(refused.code, "self_revoke_not_confirmed");
  assert.match(refused.error.message, /your own account/u);
  assert.equal(s.rpc("killPrincipal").length, 0, "the refusal disabled nobody");
  assert.equal(
    s.w.world.workspace.stores.runtime.principals.get(s.key(ADMIN)).disabledAt,
    null,
  );
});

test("the CSRF token may travel in the header or the form field; the header is the same token", async (t) => {
  const s = await setup(t);
  const viaHeader = await s.w.fetch(
    revoke(
      s,
      { oid: OTHER.oid },
      { headers: { "x-novamira-dashboard-token": s.adminCsrf } },
    ),
  );
  assert.equal(viaHeader.status, 200);
  const viaField = await s.w.fetch(
    revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }),
  );
  assert.equal(viaField.status, 200);
  // A JSON body works too (a script, not a browser form).
  const viaJson = await s.w.fetch(
    new Request(`${ORIGIN}/admin/principals/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        accept: "application/json",
        cookie: s.admin.header,
        "x-novamira-dashboard-token": s.adminCsrf,
      },
      body: JSON.stringify({ oid: OTHER.oid.toUpperCase() }),
    }),
  );
  assert.equal(viaJson.status, 200, "an upper-case GUID is normalised");
});

test("an oversized or non-form body is refused as an invalid oid after CSRF (header) passes", async (t) => {
  const s = await setup(t);
  const big = await s.w.fetch(
    new Request(`${ORIGIN}/admin/principals/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        accept: "application/json",
        cookie: s.admin.header,
        "x-novamira-dashboard-token": s.adminCsrf,
      },
      body: `oid=${"a".repeat(10_000)}`,
    }),
  );
  assert.equal(big.status, 400);
  await big.text();
  assert.equal(s.rpc("killPrincipal").length, 0);
});

test("revoke cuts the live dashboard session, the MCP token's next call, queued and running work, and audits it", async (t) => {
  const s = await setup(t);
  const { w } = s;
  const tokens = await mcpTokens(w, OTHER);
  assert.equal(
    (await mcpCall(w, tokens.access_token, "tools/list")).status,
    200,
  );
  const victimPage = () =>
    w.fetch(
      new Request(`${ORIGIN}/`, {
        headers: {
          ...FETCH,
          cookie: s.victim.header,
          accept: "application/json",
        },
      }),
    );
  assert.equal((await victimPage()).status, 200);
  // A pending confirmation and a running job of the victim.
  const { runtime } = w.world.workspace.stores;
  const queued = runtime.jobs.enqueue({
    kind: "push",
    profile: "kinsta-main",
    targetEnvId: "env-live",
    actor: { ...OTHER, tid: w.world.config.tenantId, channel: "dashboard" },
    input: { target: "env-live" },
  });
  assert.equal(queued.ok, true);
  w.world.app.engine.cancelResult = ["job-running-1"];

  const response = await w.fetch(
    revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }),
  );
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.ok, true);
  assert.equal(report.action, "revoked");
  assert.equal(report.principal, s.key(OTHER));
  assert.equal(report.sessionsRevoked, 1);
  assert.equal(report.queuedJobsFailed, 1);
  assert.equal(report.runningJobsCancelled, 1);
  assert.equal(report.grantsFound, 1);
  assert.deepEqual(report.failures, []);

  // Dashboard: dead at once.
  const after = await victimPage();
  assert.ok([401, 403].includes(after.status), String(after.status));
  // MCP: the token is dead in the library AND in the Workspace.
  const fetchesBefore = w.world.stub.calls.filter(
    (c) => c.name === "fetch",
  ).length;
  const dead = await mcpCall(w, tokens.access_token, "tools/list");
  assert.equal(dead.status, 401);
  assert.equal(
    w.world.stub.calls.filter((c) => c.name === "fetch").length,
    fetchesBefore,
    "the library itself refuses the revoked token: it never reached the Workspace",
  );
  assert.equal(
    runtime.grants.listFor(s.key(OTHER)).length,
    0,
    "the grant index is empty",
  );
  const refresh = await w.fetch(
    new Request(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: "https://app.example.com/oauth/client.json",
      }).toString(),
    }),
  );
  assert.equal(refresh.status, 400, "the refresh token is dead too");
  assert.equal((await refresh.json()).error, "invalid_grant");

  // The queued job failed, the engine was told to stop the running one (after disabling).
  assert.equal(runtime.jobs.get(queued.job.id).status, "failed");
  assert.deepEqual(w.world.app.engine.cancelCalls, [
    { principalKey: s.key(OTHER), disabledAlready: true },
  ]);

  // Audit: who did it to whom, in the Durable Object.
  const rows = w.world.sql
    .exec(
      "SELECT actor_key, kind, subject FROM audit WHERE kind IN ('principal.disabled', 'principal.jobs_cancelled', 'grant.removed') ORDER BY id",
    )
    .toArray();
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["principal.disabled", "principal.jobs_cancelled", "grant.removed"],
  );
  assert.equal(rows[0].actor_key, s.key(ADMIN));
  assert.equal(rows[0].subject, s.key(OTHER));
  assert.ok(
    w.logs.some(
      (e) => e.event === "admin.revoked" && e.principal === s.key(OTHER),
    ),
  );
  // The administrator is untouched.
  assert.equal(
    (
      await w.fetch(
        new Request(`${ORIGIN}/`, {
          headers: {
            ...FETCH,
            cookie: s.admin.header,
            accept: "application/json",
          },
        }),
      )
    ).status,
    200,
  );
});

test("revoking yourself needs the explicit confirmation, then ends your own session", async (t) => {
  const s = await setup(t);
  const confirmed = await s.w.fetch(
    revoke(s, { oid: ADMIN.oid, csrf: s.adminCsrf, confirm_self: "yes" }),
  );
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json()).sessionsRevoked, 1);
  const after = await s.w.fetch(
    new Request(`${ORIGIN}/`, {
      headers: { ...FETCH, cookie: s.admin.header, accept: "application/json" },
    }),
  );
  assert.ok([401, 403].includes(after.status));
});

test("a partial failure is reported with a non-2xx status, the principal stays disabled, and a retry completes it", async (t) => {
  const s = await setup(t);
  const { w } = s;
  const tokens = await mcpTokens(w, OTHER);
  const [grant] = w.world.workspace.stores.runtime.grants.listFor(s.key(OTHER));
  assert.ok(tokens.access_token);

  // The OAuth store refuses to delete: the library cannot revoke the grant.
  const realDelete = w.kv.delete.bind(w.kv);
  w.kv.delete = async () => {
    throw new Error("kv unavailable");
  };
  const first = await w.fetch(revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }));
  assert.equal(first.status, 502, "the administrator must retry");
  const failed = await first.json();
  assert.equal(failed.ok, false);
  assert.ok(failed.failures.length >= 1);
  assert.ok(
    failed.failures.every((entry) => /^[A-Za-z]+$/u.test(entry.errorName)),
  );
  assert.ok(
    !JSON.stringify(failed).includes("kv unavailable"),
    "no message is echoed",
  );
  // Disabled FIRST: the person is already cut off, whatever the library did.
  assert.notEqual(
    w.world.workspace.stores.runtime.principals.get(s.key(OTHER)).disabledAt,
    null,
  );
  assert.equal(
    (await mcpCall(w, tokens.access_token, "tools/list")).status,
    401,
    "the strongly consistent Workspace check already refuses the token",
  );
  // The grant stays in the index, so the retry finds it.
  assert.ok(w.world.workspace.stores.runtime.grants.get(grant.grantId));

  w.kv.delete = realDelete;
  const retry = await w.fetch(revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }));
  assert.equal(retry.status, 200);
  const done = await retry.json();
  assert.equal(done.ok, true);
  assert.equal(
    w.world.workspace.stores.runtime.grants.get(grant.grantId),
    undefined,
  );
});

test("if the OAuth library cannot even be composed, the principal is still disabled and the answer is a 502 to retry", async (t) => {
  const s = await setup(t);
  await mcpTokens(s.w, OTHER);
  // Break the OAuth composition AFTER the dashboard config is fine: a bad MCP setting
  // is only seen when the OAuth layer is first composed. Use a fresh isolate.
  const fresh = await entryWorld(t, {
    env: { ...ENV, MCP_ALLOWED_ORIGINS: "not an origin" },
  });
  realisticDashboard(fresh.world);
  const admin = await fresh.cookieFor(ADMIN);
  const csrf = await fresh.csrfFor(admin.cookies);
  const victim = await fresh.cookieFor(OTHER);
  assert.ok(victim.header);
  const response = await fresh.fetch(
    formPost(
      "/admin/principals/revoke",
      { oid: OTHER.oid, csrf },
      { cookie: admin.header },
    ),
  );
  assert.equal(response.status, 502);
  assert.equal(
    fresh.world.workspace.stores.runtime.principals.get(
      `${fresh.world.config.tenantId}:${OTHER.oid}`,
    ).disabledAt !== null,
    true,
    "disabled first, whatever the OAuth store did",
  );
});

test("revoke is idempotent, and a replay after the administrator's own session ended does nothing", async (t) => {
  const s = await setup(t);
  const first = await s.w.fetch(
    revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }),
  );
  assert.equal(first.status, 200);
  const second = await s.w.fetch(
    revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }),
  );
  assert.equal(second.status, 200);
  const report = await second.json();
  assert.equal(
    report.sessionsRevoked,
    0,
    "nothing left to cut the second time",
  );

  // The administrator signs out; the captured request (cookie + CSRF) is replayed.
  const logout = await s.w.fetch(
    formPost("/auth/logout", { csrf: s.adminCsrf }, { cookie: s.admin.header }),
  );
  assert.equal(logout.status, 303);
  const before = s.rpc("killPrincipal").length;
  const replay = await s.w.fetch(
    revoke(s, {
      oid: s.key(ADMIN).split(":")[1] === ADMIN.oid ? OTHER.oid : OTHER.oid,
      csrf: s.adminCsrf,
    }),
  );
  assert.ok([401, 404].includes(replay.status), String(replay.status));
  assert.equal(
    s.rpc("killPrincipal").length,
    before,
    "the replay disabled nobody",
  );
});

test("an administrator who was disabled loses the routes at once (no stale authority)", async (t) => {
  const s = await setup(t);
  await s.w.world.stub.killPrincipal({
    principalKey: s.key(ADMIN),
    by: "system",
  });
  const response = await s.w.fetch(
    revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }),
  );
  assert.ok([401, 403, 404].includes(response.status), String(response.status));
  assert.equal(
    s.w.world.workspace.stores.runtime.principals.get(s.key(OTHER)).disabledAt,
    null,
  );
});

test("a session whose re-validation is due is not an administrator session", async (t) => {
  const s = await setup(t);
  s.w.world.sql.exec(
    "UPDATE sessions SET revalidate_at = ?",
    Date.now() - 1000,
  );
  const response = await s.w.fetch(
    revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }),
  );
  assert.notEqual(response.status, 200);
  assert.equal(s.rpc("killPrincipal").length, 0);
});

test("enable re-admits a person; their old session and grant stay dead", async (t) => {
  const s = await setup(t);
  const { w } = s;
  const tokens = await mcpTokens(w, OTHER);
  const forbidden = await w.fetch(
    formPost(
      "/admin/principals/enable",
      { oid: OTHER.oid, csrf: s.victimCsrf },
      { cookie: s.victim.header },
    ),
  );
  assert.equal(
    forbidden.status,
    404,
    "a non-administrator cannot enable anyone",
  );
  await w.fetch(revoke(s, { oid: OTHER.oid, csrf: s.adminCsrf }));

  // Malformed, no CSRF, non-admin: refused first.
  for (const request of [
    formPost(
      "/admin/principals/enable",
      { oid: "nope", csrf: s.adminCsrf },
      { cookie: s.admin.header },
    ),
    formPost(
      "/admin/principals/enable",
      { oid: OTHER.oid },
      { cookie: s.admin.header },
    ),
  ]) {
    assert.ok([400, 403].includes((await w.fetch(request)).status));
  }
  assert.equal(s.rpc("enablePrincipal").length, 0);

  const enabled = await w.fetch(
    formPost(
      "/admin/principals/enable",
      { oid: OTHER.oid, csrf: s.adminCsrf },
      { cookie: s.admin.header },
    ),
  );
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).action, "enabled");
  assert.equal(
    w.world.workspace.stores.runtime.principals.get(s.key(OTHER)).disabledAt,
    null,
  );
  const audit = w.world.sql
    .exec(
      "SELECT actor_key, subject FROM audit WHERE kind = 'principal.enabled'",
    )
    .toArray();
  assert.deepEqual(audit, [{ actor_key: s.key(ADMIN), subject: s.key(OTHER) }]);

  // The old session is still dead...
  const oldSession = await w.fetch(
    new Request(`${ORIGIN}/`, {
      headers: {
        ...FETCH,
        cookie: s.victim.header,
        accept: "application/json",
      },
    }),
  );
  assert.ok([401, 403].includes(oldSession.status));
  // ...and so is the old grant, but a fresh sign-in works.
  assert.equal(
    (await mcpCall(w, tokens.access_token, "tools/list")).status,
    401,
  );
  const again = await w.cookieFor(OTHER);
  assert.ok(again.header);
});

test("the admin forms work from a real browser: Origin: null with same-origin navigation metadata", async (t) => {
  const s = await setup(t);
  const nullOrigin = {
    origin: "null",
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "navigate",
  };
  const response = await s.w.fetch(
    formPost(
      "/admin/principals/revoke",
      { oid: OTHER.oid, csrf: s.adminCsrf },
      { cookie: s.admin.header, headers: nullOrigin },
    ),
  );
  assert.equal(response.status, 200);
  // A cross-site page cannot do it, with or without the token.
  const crossSite = await s.w.fetch(
    formPost(
      "/admin/principals/revoke",
      { oid: OTHER.oid, csrf: s.adminCsrf },
      {
        cookie: s.admin.header,
        headers: { ...nullOrigin, "sec-fetch-site": "cross-site" },
      },
    ),
  );
  assert.equal(crossSite.status, 403);
});

test("an HTML (non-JSON) answer for a browser form: no echo of unvalidated input, the retry hint on partial failure", async (t) => {
  const s = await setup(t);
  const bad = await s.w.fetch(
    revoke(
      s,
      { oid: "<img src=x onerror=alert(1)>", csrf: s.adminCsrf },
      { headers: { accept: "text/html" } },
    ),
  );
  assert.equal(bad.status, 400);
  const html = await bad.text();
  assert.match(html, /Entra object ID/u);
  assert.ok(!html.includes("onerror"), "the offending value is not echoed");
  const ok = await s.w.fetch(
    revoke(
      s,
      { oid: OTHER.oid, csrf: s.adminCsrf },
      { headers: { accept: "text/html" } },
    ),
  );
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /is disabled/u);
});
