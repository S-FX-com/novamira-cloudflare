// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// The behavioural assertions of test/history-contract.test.mjs run against the
// SQL journal (same inputs, same expected outputs), plus the hosted additions:
// actor attribution and the stale-workflow sweeper. File assertions (lazy file
// creation, modes, symlinks) have no SQL analogue and are not ported.

import assert from "node:assert/strict";
import test from "node:test";

import { SqlHistoryJournal } from "../dist/cloudflare/do/stores/history.js";
import { CliError } from "../dist/errors.js";
import {
  attentionEntries,
  historyText,
  isEvictable,
  needsAttention,
  parseEntry,
} from "../dist/history/entry.js";
import { HISTORY_LIMIT } from "../dist/history/index.js";
import { historyClient } from "../dist/history/client.js";
import { ACTION_REQUEST_KINDS } from "../dist/hosting/client.js";
import { runHostingWorkflow } from "../dist/operation-context.js";
import { clock, coreFixture, migratedSql } from "./cloudflare-core-support.mjs";

const intent = {
  profile: "production",
  provider: "kinsta",
  channel: "cli",
  action: "create-backup",
  environmentId: "env-1",
};
const result = {
  provider: "kinsta",
  action: "backups.create",
  status: 202,
  operationId: "op-1",
  raw: { accepted: true },
};
function provider(overrides = {}) {
  return {
    provider: "kinsta",
    action: async () => result,
    operationStatus: async (operationId) => ({
      provider: "kinsta",
      operationId,
      status: 200,
      done: true,
      failed: false,
      raw: { done: true },
    }),
    validate: async () => ({}),
    listSites: async () => [],
    getSite: async () => ({}),
    listEnvironments: async () => [],
    read: async () => ({}),
    ...overrides,
  };
}

async function fixture(options = {}) {
  const f = await coreFixture(options);
  // A second journal over the same database: an independent writer.
  const fresh = () => new SqlHistoryJournal(f.sql, { now: f.now });
  return { ...f, fresh };
}

const dump = (sql) =>
  sql
    .exec("SELECT json FROM history ORDER BY seq")
    .toArray()
    .map((row) => row.json)
    .join("\n");

/* --------------------------- ported contract tests ---------------------- */

test("a workflow failure records its fixed code without persisting its message", async () => {
  const f = await fixture();
  const client = historyClient(
    provider(),
    "production",
    f.history,
    () => "cli",
  );
  await assert.rejects(
    runHostingWorkflow("novamira-setup", async () => {
      await client.action({ kind: "run-wp-cli", envId: "env-1" });
      throw new CliError("server_unsupported", "private failure detail");
    }),
    { code: "server_unsupported" },
  );
  const [entry] = await f.history.list();
  assert.equal(entry.workflowErrorCode, "server_unsupported");
  assert.equal(entry.workflowStatus, "failed");
  assert.doesNotMatch(dump(f.sql), /private failure detail/);
});

test("history is durable and never replays interrupted requests", async () => {
  const f = await fixture();
  assert.deepEqual(await f.history.list(), []);
  const id = await f.history.begin(intent);
  const [row] = await f.fresh().list();
  assert.equal(row.id, id);
  assert.equal(row.status, "needs_verification");
  assert.equal(row.startedAt, row.updatedAt);
  assert.ok(needsAttention(row));
  await f.fresh().finish(id, "accepted", { operationId: "operation-1" });
  assert.equal((await f.history.list())[0].operationId, "operation-1");
  assert.equal((await f.history.list())[0].status, "accepted");
});

test("same-isolate and independent writers preserve concurrent entries", async () => {
  const f = await fixture();
  const other = f.fresh();
  const ids = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      (i % 2 ? f.history : other).begin({
        ...intent,
        profile: `profile-${String(i)}`,
      }),
    ),
  );
  assert.deepEqual(
    new Set((await f.history.list()).map((row) => row.id)),
    new Set(ids),
  );
  assert.equal((await f.history.list("profile-2")).length, 1);
});

test("list is newest first by write order, not by timestamp", async () => {
  const now = clock();
  const f = await fixture({ now });
  const first = await f.history.begin({ ...intent, profile: "p" });
  now.advance(-60_000); // the clock stepped backwards
  const second = await f.history.begin({ ...intent, profile: "p" });
  assert.deepEqual(
    (await f.history.list("p")).map((row) => row.id),
    [second, first],
  );
  assert.deepEqual(
    (await f.history.list("none")).map((row) => row.id),
    [],
  );
});

