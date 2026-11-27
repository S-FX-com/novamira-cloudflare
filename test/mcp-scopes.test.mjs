// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BASELINE_SCOPE,
  HQ_SCOPES,
  SCOPE_DESCRIPTIONS,
  effectiveRequestedScopes,
  grantedScopes,
  isHqScope,
  normalizeHqScopes,
} from "../dist/mcp/scopes.js";
import { assertToolDefinitions, listTools } from "../dist/mcp/tool-registry.js";
import { createToolRegistry } from "../dist/mcp/tools/index.js";
import {
  actorWith,
  legacyRequest,
  makeHandler,
  modernRequest,
  send,
  toolPayload,
} from "./mcp-support.mjs";

/** The documented matrix (also the table in src/mcp/tools/index.ts). */
const MATRIX = {
  hosting_history_list: "hq:read",
  hosting_profiles_list: "hq:read",
  hosting_provider_validate: "hq:read",
  hosting_capabilities_get: "hq:read",
  hosting_sites_list: "hq:read",
  hosting_site_get: "hq:read",
  hosting_environments_list: "hq:read",
  hosting_operation_get: "hq:read",
  hosting_backups_list: "hq:read",
  hosting_inspection_options: "hq:read",
  hosting_push_routes_list: "hq:read",
  hosting_logs_get: "hq:read",
  hosting_activity_list: "hq:read",
  hosting_statistics_get: "hq:read",
  hosting_cache_clear: "hq:backup",
  hosting_backup_create: "hq:backup",
  hosting_environment_push_plan: "hq:push",
  hosting_environment_push_apply: "hq:push",
  hosting_backup_restore_plan: "hq:restore",
  hosting_backup_restore_apply: "hq:restore",
  hosting_novamira_setup: "hq:setup",
  hosting_job_get: "hq:read",
  hosting_jobs_list: "hq:read",
};

function subsets(values) {
  const result = [];
  for (let mask = 0; mask < 1 << values.length; mask += 1) {
    result.push(values.filter((_, index) => (mask & (1 << index)) !== 0));
  }
  return result;
}

function dependencies() {
  return makeHandler().dependencies;
}

test("the scope vocabulary is the five documented HQ scopes", () => {
  assert.deepEqual(
    [...HQ_SCOPES],
    ["hq:read", "hq:backup", "hq:setup", "hq:push", "hq:restore"],
  );
  assert.equal(BASELINE_SCOPE, "hq:read");
  for (const scope of HQ_SCOPES) {
    assert.equal(isHqScope(scope), true);
    assert.equal(SCOPE_DESCRIPTIONS[scope].scope, scope);
    assert.match(SCOPE_DESCRIPTIONS[scope].summary, /\S/u);
  }
  for (const other of [
    "offline_access",
    "openid",
    "hq:admin",
    "HQ:READ",
    "",
    undefined,
    7,
  ]) {
    assert.equal(isHqScope(other), false);
  }
  assert.equal(SCOPE_DESCRIPTIONS["hq:push"].impact, "overwrite");
  assert.equal(SCOPE_DESCRIPTIONS["hq:restore"].impact, "overwrite");
  assert.equal(SCOPE_DESCRIPTIONS["hq:read"].impact, "read");
});

test("every registered tool declares exactly one HQ scope and the registry equals the documented matrix", () => {
  const registry = createToolRegistry(dependencies());
  const actual = Object.fromEntries(
    registry.map((tool) => [tool.name, tool.scope]),
  );
  assert.deepEqual(actual, MATRIX);
  assert.equal(
    new Set(registry.map((tool) => tool.name)).size,
    registry.length,
  );
  for (const tool of registry) {
    assert.equal(typeof tool.scope, "string");
    assert.ok(isHqScope(tool.scope), tool.name);
  }
  // Each of the five scopes is used by at least one tool.
  for (const scope of HQ_SCOPES) {
    assert.ok(
      registry.some((tool) => tool.scope === scope),
      scope,
    );
  }
});

test("a registry with a tool that has no or an invalid scope does not build", () => {
  const registry = createToolRegistry(dependencies());
  const [first] = registry;
  const without = { ...first };
  delete without.scope;
  assert.throws(() => assertToolDefinitions([without]), /exactly one of/u);
  assert.throws(
    () => assertToolDefinitions([{ ...first, scope: "hq:admin" }]),
    /exactly one of/u,
  );
  assert.throws(
    () => assertToolDefinitions([{ ...first, scope: ["hq:read"] }]),
    /exactly one of/u,
  );
  assert.throws(
    () => assertToolDefinitions([first, first]),
    /registered twice/u,
  );
  assert.throws(
    () =>
      assertToolDefinitions([
        {
          ...first,
          annotations: { ...first.annotations, destructiveHint: true },
        },
      ]),
    /read-only and destructive/u,
  );
  const push = registry.find(
    (tool) => tool.name === "hosting_environment_push_apply",
  );
  assert.throws(
    () =>
      assertToolDefinitions([
        {
          ...push,
          annotations: {
            ...push.annotations,
            readOnlyHint: true,
            destructiveHint: false,
          },
        },
      ]),
    /only hq:read tools may be read-only/u,
  );
  assert.throws(
    () => assertToolDefinitions([{ ...first, name: "bad name" }]),
    /not a valid MCP name/u,
  );
});

