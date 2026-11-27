// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { CliError } from "../dist/errors.js";
import {
  actorWith,
  legacyRequest,
  makeHandler,
  modernRequest,
  send,
  toolPayload,
  savedRoute,
} from "./mcp-support.mjs";

const call = (handler, name, args = {}, actor) =>
  send(handler, modernRequest("tools/call", { name, arguments: args }), actor);

const target = {
  profile: "production",
  siteId: "site-1",
  environmentId: "env-target",
};

test("typed inspection tools dispatch bounded reads and the cache purge", async () => {
  const reads = [];
  const actions = [];
  const { handler } = makeHandler({
    client: {
      read: async (value) => {
        reads.push(value);
        if (value.kind === "capabilities") {
          return [
            "logs.get",
            "analytics.usage",
            "activity.list",
            "cache.clear",
          ].map((name) => ({ name, supported: true }));
        }
        return { data: [{ message: "Bearer private-token-value" }] };
      },
      action: async (value) => {
        actions.push(value);
        return {
          provider: "kinsta",
          action: "cache.clear",
          status: 200,
          operationId: "c",
          raw: null,
        };
      },
    },
  });
  const ok = [
    await call(handler, "hosting_inspection_options", {
      profile: "production",
    }),
    await call(handler, "hosting_logs_get", {
      ...target,
      fileName: "error",
      limit: 25,
    }),
    await call(handler, "hosting_statistics_get", {
      ...target,
      option: "usage:visits",
    }),
    await call(handler, "hosting_activity_list", target),
    await call(handler, "hosting_cache_clear", { ...target, cache: "edge" }),
  ];
  for (const answer of ok) {
    assert.equal(answer.status, 200);
    assert.notEqual(answer.json.result.isError, true, answer.text);
  }
  // A statistics call cannot be turned into another operation, and a limit is an integer.
  for (const bad of [
    await call(handler, "hosting_statistics_get", {
      ...target,
      option: "cache:site",
    }),
    await call(handler, "hosting_logs_get", { ...target, limit: "100" }),
    await call(handler, "hosting_logs_get", { ...target, limit: 0 }),
    await call(handler, "hosting_logs_get", { ...target, limit: 1001 }),
    await call(handler, "hosting_logs_get", {
      ...target,
      fileName: "../../etc/passwd",
    }),
    await call(handler, "hosting_cache_clear", {
      ...target,
      cache: "everything",
    }),
  ]) {
    assert.equal(bad.json.result.isError, true, bad.text);
    assert.equal(toolPayload(bad).code, "usage_error");
  }
  assert.deepEqual(actions, [
    {
      kind: "clear-cache",
      cache: "edge",
      body: { environment_id: "env-target" },
    },
  ]);
  assert.ok(reads.some((value) => value.kind === "logs" && value.lines === 25));
  assert.ok(
    !ok
      .map((answer) => answer.text)
      .join("")
      .includes("private-token-value"),
  );
});

test("reads hide credentials and operations outside HQ's surface", async () => {
  const { handler } = makeHandler();
  const profiles = await call(handler, "hosting_profiles_list");
  assert.deepEqual(toolPayload(profiles), [
    { name: "production", provider: "kinsta", companyId: "company-1" },
  ]);
  assert.doesNotMatch(profiles.text, /cred-secret-0001|credential/u);
  const capabilities = await call(handler, "hosting_capabilities_get", {
    profile: "production",
  });
  assert.equal(
    toolPayload(capabilities).some(
      (item) => item.name === "provider.internal-operation",
    ),
    false,
  );
  const validated = await call(handler, "hosting_provider_validate", {
    profile: "production",
  });
  assert.equal(toolPayload(validated).status, "valid");
});