test("retention bounds the journal to the newest 500 requests", async () => {
  const f = await fixture();
  for (let index = 0; index < HISTORY_LIMIT; index += 1) {
    const id = await f.history.begin(intent);
    await f.history.finish(id, "succeeded");
  }
  const oldest = (await f.history.list()).at(-1).id;
  const latest = await f.history.begin(intent);
  const rows = await f.history.list();
  assert.equal(rows.length, HISTORY_LIMIT);
  assert.equal(rows[0].id, latest);
  assert.equal(
    rows.some((row) => row.id === oldest),
    false,
    "the oldest resolved row was evicted",
  );
  assert.equal(
    f.sql.exec("SELECT COUNT(*) AS n FROM history").one().n,
    HISTORY_LIMIT,
  );
});

test("retention never discards unresolved requests", async () => {
  const f = await fixture();
  const ids = [];
  for (let index = 0; index < HISTORY_LIMIT; index += 1)
    ids.push(await f.history.begin(intent));
  await assert.rejects(f.history.begin(intent), {
    code: "conflict",
    message: /500 unresolved requests/,
  });
  const rows = await f.history.list();
  assert.equal(
    rows.length,
    HISTORY_LIMIT,
    "the refused request was not recorded either",
  );
  assert.ok(rows.some((entry) => entry.id === ids[0]));
  assert.equal(
    f.sql.exec("SELECT COUNT(*) AS n FROM history").one().n,
    HISTORY_LIMIT,
  );
  // Resolving one frees exactly one slot, and it is the resolved one that goes.
  await f.history.finish(ids[100], "failed");
  const latest = await f.history.begin(intent);
  const after = await f.history.list();
  assert.equal(after.length, HISTORY_LIMIT);
  assert.equal(after[0].id, latest);
  assert.equal(
    after.some((entry) => entry.id === ids[100]),
    false,
  );
  assert.ok(after.some((entry) => entry.id === ids[0]));
});

test("workflow outcomes correlate child requests without claiming HTTP acceptance is completion", async () => {
  const f = await fixture();
  const client = historyClient(
    provider(),
    "production",
    f.history,
    () => "dashboard",
  );
  await runHostingWorkflow("novamira-setup", async () => {
    await client.action({
      kind: "run-wp-cli",
      envId: "env-1",
      body: { wp_command: "private-command" },
    });
    await client.action({
      kind: "run-wp-cli",
      envId: "env-1",
      body: { wp_command: "private-command-2" },
    });
  });
  const entries = await f.fresh().list();
  assert.equal(new Set(entries.map((entry) => entry.workflowId)).size, 1);
  assert.equal(entries.length, 2);
  assert.ok(
    entries.every(
      (entry) =>
        entry.workflowStatus === "succeeded" && entry.status === "accepted",
    ),
  );
  assert.doesNotMatch(dump(f.sql), /private-command/);
});

test("every action is recorded before dispatch without command bodies, messages or secrets", async () => {
  const f = await fixture();
  let calls = 0;
  const client = historyClient(
    provider({
      action: async (request) => {
        calls += 1;
        const [before] = await f.history.list();
        assert.equal(before.action, request.kind);
        assert.equal(before.status, "needs_verification");
        return {
          ...result,
          message: "private-output",
          raw: { command: "private-php-code" },
        };
      },
    }),
    "production",
    f.history,
    () => "dashboard",
  );
  for (const kind of ACTION_REQUEST_KINDS)
    await client.action({
      kind,
      envId: "env-1",
      siteId: "site-1",
      body: { password: "private-password", command: "private-php-code" },
    });
  const rows = await f.fresh().list();
  assert.equal(calls, ACTION_REQUEST_KINDS.length);
  assert.ok(
    rows.every(
      (row) => row.channel === "dashboard" && row.status === "accepted",
    ),
  );
  assert.doesNotMatch(
    dump(f.sql),
    /private-password|private-php-code|private-output|command|raw|password/,
  );
});

