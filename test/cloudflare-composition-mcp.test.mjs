// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The MCP endpoint over the real composition: the grant check against the
 * grants index and the principal store, scope denial before any work, plan /
 * apply bound to the grant, attribution in the journal and the audit trail, and
 * the kill switch cutting the very next call.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALICE,
  BOB,
  composedWorld,
  keyOf,
  readAll,
} from "./cloudflare-composition-support.mjs";

const MODERN_HEADERS = { "mcp-protocol-version": "2026-07-28" };
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function listTools(world, grant) {
  const response = await world.mcp(
    grant,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: META },
    },
    { headers: { ...MODERN_HEADERS, "mcp-method": "tools/list" } },
  );
  return readAll(response);
}

async function toolJson(response) {
  const body = await readAll(response);
  return {
    ...body,
    json: body.text === "" ? undefined : JSON.parse(body.text),
  };
}

async function mcpWorld() {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  return world;
}

test("tools/list answers for a live grant; a read tool reaches the provider through the guard", async () => {
  const world = await mcpWorld();
  const grant = await world.grant(ALICE, "g-read", ["hq:read"]);
  const listed = await listTools(world, grant);
  assert.equal(listed.status, 200);
  const names = JSON.parse(listed.text).result.tools.map((tool) => tool.name);
  assert.ok(names.includes("hosting_sites_list"));
  assert.ok(names.includes("hosting_environment_push_plan"));

  const read = await toolJson(
    await world.callTool(grant, "hosting_sites_list", {
      profile: "kinsta-main",
    }),
  );
  assert.equal(read.status, 200);
  assert.match(read.text, /Acme/u);
  assert.deepEqual(world.kinsta.state.unexpected, []);
});

test("a tool whose scope the grant lacks is denied before anything happens, and audited", async () => {
  const world = await mcpWorld();
  const grant = await world.grant(ALICE, "g-read", ["hq:read"]);
  const before = world.kinsta.state.requests.length;
  const denied = await world.callTool(grant, "hosting_environment_push_plan", {
    route: "acme-stg-to-live",
  });
  assert.equal(denied.status, 403);
  assert.match(
    denied.headers.get("www-authenticate") ?? "",
    /insufficient_scope/u,
  );
  await denied.text();
  assert.equal(world.kinsta.state.requests.length, before, "no provider call");
  assert.equal(world.rows("SELECT COUNT(*) AS n FROM confirmations")[0].n, 0);
  const audit = world.rows(
    "SELECT actor_key, channel, subject, detail_json FROM audit WHERE kind = 'mcp.tool_call'",
  );
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_key, keyOf(ALICE));
  assert.equal(audit[0].channel, "mcp");
  assert.equal(audit[0].subject, "hosting_environment_push_plan");
  assert.match(audit[0].detail_json, /denied_scope/u);
});