test("sites, environments, backups, operations and history are read-only calls", async () => {
  const { handler, calls } = makeHandler();
  await call(handler, "hosting_sites_list", {
    profile: "production",
    includeEnvironments: true,
  });
  await call(handler, "hosting_site_get", {
    profile: "production",
    siteId: "site-1",
  });
  await call(handler, "hosting_environments_list", {
    profile: "production",
    siteId: "site-1",
  });
  await call(handler, "hosting_backups_list", {
    profile: "production",
    environmentId: "env-target",
  });
  const operation = await call(handler, "hosting_operation_get", {
    profile: "production",
    operationId: "op-9",
  });
  assert.equal(toolPayload(operation).operationId, "op-9");
  const history = await call(handler, "hosting_history_list", {
    profile: "production",
  });
  assert.deepEqual(toolPayload(history), { entries: [], needsAttention: 0 });
  assert.ok(calls.some((entry) => entry.history === "production"));
  assert.ok(
    calls.some((entry) => entry.listSites?.includeEnvironments === true),
  );
  assert.ok(!calls.some((entry) => entry.action !== undefined));
  const routes = await call(handler, "hosting_push_routes_list");
  assert.deepEqual(toolPayload(routes), [savedRoute]);
});

test("backup creation is a fixed typed mutation that never waits on the provider", async () => {
  const { handler, calls } = makeHandler();
  const answer = await call(handler, "hosting_backup_create", {
    profile: "production",
    environmentId: "env-target",
    tag: "before upgrade",
  });
  assert.equal(answer.json.result.isError, undefined);
  assert.deepEqual(calls.find((entry) => entry.action).action, {
    kind: "create-backup",
    envId: "env-target",
    body: { tag: "before upgrade" },
    wait: false,
  });
  const untagged = await call(handler, "hosting_backup_create", {
    profile: "production",
    environmentId: "env-target",
  });
  assert.equal(untagged.json.result.isError, undefined);
  assert.deepEqual(
    calls.filter((entry) => entry.action).at(-1).action.body,
    {},
  );
});

test("push: plan returns the one-use handle; apply returns { jobId, status, created } and never blocks", async () => {
  const { handler, calls } = makeHandler();
  const actor = actorWith();
  const planned = await call(
    handler,
    "hosting_environment_push_plan",
    { route: "Publish" },
    actor,
  );
  assert.equal(planned.json.result.isError, undefined);
  assert.deepEqual(toolPayload(planned), {
    confirmationId: "push-confirmation-secret-0123456789abcdefghijklmno",
    expiresAt: "2026-11-27T12:05:00.000Z",
    plan: { kind: "push", target: "Target" },
  });
  const applied = await call(
    handler,
    "hosting_environment_push_apply",
    { confirmationId: "push-confirmation-secret-0123456789abcdefghijklmno" },
    actor,
  );
  assert.deepEqual(toolPayload(applied), {
    jobId: "job-push-1",
    status: "queued",
    created: true,
  });
  const opsCalls = calls.filter((entry) => entry.ops);
  assert.deepEqual(
    opsCalls.map((entry) => entry.ops),
    ["planPush", "applyPush"],
  );
  // The ops port receives the planning actor, with its client and grant.
  assert.equal(opsCalls[0].args[0].clientId, actor.clientId);
  assert.equal(opsCalls[0].args[0].grantId, actor.grantId);
  assert.deepEqual(opsCalls[0].args[1], { route: "Publish" });
  assert.deepEqual(opsCalls[1].args[1], {
    confirmationId: "push-confirmation-secret-0123456789abcdefghijklmno",
  });
  // No provider client was ever built by the plan/apply tools.
  assert.ok(!calls.some((entry) => entry.clientFromProfile));
});

test("push: a saved route cannot be overridden and nothing is called on a malformed plan", async () => {
  const { handler, calls } = makeHandler();
  for (const args of [
    { route: "Publish", database: false },
    { route: "Publish", sourceEnvironmentId: "x" },
    {
      profile: "production",
      siteId: "site-1",
      targetEnvironmentId: "env-target",
    },
    {},
    { route: "" },
    { route: 7 },
  ]) {
    const answer = await call(handler, "hosting_environment_push_plan", args);
    assert.equal(answer.json.result.isError, true, JSON.stringify(args));
    assert.equal(toolPayload(answer).code, "usage_error");
  }
  assert.ok(!calls.some((entry) => entry.ops));
});