test("acceptance is not completion, synthetic status is not proof, real polling updates history", async () => {
  const f = await fixture();
  const client = historyClient(
    provider(),
    "production",
    f.history,
    () => "cli",
  );
  await client.action({ kind: "create-backup", envId: "env-1" });
  assert.equal((await f.history.list())[0].status, "accepted");
  const synthetic = historyClient(
    provider({
      operationStatus: async () => ({
        provider: "kinsta",
        operationId: "op-1",
        status: 200,
        done: true,
        failed: false,
        raw: null,
      }),
    }),
    "production",
    f.fresh(),
    () => "mcp",
  );
  await synthetic.operationStatus("op-1");
  assert.equal((await f.history.list())[0].status, "needs_verification");
  await client.operationStatus("op-1");
  const [row] = await f.history.list();
  assert.equal(row.status, "succeeded");
  assert.equal(row.channel, "cli");
  assert.equal(needsAttention(row), false);
  await synthetic.operationStatus("op-1");
  assert.equal(
    (await f.history.list())[0].status,
    "succeeded",
    "a terminal status is final",
  );
});

test("timeouts remain uncertain and errors never persist provider output", async () => {
  const f = await fixture();
  const client = historyClient(
    provider({
      action: async () => {
        throw new CliError("timeout", "private-error-output");
      },
    }),
    "production",
    f.history,
    () => "mcp",
  );
  await assert.rejects(client.action({ kind: "restart-php", envId: "env-1" }), {
    code: "timeout",
  });
  const [row] = await f.history.list();
  assert.equal(row.status, "needs_verification");
  assert.equal(row.errorCode, "timeout");
  assert.doesNotMatch(dump(f.sql), /private-error-output/);
});

test("broken storage prevents dispatch; post-dispatch storage errors forbid blind retry", async () => {
  let broken = false;
  const f = await fixture({
    hook: (query) => {
      if (broken && /INSERT INTO history/.test(query))
        throw new Error("storage fault");
    },
  });
  broken = true;
  let calls = 0;
  const client = historyClient(
    provider({
      action: async () => {
        calls += 1;
        return result;
      },
    }),
    "production",
    f.history,
    () => "cli",
  );
  await assert.rejects(
    client.action({ kind: "create-backup", envId: "env-1" }),
    { code: "config_error" },
  );
  assert.equal(calls, 0, "nothing was dispatched");
  broken = false;
  assert.deepEqual(await f.history.list(), []);

  // After dispatch, a failed outcome write must say "verify at the provider".
  let failFinish = false;
  const g = await fixture({
    hook: (query) => {
      if (failFinish && /UPDATE history/.test(query))
        throw new Error("private-error");
    },
  });
  const failing = historyClient(
    provider(),
    "production",
    g.history,
    () => "cli",
  );
  failFinish = true;
  await assert.rejects(
    failing.action({ kind: "create-backup", envId: "env-1" }),
    (error) =>
      error.code === "config_error" &&
      !error.retryable &&
      /Verify at the provider before repeating/.test(error.message) &&
      !error.message.includes("private-error"),
  );
});

test("malformed rows fail closed without being overwritten", async () => {
  const f = await fixture();
  const id = await f.history.begin(intent);
  const [row] = await f.history.list();
  const original = f.sql.exec("SELECT json FROM history").one().json;
  const stored = () =>
    f.sql.exec("SELECT json FROM history WHERE seq = 1").one().json;
  for (const bad of [
    JSON.stringify({ ...row, raw: "private-raw" }),
    JSON.stringify({ ...row, channel: ["cli"] }),
    JSON.stringify({ ...row, status: "invented" }),
    JSON.stringify({ ...row, id: "a-different-id" }),
    JSON.stringify({ ...row, startedAt: "yesterday" }),
    JSON.stringify({ ...row, workflowStatus: "running" }),
    "{ not json",
    "null",
    "[]",
  ]) {
    f.sql.exec("UPDATE history SET json = ? WHERE seq = 1", bad);
    await assert.rejects(f.history.list(), { code: "config_error" }, bad);
    await assert.rejects(
      f.history.list("production"),
      { code: "config_error" },
      bad,
    );
    // Every state change that would rewrite the damaged row refuses to.
    await assert.rejects(
      f.history.finish(id, "accepted"),
      { code: "config_error" },
      bad,
    );
    assert.equal(
      stored(),
      bad,
      "a failed read or write never repairs or replaces the row",
    );
  }
  f.sql.exec("UPDATE history SET json = ? WHERE seq = 1", original);
  assert.equal((await f.history.list()).length, 1);
});

