// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Workspace core on its own (no Worker pipeline in front of it): boot and
 * boot failure, actor-header verification, the dashboard and MCP channels, the
 * session / grant / kill-switch RPC, and the audit trail. Real stores over
 * `node:sqlite`, real migrations, the real key ring.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  actorHeaders,
  csrfTokenFor,
  newSessionId,
  sessionIdDigest,
} from "../dist/cloudflare/auth/index.js";
import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { core as coreMigration } from "../dist/cloudflare/do/migrations/001-core.js";
import { runtime as runtimeMigration } from "../dist/cloudflare/do/migrations/002-runtime.js";
import { worker as workerMigration } from "../dist/cloudflare/do/migrations/004-worker.js";
import {
  bootWorkspace,
  workspaceMigrations,
} from "../dist/cloudflare/workspace-core.js";
import {
  PUBLIC_ORIGIN,
  createWorld,
  fakeApp,
  fakeStorage,
  workspaceEnv,
} from "./cloudflare-worker-support.mjs";
import { SESSION_SIGNING_KEY, createClock } from "./helpers/mock-entra.mjs";

const TID = "11111111-2222-4333-8444-555555555555";
const ALICE = {
  tid: TID,
  oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  upn: "alice@s-fx.com",
  name: "Alice",
};
const BOB = {
  tid: TID,
  oid: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
  upn: "bob@s-fx.com",
  name: "Bob",
};
const keyOf = (identity) => `${identity.tid}:${identity.oid}`;
const GRANT_CREATED = Date.UTC(2026, 10, 27, 12, 0, 0);

function rows(world, query, ...bindings) {
  return world.sql.exec(query, ...bindings).toArray();
}

async function sessionRequest(world, sid, path = "/providers", init = {}) {
  const headers = await actorHeaders(
    { channel: "session", sid },
    world.clock.now(),
    world.config.sessionKey,
  );
  return new Request(`${PUBLIC_ORIGIN}${path}`, {
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });
}

async function mcpRequest(world, actor, path = "/mcp", init = {}) {
  const headers = await actorHeaders(
    { channel: "mcp", ...actor },
    world.clock.now(),
    world.config.sessionKey,
  );
  return new Request(`${PUBLIC_ORIGIN}${path}`, {
    method: "POST",
    body: "{}",
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });
}

async function newSession(world, identity = ALICE, extra = {}) {
  const sid = newSessionId();
  const result = await world.stub.createSession({
    sid,
    identity: { ...identity, loginHint: "hint-1", roles: [] },
    silent: false,
    ...extra,
  });
  assert.equal(result.ok, true);
  return sid;
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                        */
/* -------------------------------------------------------------------------- */

test("boot runs migrations 1 to 4, pins the workspace id and wires the services seam", async () => {
  const world = await createWorld();
  const applied = rows(
    world,
    "SELECT id, name FROM _sql_schema_migrations ORDER BY id",
  );
  // Id 3 belongs to the jobs package (a real migration or this package's
  // placeholder, see the workspaceMigrations test): only its presence is pinned.
  assert.deepEqual(
    applied.map((row) => row.id),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    applied.filter((row) => row.id !== 3).map((row) => row.name),
    ["core", "runtime", "worker"],
  );
  assert.deepEqual(
    rows(world, "SELECT value FROM meta WHERE key = 'workspace_id'"),
    [{ value: "s-fx" }],
  );
  const deps = world.app.serviceDeps;
  assert.equal(deps.workspaceId, "s-fx");
  assert.equal(
    deps.keyRing.currentVersion,
    1,
    "the key ring was loaded from MASTER_KEY_V1",
  );
  for (const name of [
    "sql",
    "core",
    "runtime",
    "now",
    "random",
    "log",
    "wake",
  ]) {
    assert.ok(deps[name] !== undefined, name);
  }
  assert.equal(
    world.app.engine.orphanCalls,
    1,
    "engine.interruptOrphans() ran once at boot",
  );
});

test("a later master key becomes the current key without disturbing the earlier one", async () => {
  const key2 = Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 3 + 1) % 256),
  ).toString("base64");
  const world = await createWorld({ env: { MASTER_KEY_V2: key2 } });
  assert.equal(world.app.serviceDeps.keyRing.currentVersion, 2);
  assert.deepEqual([...world.app.serviceDeps.keyRing.versions], [1, 2]);
});

