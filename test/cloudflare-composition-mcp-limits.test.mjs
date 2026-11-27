// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two wirings of `services.ts` that a regression would silently loosen: the MCP
 * `Origin` allow-list (the SAME list the Worker bridge uses, parsed from
 * `MCP_ALLOWED_ORIGINS`) and the per-grant tool rate limiter.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALICE,
  composedWorld,
  readAll,
} from "./cloudflare-composition-support.mjs";

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

const toolsList = (world, grant, origin) =>
  world.mcp(
    grant,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: META },
    },
    {
      headers: {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/list",
        ...(origin === undefined ? {} : { origin }),
      },
    },
  );

test("MCP_ALLOWED_ORIGINS reaches the handler: a listed origin and the public origin pass, a foreign one is 403, none is fine", async () => {
  const world = await composedWorld({
    env: { MCP_ALLOWED_ORIGINS: "http://localhost:6274" },
  });
  const grant = await world.grant(ALICE, "g-origin", ["hq:read"]);
  const outcomes = {};
  for (const [name, origin] of Object.entries({
    none: undefined,
    public: "https://hq.s-fx.com",
    listed: "http://localhost:6274",
    foreign: "https://evil.example",
    nullOrigin: "null",
    sibling: "http://localhost:6275",
  })) {
    const response = await toolsList(world, grant, origin);
    outcomes[name] = response.status;
    await response.text();
  }
  assert.deepEqual(outcomes, {
    none: 200,
    public: 200,
    listed: 200,
    foreign: 403,
    nullOrigin: 403,
    sibling: 403,
  });

  // Without the setting, the listed origin is refused.
  const plain = await composedWorld();
  const plainGrant = await plain.grant(ALICE, "g-origin", ["hq:read"]);
  const refused = await toolsList(plain, plainGrant, "http://localhost:6274");
  assert.equal(refused.status, 403);
  await refused.text();
});

test("tool calls are rate limited per grant (the read budget; the window rolls over)", async () => {
  const world = await composedWorld();
  const grant = await world.grant(ALICE, "g-rate", ["hq:read", "hq:backup"]);
  let limited = 0;
  let served = 0;
  for (let id = 1; id <= 125; id += 1) {
    const response = await world.callTool(
      grant,
      "hosting_profiles_list",
      {},
      id,
    );
    const body = await readAll(response);
    if (/rate_limited/u.test(body.text)) limited += 1;
    else served += 1;
  }
  assert.equal(served, 120, "the read budget is 120 per minute per grant");
  assert.equal(limited, 5);

  // A different grant has its own budget.
  const other = await world.grant(ALICE, "g-rate-2", ["hq:read"]);
  const fresh = await readAll(
    await world.callTool(other, "hosting_profiles_list", {}, 1),
  );
  assert.ok(!/rate_limited/u.test(fresh.text));

  // The window rolls over.
  world.clock.advance(61_000);
  const again = await readAll(
    await world.callTool(grant, "hosting_profiles_list", {}, 999),
  );
  assert.ok(!/rate_limited/u.test(again.text));
});
