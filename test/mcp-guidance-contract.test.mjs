// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { listAllSites } from "../dist/mcp/inventory.js";
import { MCP_GUIDE, MCP_INSTRUCTIONS } from "../dist/mcp/guidance.js";

function dependencies({ hostingFails = false, noHosting = false } = {}) {
  const calls = [];
  return {
    calls,
    store: {
      listHostingProfiles: async () =>
        noHosting
          ? []
          : ["first", "second"].map((name) => ({
              name,
              profile: { provider: "kinsta" },
            })),
    },
    hosting: {
      clientFromProfile: async (account) => {
        if (hostingFails && account === "first")
          throw Error("secret provider error");
        return {
          listSites: async (options) => {
            calls.push({ account, ...options });
            return [
              {
                name: "same",
                url: "https://hosting.example",
                environments: [],
              },
            ];
          },
        };
      },
    },
  };
}

test("MCP guidance is hosting-only and does not depend on a terminal skill", () => {
  assert.match(MCP_INSTRUCTIONS, /never holds WordPress site credentials/);
  assert.match(MCP_INSTRUCTIONS, /one-use confirmation ID/);
  assert.match(MCP_GUIDE, /every MCP client/);
  assert.match(MCP_GUIDE, /do not need a terminal/);
  assert.match(MCP_GUIDE, /untrusted/);
  assert.match(MCP_GUIDE, /plan, user review/);
  assert.match(MCP_GUIDE, /never ask the user to paste a hosting credential/i);
  // The tools of the removed WordPress and site-connection surface are not
  // advertised, and neither is setup until it returns as a job-backed tool.
  for (const text of [MCP_INSTRUCTIONS, MCP_GUIDE])
    assert.doesNotMatch(
      text,
      /novamira_hq_|wordpress_[a-z]+|hosting_novamira_setup|Claude Desktop/,
    );
});

test("hosting inventory retains every account without name-based merging", async () => {
  const deps = dependencies();
  const result = await listAllSites(deps);
  assert.equal(result.complete, true);
  assert.equal(result.sources.length, 2);
  assert.deepEqual(
    result.sources.map((source) => source.account),
    ["first", "second"],
  );
  assert.deepEqual(deps.calls, [
    { account: "first", includeEnvironments: true },
    { account: "second", includeEnvironments: true },
  ]);
});

test("a failed hosting account does not hide other accounts and leaks nothing", async () => {
  const result = await listAllSites(dependencies({ hostingFails: true }));
  assert.equal(result.complete, false);
  assert.deepEqual(
    result.sources.map((source) => source.status),
    ["unavailable", "ok"],
  );
  assert.doesNotMatch(JSON.stringify(result), /secret provider error/);
});

test("an empty configuration is a complete, empty inventory", async () => {
  const result = await listAllSites(dependencies({ noHosting: true }));
  assert.equal(result.complete, true);
  assert.deepEqual(result.sources, [
    { source: "hosting", status: "ok", data: [] },
  ]);
});

test("a configuration failure is reported as incomplete without its detail", async () => {
  const deps = dependencies();
  deps.store.listHostingProfiles = async () => {
    throw Error("private path");
  };
  const result = await listAllSites(deps);
  assert.equal(result.complete, false);
  assert.equal(result.sources[0].status, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /private path/);
});