test("workspaceMigrations keeps the ids gapless whatever the registry holds", () => {
  const ids = (list) => list.map((migration) => migration.id);
  assert.deepEqual(
    ids(workspaceMigrations([coreMigration, runtimeMigration])),
    [1, 2, 3, 4],
  );
  assert.equal(
    workspaceMigrations([coreMigration, runtimeMigration])[2].name,
    "reserved-3",
  );
  const jobs = { id: 3, name: "jobs", up: () => undefined };
  assert.deepEqual(
    workspaceMigrations([coreMigration, runtimeMigration, jobs]).map(
      (m) => m.name,
    ),
    ["core", "runtime", "jobs", "worker"],
  );
  const registered = [coreMigration, runtimeMigration, jobs, workerMigration];
  assert.deepEqual(
    workspaceMigrations(registered),
    registered,
    "already registered upstream: untouched",
  );
});

test("booting again over the same database applies nothing and interrupts the dead instance's running jobs", async () => {
  const world = await createWorld();
  const { jobs } = world.workspace.stores.runtime;
  const queued = jobs.enqueue({
    kind: "push",
    profile: "kinsta-main",
    targetEnvId: "env-live",
    actor: { ...ALICE, channel: "dashboard" },
    input: { target: "env-live" },
  });
  assert.equal(queued.ok, true);
  assert.ok(jobs.claim(queued.job.id));

  const app = fakeApp();
  const second = await bootWorkspace({
    storage: world.storage,
    env: workspaceEnv(),
    now: world.clock.now,
    ownerToken: "test-owner-2",
    createServices: app.createServices,
  });
  assert.ok(second);
  assert.equal(app.engine.orphanCalls, 1);
  assert.equal(
    jobs.get(queued.job.id).status,
    "needs_verification",
    "a running job of a dead instance is never replayed",
  );
  assert.equal(rows(world, "SELECT id FROM _sql_schema_migrations").length, 4);
});

test("a boot failure answers 503 and refuses every RPC, without echoing a setting or a key", async () => {
  const sentinelKey = "not-base64-SENTINEL-KEY!!";
  const cases = [
    ["no master key", { MASTER_KEY_V1: undefined }, /key_ring_empty/u],
    [
      "malformed master key",
      { MASTER_KEY_V1: sentinelKey },
      /key_ring_invalid/u,
    ],
    [
      "no session signing key",
      { SESSION_SIGNING_KEY: undefined },
      /SESSION_SIGNING_KEY/u,
    ],
  ];
  for (const [label, env, expected] of cases) {
    const logs = [];
    const clock = createClock();
    const handle = await bootWorkspace({
      storage: fakeStorage(clock),
      env: workspaceEnv(env),
      now: clock.now,
      log: (event) => logs.push(event),
    });
    const response = await handle.fetch(
      new Request(`${PUBLIC_ORIGIN}/providers`),
    );
    assert.equal(response.status, 503, label);
    assert.equal((await response.json()).code, "service_unavailable", label);
    await assert.rejects(
      handle.createSession({
        sid: newSessionId(),
        identity: ALICE,
        silent: false,
      }),
      /workspace_unavailable/u,
      label,
    );
    await assert.rejects(
      handle.killPrincipal({ principalKey: keyOf(ALICE), by: "system" }),
      /workspace_unavailable/u,
      label,
    );
    assert.equal(
      await handle.isGrantActive({ grantId: "g", principalKey: keyOf(ALICE) }),
      false,
      "fails closed",
    );
    await handle.alarm();
    const serialised = JSON.stringify(logs);
    assert.match(serialised, expected, label);
    assert.ok(!serialised.includes(sentinelKey), `${label}: key value logged`);
    assert.ok(
      !serialised.includes(MASTER_KEY_SAMPLE),
      `${label}: key value logged`,
    );
    assert.ok(
      !serialised.includes(SESSION_SIGNING_KEY),
      `${label}: signing key logged`,
    );
  }
});

const MASTER_KEY_SAMPLE = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 11 + 5) % 256),
).toString("base64");

test("a database that belongs to another workspace is refused at boot", async () => {
  const sql = createNodeSqliteStore();
  const clock = createClock();
  const first = await bootWorkspace({
    storage: fakeStorage(clock, sql),
    env: workspaceEnv(),
    now: clock.now,
    workspaceId: "other",
  });
  assert.ok(first);
  const logs = [];
  const second = await bootWorkspace({
    storage: fakeStorage(clock, sql),
    env: workspaceEnv(),
    now: clock.now,
    log: (event) => logs.push(event),
  });
  const response = await second.fetch(new Request(`${PUBLIC_ORIGIN}/`));
  assert.equal(response.status, 503);
  assert.equal(logs[0].event, "workspace.boot_failed");
});