test("restore: the plan takes exactly the typed inputs, apply returns a job", async () => {
  const { handler, calls } = makeHandler();
  const planned = await call(handler, "hosting_backup_restore_plan", {
    profile: "production",
    targetEnvironmentId: "env-target",
    backupId: "42",
    allContent: true,
    notifiedUserId: "user-7",
  });
  assert.equal(planned.json.result.isError, undefined);
  assert.equal(
    toolPayload(planned).confirmationId.startsWith("restore-confirmation"),
    true,
  );
  const minimal = await call(handler, "hosting_backup_restore_plan", {
    profile: "production",
    targetEnvironmentId: "env-target",
    backupId: "42",
    allContent: true,
  });
  assert.equal(minimal.json.result.isError, undefined);
  const inputs = calls
    .filter((entry) => entry.ops === "planRestore")
    .map((entry) => entry.args[1]);
  assert.deepEqual(inputs[0], {
    profile: "production",
    targetEnvironmentId: "env-target",
    backupId: "42",
    allContent: true,
    notifiedUserId: "user-7",
  });
  assert.equal("notifiedUserId" in inputs[1], false);
  // allContent is mandatory and typed; a restore never accepts provider-native JSON.
  for (const args of [
    { profile: "production", targetEnvironmentId: "e", backupId: "1" },
    {
      profile: "production",
      targetEnvironmentId: "e",
      backupId: "1",
      allContent: "true",
    },
    {
      profile: "production",
      targetEnvironmentId: "e",
      backupId: "1",
      allContent: true,
      body: { backup_id: 1 },
    },
    {
      profile: "production",
      targetEnvironmentId: "e",
      backupId: "1",
      allContent: true,
      url: "https://evil.example.com",
    },
  ]) {
    const answer = await call(handler, "hosting_backup_restore_plan", args);
    assert.equal(toolPayload(answer).code, "usage_error", JSON.stringify(args));
  }
  const applied = await call(handler, "hosting_backup_restore_apply", {
    confirmationId: "restore-confirmation-secret-0123456789abcdefghijk",
  });
  assert.deepEqual(toolPayload(applied), {
    jobId: "job-restore-1",
    status: "queued",
    created: true,
  });
});

test("a confirmation that is not usable is the port's uniform not_found, as a tool error", async () => {
  const { handler } = makeHandler({
    ops: {
      applyPush: async () => {
        throw new CliError(
          "not_found",
          "The plan is missing, expired, already used or not yours.",
        );
      },
      applyRestore: async () => {
        throw new CliError(
          "conflict",
          "An active job already holds this target.",
          {
            details: { activeJobId: "job-1" },
          },
        );
      },
    },
  });
  const push = await call(handler, "hosting_environment_push_apply", {
    confirmationId: "gone",
  });
  assert.equal(push.status, 200);
  assert.equal(push.json.result.isError, true);
  assert.equal(toolPayload(push).code, "not_found");
  const restore = await call(handler, "hosting_backup_restore_apply", {
    confirmationId: "x",
  });
  assert.equal(toolPayload(restore).code, "conflict");
  assert.equal(toolPayload(restore).details.activeJobId, "job-1");
});

