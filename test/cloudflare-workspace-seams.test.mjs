// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The seams the composition root (`services.ts`) builds on, in the Workspace
 * core: the kill switch cancelling running jobs, the boot order of orphan
 * recovery, the request signal and the one request-actor context.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { actorHeaders, newSessionId } from "../dist/cloudflare/auth/index.js";
import { bootWorkspace } from "../dist/cloudflare/workspace-core.js";
import {
  PUBLIC_ORIGIN,
  createWorld,
  workspaceEnv,
} from "./cloudflare-worker-support.mjs";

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

const rows = (world, query, ...bindings) =>
  world.sql.exec(query, ...bindings).toArray();

async function newSession(world, identity = ALICE) {
  const sid = newSessionId();
  const result = await world.stub.createSession({
    sid,
    identity: { ...identity, loginHint: "hint-1", roles: [] },
    silent: false,
  });
  assert.equal(result.ok, true);
  return sid;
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

async function mcpRequest(world, actor, init = {}) {
  const headers = await actorHeaders(
    { channel: "mcp", ...actor },
    world.clock.now(),
    world.config.sessionKey,
  );
  return new Request(`${PUBLIC_ORIGIN}/mcp`, {
    method: "POST",
    body: "{}",
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });
}

test("killPrincipal disables FIRST, then tells the engine to cancel the principal's running jobs", async () => {
  const world = await createWorld();
  world.app.engine.cancelResult = ["job-a", "job-b"];
  const report = await world.stub.killPrincipal({
    principalKey: keyOf(ALICE),
    by: { ...BOB, channel: "dashboard" },
  });
  assert.equal(report.runningJobsCancelled, 2);
  assert.deepEqual(world.app.engine.cancelCalls, [
    { principalKey: keyOf(ALICE), disabledAlready: true },
  ]);
  const cancelled = rows(
    world,
    "SELECT actor_key, subject FROM audit WHERE kind = 'principal.jobs_cancelled'",
  );
  assert.deepEqual(cancelled, [
    { actor_key: keyOf(BOB), subject: keyOf(ALICE) },
  ]);
});

test("an engine that throws never blocks the kill: the principal is already dead", async () => {
  const world = await createWorld({
    configure: ({ app }) => {
      const original = app.createServices;
      app.createServices = (deps) => {
        const services = original(deps);
        return {
          ...services,
          engine: {
            ...services.engine,
            cancelJobsFor: () => {
              throw new Error("engine broke");
            },
          },
        };
      };
    },
  });
  const report = await world.stub.killPrincipal({
    principalKey: keyOf(ALICE),
    by: "system",
  });
  assert.equal(report.runningJobsCancelled, 0);
  assert.ok(
    world.logs.some((entry) => entry.event === "workspace.cancel_jobs_failed"),
  );
  assert.notEqual(
    world.workspace.stores.runtime.principals.get(keyOf(ALICE)).disabledAt,
    null,
  );
});

test("an engine without cancelJobsFor is fine (the default engine runs nothing)", async () => {
  const world = await createWorld({ noServices: true });
  const report = await world.stub.killPrincipal({
    principalKey: keyOf(ALICE),
    by: "system",
  });
  assert.equal(report.runningJobsCancelled, 0);
});

test("boot audits the orphans it interrupts even when the engine does nothing", async () => {
  const world = await createWorld();
  const { jobs } = world.workspace.stores.runtime;
  const queued = jobs.enqueue({
    kind: "push",
    profile: "kinsta-main",
    targetEnvId: "env-live",
    actor: { ...ALICE, channel: "dashboard" },
    input: { target: "env-live" },
  });
  assert.ok(jobs.claim(queued.job.id));

  // A booting instance with the DEFAULT services (an engine that runs nothing).
  await bootWorkspace({
    storage: world.storage,
    env: workspaceEnv(),
    now: world.clock.now,
    ownerToken: "test-owner-2",
  });
  assert.equal(jobs.get(queued.job.id).status, "needs_verification");
  assert.deepEqual(
    rows(world, "SELECT subject FROM audit WHERE kind = 'job.interrupted'"),
    [{ subject: queued.job.id }],
    "interrupted exactly once and audited once",
  );
});

test("the request signal reaches both handlers: aborting the incoming request aborts the context signal", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  const controller = new AbortController();
  let seen;
  world.app.dashboard = (_request, context) => {
    seen = context.signal;
    return new Response("ok");
  };
  await world.workspace.fetch(
    await sessionRequest(world, sid, "/providers", {
      signal: controller.signal,
    }),
  );
  assert.equal(seen.aborted, false);
  controller.abort();
  assert.equal(seen.aborted, true, "the signal follows the original request");

  await world.stub.registerGrant({
    identity: ALICE,
    grantId: "g1",
    clientId: "client-1",
    scopes: ["hq:read"],
    createdAt: GRANT_CREATED,
  });
  const mcp = new AbortController();
  let mcpSeen;
  world.app.mcp = (_request, context) => {
    mcpSeen = context.signal;
    return Response.json({});
  };
  await world.workspace.fetch(
    await mcpRequest(
      world,
      {
        oid: ALICE.oid,
        tid: TID,
        clientId: "client-1",
        grantId: "g1",
        scopes: ["hq:read"],
      },
      { signal: mcp.signal },
    ),
  );
  assert.equal(mcpSeen.aborted, false);
  mcp.abort();
  assert.equal(mcpSeen.aborted, true);
});