test("the default services answer 503 service_unavailable and run nothing", async () => {
  const world = await createWorld({ noServices: true });
  const sid = await newSession(world);
  const dashboard = await world.workspace.fetch(
    await sessionRequest(world, sid),
  );
  assert.equal(dashboard.status, 503);
  assert.equal((await dashboard.json()).code, "service_unavailable");
  assert.equal(
    await world.stub.registerGrant(grantInput(ALICE, "g1")).then((r) => r.ok),
    true,
  );
  const mcp = await world.workspace.fetch(
    await mcpRequest(world, {
      oid: ALICE.oid,
      tid: TID,
      clientId: "client-1",
      grantId: "g1",
      scopes: ["hq:read"],
    }),
  );
  assert.equal(mcp.status, 503);
  await world.workspace.alarm();
});

/* -------------------------------------------------------------------------- */
/* Actor verification                                                          */
/* -------------------------------------------------------------------------- */

test("the Durable Object rejects a missing, forged, stale, future or tampered actor with 401", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  const good = await actorHeaders(
    { channel: "session", sid },
    world.clock.now(),
    world.config.sessionKey,
  );
  const attempt = async (headers, label) => {
    const response = await world.workspace.fetch(
      new Request(`${PUBLIC_ORIGIN}/providers`, { headers }),
    );
    assert.equal(response.status, 401, label);
    const body = await response.json();
    assert.equal(body.code, "actor_rejected", label);
    assert.equal(JSON.stringify(body).includes(sid), false, label);
    // The only internal header is the verdict tag the Worker consumes and strips.
    assert.deepEqual(
      [...response.headers.keys()].filter((name) => name.startsWith("x-hq-")),
      ["x-hq-auth-verdict"],
      label,
    );
    assert.equal(
      response.headers.get("x-hq-auth-verdict"),
      "actor_rejected",
      label,
    );
  };

  await attempt({}, "no headers");
  await attempt({ "x-hq-actor": good["x-hq-actor"] }, "payload only");
  await attempt(
    { ...good, "x-hq-actor-sig": "A".repeat(43) },
    "forged signature",
  );
  await attempt({ ...good, "x-hq-actor-sig": "!" }, "malformed signature");
  const otherSid = newSessionId();
  const swapped = await actorHeaders(
    { channel: "session", sid: otherSid },
    world.clock.now(),
    world.config.sessionKey,
  );
  await attempt(
    { ...good, "x-hq-actor": swapped["x-hq-actor"] },
    "payload swapped under a valid signature",
  );
  await attempt(
    { ...good, "x-hq-actor-ts": String(world.clock.now() + 1) },
    "timestamp changed",
  );
  const wrongKey = await actorHeaders(
    { channel: "session", sid },
    world.clock.now(),
    new Uint8Array(32).fill(9),
  );
  await attempt(wrongKey, "signed with another key");
  const future = await actorHeaders(
    { channel: "session", sid },
    world.clock.now() + 10_000,
    world.config.sessionKey,
  );
  await attempt(future, "stamped in the future");
  const stale = await actorHeaders(
    { channel: "session", sid },
    world.clock.now() - 61_000,
    world.config.sessionKey,
  );
  await attempt(stale, "stale by 61 s");

  const ok = await world.workspace.fetch(
    new Request(`${PUBLIC_ORIGIN}/providers`, { headers: good }),
  );
  assert.equal(ok.status, 200, "the genuine header set is served");
});

test("a captured actor header set can be replayed only inside its 60 second window", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  const captured = await actorHeaders(
    { channel: "session", sid },
    world.clock.now(),
    world.config.sessionKey,
  );
  const replay = () =>
    world.workspace.fetch(
      new Request(`${PUBLIC_ORIGIN}/providers`, { headers: captured }),
    );
  assert.equal((await replay()).status, 200);
  world.clock.advance(59_000);
  assert.equal(
    (await replay()).status,
    200,
    "inside the window (bounded by design, see DESIGN section 3)",
  );
  world.clock.advance(2_000);
  assert.equal((await replay()).status, 401, "outside the window");
});