test("setup calls ops.startSetup with exactly the typed input", async () => {
  const { handler, calls } = makeHandler();
  const plain = await call(handler, "hosting_novamira_setup", {
    profile: "production",
    envId: "env-target",
  });
  assert.deepEqual(toolPayload(plain), {
    jobId: "job-setup-1",
    status: "queued",
    created: false,
  });
  const explicit = await call(handler, "hosting_novamira_setup", {
    profile: "production",
    envId: "env-target",
    aiAbilities: true,
    temporaryInstaller: true,
  });
  assert.equal(explicit.json.result.isError, undefined);
  const inputs = calls
    .filter((entry) => entry.ops === "startSetup")
    .map((entry) => entry.args[1]);
  assert.deepEqual(inputs[0], {
    profile: "production",
    envId: "env-target",
    aiAbilities: false,
  });
  assert.deepEqual(inputs[1], {
    profile: "production",
    envId: "env-target",
    aiAbilities: true,
    temporaryInstaller: true,
  });
  for (const args of [
    { profile: "production" },
    { profile: "production", envId: "e", aiAbilities: "yes" },
    {
      profile: "production",
      envId: "e",
      source: "https://example.com/plugin.zip",
    },
    { profile: "production", envId: "e", force: true },
  ]) {
    const answer = await call(handler, "hosting_novamira_setup", args);
    assert.equal(toolPayload(answer).code, "usage_error", JSON.stringify(args));
  }
  assert.equal(calls.filter((entry) => entry.ops === "startSetup").length, 2);
});

test("job views are read-only and carry no confirmation id or secret", async () => {
  const { handler, calls } = makeHandler({
    ops: {
      getJob: async (actor, jobId, options) => {
        calls.push({ ops: "getJob", args: [actor, jobId, options] });
        return jobId === "missing"
          ? undefined
          : {
              id: jobId,
              kind: "setup",
              status: "failed",
              profile: "production",
              targetEnvId: "env-target",
              message: "Failed with Bearer private-token-value",
              startedBy: "ada@s-fx.com",
              createdAt: 1,
              startedAt: 2,
              finishedAt: 3,
              result: null,
              error: { code: "provider_error", message: "Provider said no." },
              events: [{ id: 1, at: 2, level: "info", message: "started" }],
            };
      },
    },
  });
  const job = await call(handler, "hosting_job_get", {
    jobId: "job-1",
    includeEvents: true,
    afterEventId: 0,
  });
  const payload = toolPayload(job);
  assert.equal(payload.id, "job-1");
  assert.equal(payload.events.length, 1);
  assert.doesNotMatch(job.text, /private-token-value/u);
  assert.ok(!("confirmationId" in payload));
  assert.deepEqual(calls.find((entry) => entry.ops === "getJob").args[2], {
    includeEvents: true,
    afterEventId: 0,
  });
  const plain = await call(handler, "hosting_job_get", { jobId: "job-2" });
  assert.deepEqual(
    calls.filter((entry) => entry.ops === "getJob").at(-1).args[2],
    { includeEvents: false },
  );
  assert.equal(plain.json.result.isError, undefined);
  const missing = await call(handler, "hosting_job_get", { jobId: "missing" });
  assert.equal(toolPayload(missing).code, "not_found");
  for (const bad of [
    {},
    { jobId: "" },
    { jobId: "x".repeat(129) },
    { jobId: "a", afterEventId: -1 },
  ]) {
    assert.equal(
      toolPayload(await call(handler, "hosting_job_get", bad)).code,
      "usage_error",
    );
  }

  const listed = await call(handler, "hosting_jobs_list", {
    kind: "push",
    profile: "production",
    limit: 5,
  });
  assert.equal(listed.json.result.isError, undefined);
  assert.deepEqual(
    calls.filter((entry) => entry.ops === "listJobs").at(-1).args[1],
    {
      kind: "push",
      profile: "production",
      limit: 5,
    },
  );
  await call(handler, "hosting_jobs_list", {});
  assert.deepEqual(
    calls.filter((entry) => entry.ops === "listJobs").at(-1).args[1],
    { limit: 20 },
  );
  for (const bad of [
    { kind: "delete" },
    { limit: 101 },
    { limit: 0 },
    { extra: 1 },
  ]) {
    assert.equal(
      toolPayload(await call(handler, "hosting_jobs_list", bad)).code,
      "usage_error",
    );
  }
});

