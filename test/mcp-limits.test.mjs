// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TOOL_LIMITS,
  createRateLimiter,
} from "../dist/mcp/rate-limit.js";
import {
  actorWith,
  makeHandler,
  modernRequest,
  send,
  toolPayload,
} from "./mcp-support.mjs";

const read = (handler, actor) =>
  send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    }),
    actor,
  );

const write = (handler, actor) =>
  send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_backup_create",
      arguments: { profile: "production", environmentId: "env-target" },
    }),
    actor,
  );

test("tool calls are rate limited per grant, reads and writes separately, as a retryable tool error", async () => {
  let clock = 1_000_000;
  const toolRateLimiter = createRateLimiter({
    rules: {
      tool_read: { windowMs: 60_000, perKey: 2, global: 100 },
      tool_write: { windowMs: 60_000, perKey: 1, global: 100 },
    },
    now: () => clock,
  });
  const { handler, events, calls } = makeHandler({
    dependencies: { toolRateLimiter },
  });
  assert.equal((await read(handler)).json.result.isError, undefined);
  assert.equal((await read(handler)).json.result.isError, undefined);
  const limited = await read(handler);
  assert.equal(limited.status, 200);
  assert.equal(limited.json.result.isError, true);
  const payload = toolPayload(limited);
  assert.equal(payload.code, "rate_limited");
  assert.equal(payload.retryable, true);
  assert.match(payload.message, /Wait 60 seconds/u);
  assert.equal(events.at(-1).outcome, "rate_limited");

  // Writes have their own, lower budget; another grant has its own too.
  assert.equal((await write(handler)).json.result.isError, undefined);
  assert.equal(toolPayload(await write(handler)).code, "rate_limited");
  const other = { ...actorWith(), grantId: "grant-other-000000" };
  assert.equal((await read(handler, other)).json.result.isError, undefined);
  // The limited call never reached a provider; the window resets.
  assert.equal(calls.filter((entry) => entry.action).length, 1);
  clock += 61_000;
  assert.equal((await read(handler)).json.result.isError, undefined);
});

test("a call without its scope is refused before it can spend any budget", async () => {
  const toolRateLimiter = createRateLimiter({
    rules: { tool_write: { windowMs: 60_000, perKey: 1, global: 100 } },
    now: () => 1_000_000,
  });
  const { handler } = makeHandler({ dependencies: { toolRateLimiter } });
  const readOnly = actorWith(["hq:read"]);
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await write(handler, readOnly)).status, 403);
  }
  assert.equal((await write(handler)).json.result.isError, undefined);
});

test("the default tool limits are conservative and keyed by the two tool classes", () => {
  assert.deepEqual(Object.keys(DEFAULT_TOOL_LIMITS).sort(), [
    "tool_read",
    "tool_write",
  ]);
  assert.ok(
    DEFAULT_TOOL_LIMITS.tool_write.perKey <=
      DEFAULT_TOOL_LIMITS.tool_read.perKey,
  );
  assert.ok(DEFAULT_TOOL_LIMITS.tool_write.perKey <= 30);
});