test("the handlers never see a cookie, an Authorization header or an x-hq header, even from a direct call", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  await world.workspace.fetch(
    await sessionRequest(world, sid, "/providers", {
      headers: {
        cookie: "a=b",
        authorization: "Bearer t",
        "x-hq-extra": "1",
        "x-keep": "1",
      },
    }),
  );
  const [call] = world.app.dashboardCalls;
  assert.equal(call.headers.cookie, undefined);
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.headers["x-hq-actor"], undefined);
  assert.equal(call.headers["x-hq-extra"], undefined);
  assert.equal(call.headers["x-keep"], "1");
});

test("an application response cannot forge a verdict header; a thrown handler is a generic 500", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  world.app.dashboard = () =>
    new Response("ok", {
      headers: {
        "x-hq-auth-verdict": "principal_disabled",
        "x-hq-login-hint": "h",
        "x-ok": "1",
      },
    });
  const forged = await world.workspace.fetch(await sessionRequest(world, sid));
  assert.equal(forged.status, 200);
  assert.equal(forged.headers.get("x-hq-auth-verdict"), null);
  assert.equal(forged.headers.get("x-hq-login-hint"), null);
  assert.equal(forged.headers.get("x-ok"), "1");

  world.app.dashboard = () => {
    throw new Error("internal detail SENTINEL");
  };
  const failure = await world.workspace.fetch(await sessionRequest(world, sid));
  assert.equal(failure.status, 500);
  const text = await failure.text();
  assert.ok(!text.includes("SENTINEL"));
  assert.match(text, /correlationId/u);
  assert.ok(!JSON.stringify(world.logs).includes("SENTINEL"));
});

test("the dashboard context carries the verified actor, the session CSRF token and the request signal", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  await world.workspace.fetch(await sessionRequest(world, sid));
  const [call] = world.app.dashboardCalls;
  assert.deepEqual(call.context.actor, {
    oid: ALICE.oid,
    tid: TID,
    channel: "dashboard",
    upn: "alice@s-fx.com",
    name: "Alice",
  });
  assert.equal(
    call.context.csrfToken,
    await csrfTokenFor(sid, world.config.sessionKey),
  );
  assert.ok(call.context.signal instanceof AbortSignal);
});

test("channels are not interchangeable: a session cannot reach /mcp and an MCP actor cannot reach the dashboard", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  await world.stub.registerGrant(grantInput(ALICE, "g1"));
  const toMcp = await world.workspace.fetch(
    await sessionRequest(world, sid, "/mcp", { method: "POST", body: "{}" }),
  );
  assert.equal(toMcp.status, 403);
  assert.equal((await toMcp.json()).code, "wrong_channel");
  const actor = {
    oid: ALICE.oid,
    tid: TID,
    clientId: "client-1",
    grantId: "g1",
    scopes: ["hq:read"],
  };
  const toDashboard = await world.workspace.fetch(
    await mcpRequest(world, actor, "/providers", {
      method: "GET",
      body: undefined,
    }),
  );
  assert.equal(toDashboard.status, 403);
  assert.equal(world.app.dashboardCalls.length, 0);
  assert.equal(world.app.mcpCalls.length, 0);
});

/* -------------------------------------------------------------------------- */
/* Session RPC                                                                 */
/* -------------------------------------------------------------------------- */

test("createSession validates its input and destroySession reports the stored login hint", async () => {
  const world = await createWorld();
  await assert.rejects(
    world.stub.createSession({ sid: "short", identity: ALICE, silent: false }),
    /session id/u,
  );
  await assert.rejects(
    world.stub.createSession({
      sid: newSessionId(),
      identity: { tid: "a:b", oid: "x" },
      silent: false,
    }),
    /tenant id and object id/u,
  );

  const sid = newSessionId();
  const created = await world.stub.createSession({
    sid,
    identity: { ...ALICE, loginHint: "the-hint" },
    silent: false,
  });
  assert.equal(created.ok, true);
  assert.equal(created.sid, sid);
  assert.ok(created.expiresAt > world.clock.now());
  assert.deepEqual(await world.stub.destroySession(sid), {
    loginHint: "the-hint",
  });
  assert.deepEqual(
    await world.stub.destroySession(sid),
    {},
    "idempotent: the row is still there but the hint is gone",
  );
  assert.equal(
    await world.stub.destroySession(newSessionId()),
    undefined,
    "unknown session",
  );
  assert.equal(
    await world.stub.destroySession("not-a-sid"),
    undefined,
    "malformed id is not an error",
  );

  const noHint = newSessionId();
  await world.stub.createSession({
    sid: noHint,
    identity: ALICE,
    silent: false,
  });
  assert.deepEqual(await world.stub.destroySession(noHint), {});

  const bad = newSessionId();
  await world.stub.createSession({
    sid: bad,
    identity: { ...ALICE, loginHint: "has space" },
    silent: false,
  });
  assert.equal(
    rows(world, "SELECT 1 FROM session_hints").length,
    0,
    "a malformed hint is dropped, not stored",
  );
});