test("appending does not read other rows, so a damaged row cannot block new intent", async () => {
  // A deliberate difference from the single-file journal, which has to read the
  // whole document to append and so refuses everything once any entry is bad.
  const f = await fixture();
  await f.history.begin(intent);
  f.sql.exec("UPDATE history SET json = '{ not json' WHERE seq = 1");
  const id = await f.history.begin(intent);
  assert.equal(
    f.sql.exec("SELECT json FROM history WHERE seq = 1").one().json,
    "{ not json",
  );
  await assert.rejects(f.history.list(), { code: "config_error" });
  assert.equal(
    f.sql.exec("SELECT COUNT(*) AS n FROM history WHERE id = ?", id).one().n,
    1,
  );
});

test("a corrupt row does not stop finish from refusing; the journal is never silently repaired", async () => {
  const f = await fixture();
  const id = await f.history.begin(intent);
  f.sql.exec("UPDATE history SET json = '{}'");
  await assert.rejects(f.history.finish(id, "accepted"), {
    code: "config_error",
  });
  assert.equal(f.sql.exec("SELECT json FROM history").one().json, "{}");
});

/* ------------------------------- redaction ------------------------------- */

test("redaction happens before the write: text that redaction would change is refused", async () => {
  const f = await fixture();
  const dirty = "https://operator:hunter2-not-a-secret@example.test/path";
  await assert.rejects(f.history.begin({ ...intent, sourceUrl: dirty }), {
    code: "config_error",
  });
  assert.equal(f.sql.exec("SELECT COUNT(*) AS n FROM history").one().n, 0);
  for (const field of [
    "profile",
    "siteId",
    "environmentId",
    "scope",
    "pushName",
  ])
    await assert.rejects(
      f.history.begin({
        ...intent,
        [field]: `${field} with\u0007control\u001bcharacters`,
      }),
      { code: "config_error" },
      field,
    );
  assert.equal(f.sql.exec("SELECT COUNT(*) AS n FROM history").one().n, 0);

  // The client redacts with historyText first; that form is accepted and the
  // credentials are gone from what is stored.
  const clean = historyText(dirty);
  assert.doesNotMatch(clean, /hunter2/);
  await f.history.begin({ ...intent, sourceUrl: clean });
  assert.doesNotMatch(dump(f.sql), /hunter2/);
  // Over-long and empty strings are refused too.
  await assert.rejects(f.history.begin({ ...intent, scope: "x".repeat(201) }), {
    code: "config_error",
  });
  await assert.rejects(f.history.begin({ ...intent, scope: "" }), {
    code: "config_error",
  });
});

test("unknown keys are refused: the allow-list is closed", async () => {
  const f = await fixture();
  await assert.rejects(f.history.begin({ ...intent, body: "x" }), {
    code: "config_error",
  });
  await assert.rejects(f.history.begin({ ...intent, actor: "someone" }), {
    code: "config_error",
  });
});

/* --------------------------- actor attribution --------------------------- */

test("an Entra object id and a UPN pass the journal's redaction check unchanged", () => {
  for (const value of [
    "00000000-0000-4000-8000-000000000001",
    "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    "ann.o'neil+test@s-fx.com",
    "ann@s-fx.com",
    "first.last@sub.s-fx.com",
  ])
    assert.equal(historyText(value), value, value);
  const entry = parseEntry({
    ...intent,
    id: "id-1",
    status: "needs_verification",
    startedAt: "2026-11-27T12:00:00.000Z",
    updatedAt: "2026-11-27T12:00:00.000Z",
    actorOid: "00000000-0000-4000-8000-000000000001",
    actorUpn: "ann@s-fx.com",
  });
  assert.equal(entry.actorUpn, "ann@s-fx.com");
  // The desktop shape, without actor keys, is still valid.
  assert.equal(
    parseEntry({
      ...intent,
      id: "id-2",
      status: "accepted",
      startedAt: "2026-11-27T12:00:00.000Z",
      updatedAt: "2026-11-27T12:00:00.000Z",
    }).actorOid,
    undefined,
  );
});

