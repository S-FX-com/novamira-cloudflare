// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The MCP handler's own grant check (`grants.isGrantActive`, built in
 * `services.ts`), exercised DIRECTLY: the Workspace shell checks the grant too,
 * so these calls bypass it to prove the handler does not rely on it.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALICE,
  BOB,
  TID,
  composedWorld,
  keyOf,
} from "./cloudflare-composition-support.mjs";

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

function toolsList() {
  return new Request("https://hq.s-fx.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: META },
    }),
  });
}

const actorOf = (identity, grantId, scopes = ["hq:read"]) => ({
  oid: identity.oid,
  tid: TID,
  channel: "mcp",
  clientId: "client-1",
  grantId,
  scopes,
});

const handle = (world, actor) =>
  world.composition.mcp.handle(toolsList(), {
    actor,
    signal: new AbortController().signal,
  });

test("the handler accepts a live grant and refuses every other state on its own", async () => {
  const world = await composedWorld();
  const grant = await world.grant(ALICE, "g-live", ["hq:read"], {
    expiresAt: world.clock.now() + 60_000,
  });
  assert.equal((await handle(world, actorOf(ALICE, "g-live"))).status, 200);

  // Another ADMITTED principal (Bob has signed in) cannot use Alice's grant.
  await world.signIn(BOB);
  // Unknown grant, a grant of another principal, no grant id at all.
  assert.equal((await handle(world, actorOf(ALICE, "g-unknown"))).status, 401);
  assert.equal((await handle(world, actorOf(BOB, "g-live"))).status, 401);
  const noGrant = actorOf(ALICE, "g-live");
  delete noGrant.grantId;
  assert.equal((await handle(world, noGrant)).status, 401);

  // Expired.
  world.clock.advance(61_000);
  assert.equal((await handle(world, actorOf(ALICE, "g-live"))).status, 401);
  assert.ok(grant);
});

test("the handler refuses a grant whose principal was disabled, and one that predates a re-enable", async () => {
  const world = await composedWorld();
  await world.grant(ALICE, "g-1", ["hq:read"]);
  assert.equal((await handle(world, actorOf(ALICE, "g-1"))).status, 200);
  world.clock.advance(1_000);
  world.workspace.stores.runtime.principals.disable(keyOf(ALICE), "test");
  assert.equal(
    (await handle(world, actorOf(ALICE, "g-1"))).status,
    401,
    "a disabled principal's grant is dead in the handler itself",
  );
  world.workspace.stores.runtime.principals.enable(keyOf(ALICE));
  assert.equal(
    (await handle(world, actorOf(ALICE, "g-1"))).status,
    401,
    "re-enabling does not resurrect a grant created before the revocation",
  );
});