test("successful reads are counted into a summary row, not audited one by one", async () => {
  const world = await mcpWorld();
  const grant = await world.grant(ALICE, "g-read", ["hq:read"]);
  for (let id = 1; id <= 3; id += 1) {
    const response = await world.callTool(
      grant,
      "hosting_profiles_list",
      {},
      id,
    );
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(
    world.rows(
      "SELECT COUNT(*) AS n FROM audit WHERE kind = 'mcp.tool_call'",
    )[0].n,
    0,
  );
  world.composition.parts.flushAudit();
  const [summary] = world.rows(
    "SELECT detail_json FROM audit WHERE kind = 'mcp.read_summary'",
  );
  assert.match(summary.detail_json, /"count":3/u);
});

test("push over MCP: the plan is bound to the grant, the apply queues a job attributed to the MCP channel", async () => {
  const world = await mcpWorld();
  const saved = await readAll(
    await world.dashboard("/_dashboard/pushes/save", {
      signals: {
        pushForm: {
          name: "acme-stg-to-live",
          hostingProfile: "kinsta-main",
          siteId: "site-1",
          siteLabel: "Acme",
          sourceEnvId: "env-stg",
          sourceEnvName: "Staging",
          targetEnvId: "env-live",
          targetEnvName: "Live",
          pushDb: true,
          pushFiles: true,
          searchReplace: false,
        },
      },
    }),
  );
  assert.equal(saved.status, 200);
  const grant = await world.grant(ALICE, "g-push", ["hq:read", "hq:push"]);
  const planned = await toolJson(
    await world.callTool(grant, "hosting_environment_push_plan", {
      route: "acme-stg-to-live",
    }),
  );
  assert.equal(planned.status, 200, planned.text);
  const plan = JSON.parse(planned.json.result.content[0].text);
  assert.ok(plan.confirmationId);
  const [row] = world.rows(
    "SELECT kind, grant_id, client_id FROM confirmations",
  );
  assert.equal(row.grant_id, "g-push");
  assert.equal(row.client_id, "client-1");
  assert.equal(world.kinsta.state.mutations.length, 0);

  // A different grant of the same user cannot use it.
  const other = await world.grant(ALICE, "g-push-2", ["hq:read", "hq:push"]);
  const refused = await toolJson(
    await world.callTool(other, "hosting_environment_push_apply", {
      confirmationId: plan.confirmationId,
    }),
  );
  assert.equal(
    world.rows("SELECT COUNT(*) AS n FROM jobs")[0].n,
    0,
    refused.text,
  );

  const fresh = await toolJson(
    await world.callTool(grant, "hosting_environment_push_plan", {
      route: "acme-stg-to-live",
    }),
  );
  const freshPlan = JSON.parse(fresh.json.result.content[0].text);
  const applied = await toolJson(
    await world.callTool(grant, "hosting_environment_push_apply", {
      confirmationId: freshPlan.confirmationId,
    }),
  );
  assert.equal(applied.status, 200, applied.text);
  assert.deepEqual(world.rows("SELECT status, channel, grant_id FROM jobs"), [
    { status: "queued", channel: "mcp", grant_id: "g-push" },
  ]);
  await world.alarm();
  assert.equal(
    world.kinsta.state.mutations.filter((line) => line.startsWith("PUT "))
      .length,
    1,
  );
  // The journal says the MCP channel sent it, on behalf of Alice.
  const history = world.rows("SELECT channel, actor_oid FROM history");
  assert.ok(history.length >= 1);
  for (const entry of history) {
    assert.equal(entry.channel, "mcp");
    assert.equal(entry.actor_oid, ALICE.oid);
  }
});

test("a provider action over MCP (cache clear) is journalled on the MCP channel, not the dashboard's", async () => {
  const world = await mcpWorld();
  const grant = await world.grant(ALICE, "g-backup", ["hq:read", "hq:backup"]);
  const response = await toolJson(
    await world.callTool(grant, "hosting_cache_clear", {
      profile: "kinsta-main",
      siteId: "site-1",
      environmentId: "env-live",
      cache: "site",
    }),
  );
  assert.equal(response.status, 200, response.text);
  const history = world.rows("SELECT channel, actor_oid, action FROM history");
  assert.ok(history.length >= 1, "the decorated factory journalled the action");
  assert.equal(history[0].channel, "mcp");
  assert.equal(history[0].actor_oid, ALICE.oid);
});

test("the kill switch cuts the very next MCP call, for every request kind", async () => {
  const world = await mcpWorld();
  const grant = await world.grant(ALICE, "g-read", ["hq:read"]);
  assert.equal((await listTools(world, grant)).status, 200);
  const bob = await world.grant(BOB, "g-bob", ["hq:read"]);
  assert.equal((await listTools(world, bob)).status, 200);

  const report = await world.workspace.killPrincipal({
    principalKey: keyOf(ALICE),
    by: "system",
  });
  assert.deepEqual(report.grantIds, ["g-read"]);
  for (const result of [
    await listTools(world, grant),
    await readAll(await world.callTool(grant, "hosting_profiles_list", {})),
  ]) {
    assert.equal(result.status, 401);
  }
  assert.equal(
    (await listTools(world, bob)).status,
    200,
    "other users are untouched",
  );

  // Re-enabling does not resurrect the old grant (it predates the revocation).
  await world.workspace.enablePrincipal({
    principalKey: keyOf(ALICE),
    by: "system",
  });
  assert.equal((await listTools(world, grant)).status, 401);
});

test("an expired grant is dead even though the library token might still be valid", async () => {
  const world = await mcpWorld();
  const grant = await world.grant(ALICE, "g-short", ["hq:read"], {
    expiresAt: world.clock.now() + 60_000,
  });
  assert.equal((await listTools(world, grant)).status, 200);
  world.clock.advance(61_000);
  assert.equal((await listTools(world, grant)).status, 401);
});