test("arguments are strictly validated: unknown keys, types, control characters, length, whitespace", async () => {
  const { handler, calls } = makeHandler();
  const bad = [
    [{ profile: "production", apiBaseUrl: "https://evil.example.com" }],
    [{ profile: "production", url: "https://evil.example.com" }],
    [{ profile: "production", argv: ["hosting", "backups", "delete"] }],
    [{ profile: 7 }],
    [{ profile: "" }],
    [{ profile: "   " }],
    [{ profile: "prod\u0000uction" }],
    [{ profile: "prod\nuction" }],
    [{ profile: "p".repeat(513) }],
    [JSON.parse('{"profile":"production","__proto__":{"polluted":true}}')],
  ];
  for (const [args] of bad) {
    const answer = await call(handler, "hosting_provider_validate", args);
    assert.equal(answer.json.result.isError, true, JSON.stringify(args));
    assert.equal(toolPayload(answer).code, "usage_error", JSON.stringify(args));
  }
  assert.equal({}.polluted, undefined);
  assert.ok(!calls.some((entry) => entry.clientFromProfile));
  // Whitespace around a value is trimmed, not rejected.
  const trimmed = await call(handler, "hosting_provider_validate", {
    profile: "  production  ",
  });
  assert.equal(trimmed.json.result.isError, undefined);
  assert.ok(calls.some((entry) => entry.clientFromProfile === "production"));
  // An absent arguments object is an empty one.
  const none = await send(
    handler,
    modernRequest("tools/call", { name: "hosting_profiles_list" }),
  );
  assert.equal(none.json.result.isError, undefined);
});

test("generic bridges and removed tools are not callable even by name", async () => {
  const { handler, calls } = makeHandler();
  for (const name of [
    "novamira_hq_cli",
    "wordpress_run",
    "wordpress_post_create",
    "novamira_hq_site_connect",
    "novamira_hq_hosting_connect",
    "novamira_hq_guide",
    "novamira_hq_sites_list",
    "unknown_tool",
    "hosting_backup_delete",
    "hosting_site_delete",
  ]) {
    const modern = await call(handler, name, { argv: ["x"] });
    assert.equal(modern.json.error.code, -32602, name);
    const legacy = await send(
      handler,
      legacyRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: {} },
      }),
    );
    assert.equal(legacy.json.error.code, -32602, name);
  }
  assert.deepEqual(calls, []);
});

test("an enormous tool result is refused instead of returned", async () => {
  const { handler } = makeHandler({
    ops: {
      listJobs: async () => [{ blob: "x".repeat(3 * 1024 * 1024) }],
    },
  });
  const answer = await call(handler, "hosting_jobs_list");
  assert.equal(answer.json.result.isError, true);
  assert.equal(toolPayload(answer).code, "usage_error");
  assert.ok(answer.text.length < 10_000);
});

test("tools run as the calling actor when the Durable Object supplies runAs", async () => {
  const seen = [];
  const { handler } = makeHandler({
    dependencies: {
      runAs: async (actor, run) => {
        seen.push(actor.oid);
        return run();
      },
    },
  });
  await call(handler, "hosting_profiles_list");
  assert.deepEqual(seen, [actorWith().oid]);
});

test("a tool error never contains a stack trace or an unredacted cause", async () => {
  const { handler } = makeHandler({
    client: {
      validate: async () => {
        throw new CliError(
          "provider_error",
          "Provider failed: Bearer abcdef0123456789secret",
          {
            cause: new Error("internal stack frames"),
          },
        );
      },
    },
  });
  const answer = await call(handler, "hosting_provider_validate", {
    profile: "production",
  });
  assert.equal(toolPayload(answer).code, "provider_error");
  assert.doesNotMatch(
    answer.text,
    /abcdef0123456789secret|internal stack|at async/u,
  );
});