test("provider mutations and job-queuing tools are unreachable with hq:read alone", async () => {
  const { handler, calls } = makeHandler();
  for (const name of [
    "hosting_cache_clear",
    "hosting_backup_create",
    "hosting_novamira_setup",
    "hosting_environment_push_plan",
    "hosting_environment_push_apply",
    "hosting_backup_restore_plan",
    "hosting_backup_restore_apply",
  ]) {
    const answer = await send(
      handler,
      modernRequest("tools/call", { name, arguments: {} }),
      actorWith(["hq:read"]),
    );
    assert.equal(answer.status, 403, name);
  }
  assert.deepEqual(calls, []);
});

test("every tool x every subset of scopes: allowed exactly when the subset holds the tool's scope", async () => {
  const { handler, calls, events } = makeHandler();
  const registry = createToolRegistry(dependencies());
  let allowed = 0;
  let denied = 0;
  for (const subset of subsets(HQ_SCOPES)) {
    for (const tool of registry) {
      calls.length = 0;
      events.length = 0;
      const answer = await send(
        handler,
        modernRequest("tools/call", { name: tool.name, arguments: {} }),
        actorWith(subset),
      );
      const label = `${tool.name} with [${subset.join(" ")}]`;
      if (subset.includes(tool.scope)) {
        allowed += 1;
        assert.equal(answer.status, 200, label);
        assert.ok(answer.json.result, label);
        assert.equal(events.at(-1).type, "tool_call", label);
        assert.notEqual(events.at(-1).outcome, "denied_scope", label);
      } else {
        denied += 1;
        assert.equal(answer.status, 403, label);
        assert.equal(answer.json.error, "insufficient_scope", label);
        const challenge = answer.response.headers.get("www-authenticate");
        assert.match(challenge, /^Bearer error="insufficient_scope"/u, label);
        assert.ok(
          challenge.includes(
            `scope="${[...new Set(["hq:read", tool.scope])].join(" ")}"`,
          ),
          label,
        );
        // Nothing happened: no grant lookup, no provider call, no ops call.
        assert.deepEqual(calls, [], label);
        assert.equal(events.at(-1).outcome, "denied_scope", label);
      }
    }
  }
  assert.equal(allowed + denied, 32 * registry.length);
  assert.ok(allowed > 0 && denied > 0);
});

test("the legacy era enforces the same scopes", async () => {
  const { handler, calls } = makeHandler();
  const registry = createToolRegistry(dependencies());
  for (const subset of [
    [],
    ["hq:read"],
    ["hq:push"],
    ["hq:read", "hq:backup", "hq:setup"],
    [...HQ_SCOPES],
  ]) {
    for (const tool of registry) {
      calls.length = 0;
      const answer = await send(
        handler,
        legacyRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool.name, arguments: {} },
        }),
        actorWith(subset),
      );
      if (subset.includes(tool.scope)) {
        assert.equal(answer.status, 200, `${tool.name} [${subset}]`);
      } else {
        assert.equal(answer.status, 403, `${tool.name} [${subset}]`);
        assert.deepEqual(calls, []);
      }
    }
  }
});

test("the scope check comes before argument validation and before the grant check", async () => {
  const { handler, calls } = makeHandler();
  const garbage = { bogus: "x".repeat(10_000), confirmationId: 7 };
  const denied = await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_environment_push_apply",
      arguments: garbage,
    }),
    actorWith(["hq:read", "hq:restore"]),
  );
  assert.equal(denied.status, 403);
  assert.deepEqual(calls, []);
  const allowed = await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_environment_push_apply",
      arguments: garbage,
    }),
    actorWith(["hq:push"]),
  );
  assert.equal(allowed.status, 200);
  assert.equal(toolPayload(allowed).code, "usage_error");
  // The grant lookup ran for the allowed call only.
  assert.deepEqual(calls, [{ isGrantActive: "grant-0123456789" }]);
});

test("scopes are independent: no scope implies another", async () => {
  const { handler } = makeHandler();
  // hq:restore and hq:push grant nothing else, not even reads.
  for (const scope of ["hq:backup", "hq:setup", "hq:push", "hq:restore"]) {
    const read = await send(
      handler,
      modernRequest("tools/call", {
        name: "hosting_profiles_list",
        arguments: {},
      }),
      actorWith([scope]),
    );
    assert.equal(read.status, 403, scope);
  }
});

