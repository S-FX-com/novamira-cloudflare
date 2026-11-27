// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The journal's two consumers, dashboard and MCP, over one persisted history.
 *
 * The journal's own state machine (begin before dispatch, retention, sweeping,
 * redaction, the workflow outcomes) is pinned against the SQL store in
 * `cloudflare-core-history.test.mjs`. What is left here is what the two
 * surfaces do with it: both write through `historyClient` with their own
 * channel, the MCP handler reads the same rows back without constructing a
 * provider client, and the history page renders a row it cannot confirm with its
 * words escaped.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { historyClient } from "../dist/history/client.js";
import { renderHistoryPage } from "../dist/web/views/history.js";
import { coreFixture } from "./cloudflare-core-support.mjs";
import { makeHandler, modernRequest, send } from "./mcp-support.mjs";

const intent = {
  profile: "production",
  provider: "kinsta",
  channel: "dashboard",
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

const call = (handler, name, args = {}) =>
  send(handler, modernRequest("tools/call", { name, arguments: args }));

test("dashboard and MCP writers share persisted history, with attribution and no provider calls for listing", async () => {
  const { history } = await coreFixture();
  let constructions = 0;
  const clientFor = (channel) => {
    constructions += 1;
    return historyClient(provider(), "production", history, () => channel);
  };
  await clientFor("dashboard").action({
    kind: "create-backup",
    envId: "env-1",
  });
  assert.equal((await history.list())[0].channel, "dashboard");

  // The MCP handler, over the very same journal.
  const { handler } = makeHandler({
    dependencies: {
      history,
      hosting: { clientFromProfile: async () => clientFor("mcp") },
    },
  });
  const created = await call(handler, "hosting_backup_create", {
    profile: "production",
    environmentId: "env-2",
  });
  assert.equal(created.status, 200, created.text);
  assert.notEqual(created.json.result.isError, true, created.text);

  const before = constructions;
  const listed = await call(handler, "hosting_history_list", {
    profile: "production",
  });
  assert.match(listed.text, /env-2/);
  assert.deepEqual(
    (await history.list()).map((row) => row.channel),
    ["mcp", "dashboard"],
  );
  assert.equal(
    constructions,
    before,
    "listing history built no provider client",
  );
});

test("history view explains uncertainty and escapes targets", () => {
  const markup = renderHistoryPage([
    {
      ...intent,
      profile: "<script>bad</script>",
      id: "test",
      status: "needs_verification",
      startedAt: "2026-09-08T12:00:00.000Z",
      updatedAt: "2026-09-08T12:00:00.000Z",
    },
  ]).markup;
  assert.match(markup, /Some results could not be confirmed/);
  assert.match(markup, /&lt;script&gt;/);
  assert.doesNotMatch(markup, /<script>bad/);
  assert.match(markup, /does not check the provider or repeat operations/);
  assert.doesNotMatch(markup, /<table/);
  assert.match(markup, /Technical details/);
  assert.doesNotMatch(markup, /Completion has not been confirmed/);
  assert.match(markup, /Copy report/);
});
