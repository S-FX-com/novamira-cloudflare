// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { MCP_GUIDE, MCP_INSTRUCTIONS } from "../dist/mcp/guidance.js";
import { HQ_SCOPES } from "../dist/mcp/scopes.js";
import { createToolRegistry } from "../dist/mcp/tools/index.js";
import { makeHandler } from "./mcp-support.mjs";

const toolNames = createToolRegistry(makeHandler().dependencies).map(
  (tool) => tool.name,
);

test("the guidance is hosting-only: it names no WordPress ability and no removed tool", () => {
  for (const text of [MCP_INSTRUCTIONS, MCP_GUIDE]) {
    assert.match(text, /never holds WordPress site credentials/u);
    assert.match(text, /cannot run WordPress abilities/u);
    assert.doesNotMatch(text, /\bwordpress_[a-z_]+/u);
    assert.doesNotMatch(text, /novamira_hq_(cli|site|hosting|sites)/u);
    assert.doesNotMatch(text, /\bhq:admin\b/u);
  }
  assert.ok(MCP_GUIDE.startsWith(MCP_INSTRUCTIONS));
});

test("every tool the guide names exists, and the guide covers the new tools", () => {
  const named = new Set(MCP_GUIDE.match(/\bhosting_[a-z_]+/gu) ?? []);
  for (const name of named) {
    assert.ok(
      toolNames.includes(name),
      `${name} is named in the guide but not registered`,
    );
  }
  for (const required of [
    "hosting_job_get",
    "hosting_novamira_setup",
    "hosting_environment_push_plan",
    "hosting_backup_restore_plan",
    "hosting_cache_clear",
    "hosting_push_routes_list",
  ]) {
    assert.ok(named.has(required), required);
  }
});

test("the guide explains scopes, jobs and the one-use confirmation", () => {
  for (const scope of HQ_SCOPES) {
    assert.ok(MCP_GUIDE.includes(scope), scope);
  }
  assert.match(MCP_INSTRUCTIONS, /insufficient_scope/u);
  assert.match(MCP_INSTRUCTIONS, /one-use confirmation/u);
  assert.match(MCP_INSTRUCTIONS, /hosting_job_get/u);
  assert.match(MCP_GUIDE, /needs_verification/u);
  assert.match(MCP_GUIDE, /Accepted is not completed/u);
  assert.match(MCP_GUIDE, /Never expose secrets/u);
});