test("annotations are accurate and consistent with the scopes", () => {
  const registry = createToolRegistry(dependencies());
  for (const tool of registry) {
    const { annotations } = tool;
    assert.equal(typeof annotations.readOnlyHint, "boolean", tool.name);
    if (annotations.readOnlyHint) {
      assert.equal(tool.scope, "hq:read", tool.name);
      assert.equal(annotations.destructiveHint, false, tool.name);
      assert.equal(annotations.idempotentHint, true, tool.name);
    } else {
      assert.notEqual(tool.name.endsWith("_list"), true, tool.name);
    }
  }
  const byName = Object.fromEntries(
    registry.map((tool) => [tool.name, tool.annotations]),
  );
  // Overwriting operations are destructive; maintenance and plans are not.
  for (const name of [
    "hosting_environment_push_apply",
    "hosting_backup_restore_apply",
    "hosting_novamira_setup",
  ]) {
    assert.equal(byName[name].destructiveHint, true, name);
    assert.equal(byName[name].readOnlyHint, false, name);
  }
  for (const name of [
    "hosting_environment_push_plan",
    "hosting_backup_restore_plan",
    "hosting_cache_clear",
    "hosting_backup_create",
  ]) {
    assert.equal(byName[name].destructiveHint, false, name);
    assert.equal(byName[name].readOnlyHint, false, name);
    // Not marked idempotent: a client must not retry an uncertain call blindly.
    assert.equal(byName[name].idempotentHint, false, name);
  }
  // Everything that reaches a provider is open-world; local reads are not.
  assert.equal(byName.hosting_history_list.openWorldHint, false);
  assert.equal(byName.hosting_profiles_list.openWorldHint, false);
  assert.equal(byName.hosting_jobs_list.openWorldHint, false);
  assert.equal(byName.hosting_sites_list.openWorldHint, true);
  assert.equal(byName.hosting_backup_create.openWorldHint, true);
});

test("the published tool list names each tool's scope and never publishes the implementation", () => {
  const entries = listTools(createToolRegistry(dependencies()));
  for (const entry of entries) {
    assert.ok(
      entry.description.endsWith(`Requires OAuth scope ${MATRIX[entry.name]}.`),
      entry.name,
    );
    assert.equal(entry._meta["ai.novamira/requiredScope"], MATRIX[entry.name]);
    assert.equal("run" in entry, false);
    assert.equal(entry.inputSchema.additionalProperties, false);
  }
});

/* ------------------------------ scope arithmetic ----------------------- */

test("normalizeHqScopes keeps only HQ scopes, once each, in canonical order", () => {
  assert.deepEqual(
    normalizeHqScopes([
      "hq:push",
      "openid",
      "hq:read",
      "hq:push",
      7,
      null,
      "offline_access",
    ]),
    ["hq:read", "hq:push"],
  );
  assert.deepEqual(normalizeHqScopes([]), []);
});

test("a request that names no offered scope asks for the baseline, never for everything", () => {
  assert.deepEqual(effectiveRequestedScopes([]), ["hq:read"]);
  assert.deepEqual(effectiveRequestedScopes(["offline_access", "openid"]), [
    "hq:read",
  ]);
  assert.deepEqual(effectiveRequestedScopes(["hq:restore", "junk"]), [
    "hq:restore",
  ]);
});

test("the granted scope is requested ∩ offered ∩ ticked and can never widen", () => {
  assert.deepEqual(grantedScopes(["hq:read", "hq:push"], ["hq:read"]), [
    "hq:read",
  ]);
  assert.deepEqual(
    grantedScopes(["hq:read", "hq:push"], ["hq:read", "hq:push"]),
    ["hq:read", "hq:push"],
  );
  // Ticked but not requested: dropped.
  assert.deepEqual(
    grantedScopes(["hq:read"], ["hq:read", "hq:restore", "hq:push"]),
    ["hq:read"],
  );
  // Nothing requested: only the baseline can be granted.
  assert.deepEqual(grantedScopes([], ["hq:read", "hq:push"]), ["hq:read"]);
  assert.deepEqual(grantedScopes([], ["hq:push"]), []);
  // Nothing ticked: nothing granted. Junk ticks: nothing granted.
  assert.deepEqual(grantedScopes(["hq:read", "hq:push"], []), []);
  assert.deepEqual(
    grantedScopes(["hq:read"], ["admin", "*", "hq:read hq:push", null, 3]),
    [],
  );
  // The result is a subset of the effective request in every case.
  for (const requested of subsets(HQ_SCOPES)) {
    for (const ticked of subsets([...HQ_SCOPES, "openid"])) {
      const granted = grantedScopes(requested, ticked);
      const allowed = new Set(effectiveRequestedScopes(requested));
      assert.ok(granted.every((scope) => allowed.has(scope)));
      assert.ok(granted.every((scope) => ticked.includes(scope)));
    }
  }
});