test("silent createSession with a live previous session extends it; without one it is a new interactive session", async () => {
  const world = await createWorld();
  const first = await newSession(world);
  const [before] = rows(world, "SELECT expires_at FROM sessions");
  world.clock.advance(61 * 60_000);
  const renewed = await world.stub.createSession({
    sid: newSessionId(),
    identity: ALICE,
    silent: true,
    previousSid: first,
  });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.sid, first);
  assert.equal(renewed.expiresAt, before.expires_at);

  // A previous session that is gone (or never existed) cannot be extended.
  const created = await world.stub.createSession({
    sid: newSessionId(),
    identity: ALICE,
    silent: true,
    previousSid: newSessionId(),
  });
  assert.equal(created.ok, true);
  assert.notEqual(created.sid, first);
  assert.equal(created.expiresAt, world.clock.now() + 10 * 60 * 60_000);
});

/* -------------------------------------------------------------------------- */
/* Grants and the MCP channel                                                  */
/* -------------------------------------------------------------------------- */

function grantInput(identity, grantId, extra = {}) {
  return {
    identity,
    grantId,
    clientId: "client-1",
    scopes: ["hq:read", "hq:push"],
    createdAt: GRANT_CREATED,
    ...extra,
  };
}

test("registerGrant, isGrantActive and removeGrant", async () => {
  const world = await createWorld();
  assert.deepEqual(await world.stub.registerGrant(grantInput(ALICE, "g1")), {
    ok: true,
  });
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g1",
      principalKey: keyOf(ALICE),
    }),
    true,
  );
  assert.equal(
    await world.stub.isGrantActive({ grantId: "g1", principalKey: keyOf(BOB) }),
    false,
    "another principal's key",
  );
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "nope",
      principalKey: keyOf(ALICE),
    }),
    false,
    "unknown grant",
  );
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g1",
      principalKey: keyOf(ALICE).toUpperCase(),
    }),
    true,
    "the key is normalised",
  );

  assert.deepEqual(await world.stub.registerGrant(grantInput(BOB, "g1")), {
    ok: false,
    reason: "grant_id_conflict",
  });

  await assert.rejects(
    world.stub.registerGrant(
      grantInput(ALICE, "g2", { createdAt: 1_764_000_000 }),
    ),
    /milliseconds/u,
  );

  assert.deepEqual(
    await world.stub.registerGrant(
      grantInput(ALICE, "g3", { expiresAt: GRANT_CREATED + 60_000 }),
    ),
    { ok: true },
  );
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g3",
      principalKey: keyOf(ALICE),
    }),
    true,
  );
  world.clock.advance(61_000);
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g3",
      principalKey: keyOf(ALICE),
    }),
    false,
    "expired",
  );

  await world.stub.removeGrant("g1");
  await world.stub.removeGrant("g1");
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g1",
      principalKey: keyOf(ALICE),
    }),
    false,
  );
  const kinds = rows(world, "SELECT kind FROM audit ORDER BY id").map(
    (row) => row.kind,
  );
  assert.deepEqual(kinds, [
    "grant.registered",
    "grant.refused",
    "grant.registered",
    "grant.removed",
  ]);
});