test("begin stamps the actor and channel; later writes never change who started it", async () => {
  let actor = {
    oid: "00000000-0000-4000-8000-0000000000aa",
    upn: "ann@s-fx.com",
  };
  const f = await fixture({ actor: () => actor });
  const id = await f.history.begin({ ...intent, channel: "mcp" });
  actor = { oid: "00000000-0000-4000-8000-0000000000bb", upn: "bob@s-fx.com" };
  await f.history.finish(id, "accepted", { operationId: "op-9" });
  await f.history.observe("production", "kinsta", "op-9", "succeeded");

  const [entry] = await f.history.list();
  assert.equal(entry.actorOid, "00000000-0000-4000-8000-0000000000aa");
  assert.equal(entry.actorUpn, "ann@s-fx.com");
  assert.equal(entry.channel, "mcp");
  assert.equal(entry.status, "succeeded");
  const row = f.sql
    .exec(
      "SELECT actor_oid, actor_upn, channel, status, finished_at FROM history",
    )
    .one();
  assert.deepEqual(
    { ...row },
    {
      actor_oid: "00000000-0000-4000-8000-0000000000aa",
      actor_upn: "ann@s-fx.com",
      channel: "mcp",
      status: "succeeded",
      finished_at: entry.updatedAt,
    },
  );

  // An explicit actor in the input wins over the request's; no actor, no keys.
  const explicit = await f.history.begin({
    ...intent,
    actorOid: "00000000-0000-4000-8000-0000000000cc",
  });
  assert.equal(
    (await f.history.list()).find((e) => e.id === explicit).actorOid,
    "00000000-0000-4000-8000-0000000000cc",
  );
  actor = undefined;
  const anonymous = await f.history.begin(intent);
  const stored = (await f.history.list()).find((e) => e.id === anonymous);
  assert.equal("actorOid" in stored, false);
  assert.equal(
    f.sql.exec("SELECT actor_oid FROM history WHERE id = ?", anonymous).one()
      .actor_oid,
    null,
  );
});

/* -------------------------- derived columns agree ------------------------- */

test("the evictable and indexed columns always agree with the entry's own state", async () => {
  const f = await fixture();
  const id = await f.history.begin({
    ...intent,
    workflowId: "wf-1",
    workflowKind: "novamira-setup",
    workflowStatus: "running",
  });
  const check = async () => {
    for (const row of f.sql.exec("SELECT * FROM history").toArray()) {
      const entry = parseEntry(JSON.parse(row.json));
      assert.equal(row.evictable, isEvictable(entry) ? 1 : 0);
      assert.equal(row.status, entry.status);
      assert.equal(row.workflow_status, entry.workflowStatus ?? null);
      assert.equal(row.operation_id, entry.operationId ?? null);
      assert.equal(row.profile, entry.profile);
      assert.equal(
        row.finished_at,
        entry.status === "succeeded" || entry.status === "failed"
          ? entry.updatedAt
          : null,
      );
    }
  };
  await check();
  await f.history.finish(id, "accepted", { operationId: "op-1" });
  await check();
  await f.history.finish(id, "succeeded");
  await check();
  assert.equal(
    f.sql.exec("SELECT evictable FROM history").one().evictable,
    0,
    "a running workflow is never evictable",
  );
  await f.history.finishWorkflow("wf-1", "succeeded");
  await check();
  assert.equal(f.sql.exec("SELECT evictable FROM history").one().evictable, 1);
  await f.history.finishWorkflow("wf-1", "failed", "provider_error");
  await check();
  const [entry] = await f.history.list();
  assert.equal(entry.workflowStatus, "failed");
  assert.equal(entry.workflowErrorCode, "provider_error");
  assert.equal(attentionEntries([entry]).length, 1);
});

test("observe only touches non-terminal rows of the matching operation", async () => {
  const f = await fixture();
  const a = await f.history.begin(intent);
  const b = await f.history.begin(intent);
  await f.history.finish(a, "accepted", { operationId: "op-1" });
  await f.history.finish(b, "failed", { operationId: "op-1" });
  await f.history.observe("production", "kinsta", "op-1", "succeeded");
  const byId = Object.fromEntries(
    (await f.history.list()).map((row) => [row.id, row.status]),
  );
  assert.deepEqual(byId, { [a]: "succeeded", [b]: "failed" });
  await f.history.observe("other-profile", "kinsta", "op-1", "failed");
  await f.history.observe("production", "pantheon", "op-1", "failed");
  assert.equal(
    (await f.history.list()).find((row) => row.id === a).status,
    "succeeded",
  );
});

/* --------------------------------- sweeper -------------------------------- */