test("one request-actor context: the services' currentActor, runAs and the core stores' getter agree, and an alarm has none", async () => {
  const world = await createWorld();
  const sid = await newSession(world);
  const deps = world.app.serviceDeps;
  let inside;
  let attributed;
  world.app.dashboard = async () => {
    inside = deps.currentActor();
    await deps.core.config.upsertHostingProfile("kinsta-main", {
      provider: "kinsta",
      credential: { type: "stored", id: "a".repeat(64) },
      companyId: "c1",
    });
    attributed = rows(
      world,
      "SELECT created_by FROM hosting_profiles WHERE name = 'kinsta-main'",
    );
    return new Response("ok");
  };
  await world.workspace.fetch(await sessionRequest(world, sid));
  assert.equal(inside?.oid, ALICE.oid);
  assert.equal(inside?.channel, "dashboard");
  assert.equal(attributed[0]?.created_by, ALICE.oid);
  assert.equal(deps.currentActor(), undefined, "no actor outside a request");

  const viaRunAs = await deps.runAs(
    { oid: BOB.oid, tid: TID, channel: "mcp" },
    () => Promise.resolve(deps.currentActor()?.oid),
  );
  assert.equal(viaRunAs, BOB.oid);
  // And an alarm, which has no request, sees no actor at all.
  let alarmActor = "unset";
  world.app.engine.runAlarmImpl = () => {
    alarmActor = deps.currentActor();
    return Promise.resolve();
  };
  await world.workspace.alarm();
  assert.equal(alarmActor, undefined);
});

test("the services receive env, waitUntil, wake and the actor helpers", async () => {
  const kept = [];
  const world = await createWorld();
  const deps = world.app.serviceDeps;
  assert.equal(typeof deps.waitUntil, "function");
  assert.equal(deps.env.PUBLIC_ORIGIN, PUBLIC_ORIGIN);
  assert.equal(typeof deps.currentActor, "function");
  assert.equal(typeof deps.runAs, "function");
  // A custom waitUntil is the shell's to supply (ctx.waitUntil in production).
  const second = await bootWorkspace({
    storage: world.storage,
    env: workspaceEnv(),
    now: world.clock.now,
    ownerToken: "test-owner-3",
    waitUntil: (work) => kept.push(work),
    createServices: (services) => {
      services.waitUntil(Promise.resolve());
      return world.app.createServices(services);
    },
  });
  assert.ok(second);
  assert.equal(kept.length, 1);
});