test("the MCP channel checks the grant on EVERY request, and the kill switch cuts it at once", async () => {
  const world = await createWorld();
  await world.stub.registerGrant(grantInput(ALICE, "g1"));
  const actor = {
    oid: ALICE.oid,
    tid: TID,
    upn: "alice@s-fx.com",
    clientId: "client-1",
    grantId: "g1",
    scopes: ["hq:read"],
  };

  const ok = await world.workspace.fetch(await mcpRequest(world, actor));
  assert.equal(ok.status, 200);
  const [call] = world.app.mcpCalls;
  assert.deepEqual(call.context.actor, {
    ...actor,
    channel: "mcp",
    scopes: ["hq:read"],
  });
  assert.ok(call.context.signal instanceof AbortSignal);
  assert.equal(call.headers["x-hq-actor"], undefined);

  const report = await world.stub.killPrincipal({
    principalKey: keyOf(ALICE),
    by: "system",
    reason: "offboarded",
  });
  assert.deepEqual(report.grantIds, ["g1"]);
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g1",
      principalKey: keyOf(ALICE),
    }),
    false,
  );
  const cut = await world.workspace.fetch(await mcpRequest(world, actor));
  assert.equal(cut.status, 401);
  assert.equal((await cut.json()).code, "grant_inactive");
  assert.equal(
    cut.headers.get("www-authenticate"),
    'Bearer error="invalid_token"',
  );
  assert.equal(world.app.mcpCalls.length, 1);

  // The caller revokes in the OAuth library, then removes the index entry.
  await world.stub.removeGrant("g1");
  // Re-enabled: the old grant stays dead, a new one is registered after the cut-off.
  await world.stub.enablePrincipal({
    principalKey: keyOf(ALICE),
    by: "system",
  });
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g1",
      principalKey: keyOf(ALICE),
    }),
    false,
  );
  world.clock.advance(1_000);
  assert.deepEqual(
    await world.stub.registerGrant(
      grantInput(ALICE, "g9", { createdAt: world.clock.now() }),
    ),
    { ok: true },
  );
  assert.equal(
    await world.stub.isGrantActive({
      grantId: "g9",
      principalKey: keyOf(ALICE),
    }),
    true,
  );
});

test("an MCP actor that does not match its grant is refused", async () => {
  const world = await createWorld();
  await world.stub.registerGrant(grantInput(ALICE, "g1"));
  const base = {
    oid: ALICE.oid,
    tid: TID,
    clientId: "client-1",
    grantId: "g1",
    scopes: ["hq:read"],
  };
  const refused = [
    ["another client", { ...base, clientId: "client-2" }],
    [
      "a scope the grant never had",
      { ...base, scopes: ["hq:read", "hq:restore"] },
    ],
    ["another principal's grant", { ...base, oid: BOB.oid }],
    ["an unknown grant", { ...base, grantId: "gX" }],
  ];
  for (const [label, actor] of refused) {
    const response = await world.workspace.fetch(
      await mcpRequest(world, actor),
    );
    assert.equal(response.status, 401, label);
  }
  assert.equal(world.app.mcpCalls.length, 0);
  const ok = await world.workspace.fetch(
    await mcpRequest(world, { ...base, scopes: ["hq:read", "hq:push"] }),
  );
  assert.equal(ok.status, 200);
});

test("a disabled principal cannot register a grant", async () => {
  const world = await createWorld();
  await world.stub.killPrincipal({ principalKey: keyOf(ALICE), by: "system" });
  assert.deepEqual(await world.stub.registerGrant(grantInput(ALICE, "g1")), {
    ok: false,
    reason: "principal_disabled",
  });
});

test("killPrincipal reports counts, validates the key and writes one audit row", async () => {
  const world = await createWorld();
  await newSession(world);
  await world.stub.registerGrant(grantInput(ALICE, "g1"));
  const report = await world.stub.killPrincipal({
    principalKey: keyOf(ALICE).toUpperCase(),
    by: { ...BOB, channel: "dashboard" },
    reason: "left the company",
  });
  assert.deepEqual(report, {
    principalKey: keyOf(ALICE),
    sessionsRevoked: 1,
    confirmationsDeleted: 0,
    queuedJobsFailed: 0,
    grantIds: ["g1"],
  });
  const audit = rows(
    world,
    "SELECT actor_key, kind, subject FROM audit WHERE kind = 'principal.disabled'",
  );
  assert.deepEqual(audit, [
    {
      actor_key: keyOf(BOB),
      kind: "principal.disabled",
      subject: keyOf(ALICE),
    },
  ]);
  await assert.rejects(
    world.stub.killPrincipal({ principalKey: "not-a-key", by: "system" }),
    /principal key/u,
  );
  await assert.rejects(
    world.stub.enablePrincipal({ principalKey: "a:b:c", by: "system" }),
    /principal key/u,
  );
  assert.ok(
    !JSON.stringify(rows(world, "SELECT * FROM audit")).includes("sid"),
  );
});

test("session digests are never the raw id: the table holds only the hash", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  const dump = JSON.stringify(rows(world, "SELECT * FROM sessions"));
  assert.ok(!dump.includes(sid));
  assert.ok(dump.includes(await sessionIdDigest(sid)));
});