async function workflowRows(f, workflowId, rows = 1, status = "accepted") {
  const ids = [];
  for (let index = 0; index < rows; index += 1) {
    const id = await f.history.begin({
      ...intent,
      workflowId,
      workflowKind: "novamira-setup",
      workflowStatus: "running",
    });
    if (status !== "needs_verification") await f.history.finish(id, status);
    ids.push(id);
    f.now.advance(1000);
  }
  return ids;
}

const MINUTE = 60_000;

test("the sweeper marks stale running workflows failed without touching request status or replaying", async () => {
  const f = await fixture();
  await workflowRows(f, "stale", 2, "accepted");
  const [unverified] = await workflowRows(
    f,
    "stale-unverified",
    1,
    "needs_verification",
  );
  f.now.advance(40 * MINUTE);
  await workflowRows(f, "fresh", 1, "accepted");
  const before = (await f.history.list()).map((row) => ({
    id: row.id,
    status: row.status,
    updatedAt: row.updatedAt,
  }));

  const swept = await f.history.sweepStaleRunning(f.now(), 30 * MINUTE);
  assert.deepEqual([...swept.workflowIds].sort(), [
    "stale",
    "stale-unverified",
  ]);
  assert.equal(swept.entries, 3);

  const rows = await f.history.list();
  for (const row of rows) {
    const was = before.find((b) => b.id === row.id);
    assert.equal(
      row.status,
      was.status,
      "the request status is never rewritten",
    );
    assert.equal(row.updatedAt, was.updatedAt, "nor its timestamps");
    if (row.workflowId === "fresh") {
      assert.equal(row.workflowStatus, "running");
      assert.equal(row.workflowErrorCode, undefined);
    } else {
      assert.equal(row.workflowStatus, "failed");
      assert.equal(row.workflowErrorCode, "internal_error");
      assert.ok(needsAttention(row), "it now shows up as needing attention");
    }
  }
  assert.equal(rows.length, 4, "nothing was deleted");
  assert.equal(
    rows.find((row) => row.id === unverified).status,
    "needs_verification",
  );
  // A second sweep has nothing left to do.
  assert.deepEqual(await f.history.sweepStaleRunning(f.now(), 30 * MINUTE), {
    workflowIds: [],
    entries: 0,
  });
});

test("staleness is judged per workflow from its newest row", async () => {
  const f = await fixture();
  // A long setup: an old first step, a recent last step. `finishWorkflow`
  // never touches updatedAt, so only the newest row says the workflow is alive.
  await workflowRows(f, "long-setup", 1, "accepted");
  f.now.advance(45 * MINUTE);
  await workflowRows(f, "long-setup", 1, "accepted");
  const swept = await f.history.sweepStaleRunning(f.now(), 30 * MINUTE);
  assert.deepEqual(swept, { workflowIds: [], entries: 0 });
  assert.ok(
    (await f.history.list()).every((row) => row.workflowStatus === "running"),
  );
  // Once the whole workflow is old, it goes.
  f.now.advance(31 * MINUTE);
  assert.equal(
    (await f.history.sweepStaleRunning(f.now(), 30 * MINUTE)).entries,
    2,
  );
});

test("workflows executing in this isolate are never swept, however old", async () => {
  const f = await fixture();
  await workflowRows(f, "alive", 1, "accepted");
  await workflowRows(f, "dead", 1, "accepted");
  f.now.advance(10 * 60 * MINUTE);
  const swept = await f.history.sweepStaleRunning(f.now(), 30 * MINUTE, {
    isLive: (workflowId) => workflowId === "alive",
  });
  assert.deepEqual(swept.workflowIds, ["dead"]);
  const byWorkflow = Object.fromEntries(
    (await f.history.list()).map((row) => [row.workflowId, row.workflowStatus]),
  );
  assert.deepEqual(byWorkflow, { alive: "running", dead: "failed" });
});

test("a swept workflow stops pinning the journal: resolved rows become evictable", async () => {
  const f = await fixture();
  // 500 setups interrupted after their provider calls were verified: each row is
  // a succeeded request inside a workflow that never finished.
  for (let index = 0; index < HISTORY_LIMIT; index += 1) {
    const id = await f.history.begin({
      ...intent,
      workflowId: `wf-${String(index)}`,
      workflowKind: "novamira-setup",
      workflowStatus: "running",
    });
    await f.history.finish(id, "succeeded");
  }
  await assert.rejects(f.history.begin(intent), { code: "conflict" });
  f.now.advance(MINUTE * 60);
  const swept = await f.history.sweepStaleRunning(f.now(), 30 * MINUTE);
  assert.equal(swept.entries, HISTORY_LIMIT);
  await f.history.begin(intent); // the mutation block is gone
  assert.equal((await f.history.list()).length, HISTORY_LIMIT);
});

test("a swept row whose request is still unverified stays protected: unresolved is never discarded", async () => {
  const f = await fixture();
  for (let index = 0; index < HISTORY_LIMIT; index += 1)
    await f.history.begin({
      ...intent,
      workflowId: `wf-${String(index)}`,
      workflowKind: "novamira-setup",
      workflowStatus: "running",
    });
  f.now.advance(MINUTE * 60);
  await f.history.sweepStaleRunning(f.now(), 30 * MINUTE);
  // Visible as needing attention, but still not evictable until an operator or a
  // status poll resolves the request itself.
  await assert.rejects(f.history.begin(intent), { code: "conflict" });
  const [entry] = await f.history.list();
  assert.equal(entry.workflowStatus, "failed");
  assert.equal(entry.status, "needs_verification");
});

test("sweeping validates its arguments and survives an empty journal", async () => {
  const f = await fixture();
  assert.deepEqual(await f.history.sweepStaleRunning(f.now(), MINUTE), {
    workflowIds: [],
    entries: 0,
  });
  for (const [now, age] of [
    [Number.NaN, 1],
    [1, Number.NaN],
    [1, -1],
    [Infinity, 1],
  ])
    await assert.rejects(f.history.sweepStaleRunning(now, age), {
      code: "usage_error",
    });
});

test("a journal over a database nobody migrated fails closed", async () => {
  const sql = migratedSql();
  sql.exec("DROP TABLE history");
  const journal = new SqlHistoryJournal(sql);
  await assert.rejects(journal.list(), { code: "config_error" });
  await assert.rejects(journal.begin(intent), { code: "config_error" });
});

test("a request's actor text is sanitised, never allowed to fail the write", async () => {
  // Display text taken from a token must not block that operator's dispatches.
  const f = await fixture({
    actor: () => ({
      oid: "00000000-0000-4000-8000-0000000000dd",
      upn: "o'brien\u0007@s-fx.com https://u:hunter2@evil.test/",
    }),
  });
  const id = await f.history.begin(intent);
  const entry = (await f.history.list()).find((row) => row.id === id);
  assert.equal(entry.actorOid, "00000000-0000-4000-8000-0000000000dd");
  assert.equal(
    entry.actorUpn,
    historyText(entry.actorUpn),
    "stored text is already sanitised",
  );
  assert.doesNotMatch(dump(f.sql), /hunter2|\u0007/);
  // An actor named explicitly in the input stays strictly validated.
  await assert.rejects(
    f.history.begin({
      ...intent,
      actorOid: "00000000-0000-4000-8000-0000000000dd",
      actorUpn: "x\u0007",
    }),
    { code: "config_error" },
  );
  // An empty or unusable actor is simply omitted.
  const g = await fixture({ actor: () => ({ oid: "", upn: "ann@s-fx.com" }) });
  const anonymous = await g.history.begin(intent);
  const stored = (await g.history.list()).find((row) => row.id === anonymous);
  assert.equal("actorOid" in stored, false);
  assert.equal("actorUpn" in stored, false);
});

test("a swept workflow that later finishes drops the stale failure code", async () => {
  const f = await fixture();
  await workflowRows(f, "late", 1, "accepted");
  f.now.advance(60 * MINUTE);
  await f.history.sweepStaleRunning(f.now(), 30 * MINUTE);
  let [entry] = await f.history.list();
  assert.equal(entry.workflowStatus, "failed");
  assert.equal(entry.workflowErrorCode, "internal_error");
  // The orphaned run actually completed after all.
  await f.history.finishWorkflow("late", "succeeded");
  [entry] = await f.history.list();
  assert.equal(entry.workflowStatus, "succeeded");
  assert.equal(entry.workflowErrorCode, undefined);
  // A genuine failure code is still recorded, and kept on a repeated failure.
  await f.history.finishWorkflow("late", "failed", "provider_error");
  await f.history.finishWorkflow("late", "failed");
  [entry] = await f.history.list();
  assert.equal(entry.workflowErrorCode, "provider_error");
});
