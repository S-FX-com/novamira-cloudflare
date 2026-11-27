// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A Workspace whose services cannot be composed (a bad MCP setting, a bad
 * master key) answers 503 and logs the SETTING NAMES, never a value; it does not
 * throw out of the constructor (which would reset the object on every request).
 */

import assert from "node:assert/strict";
import test from "node:test";

import { composedWorld } from "./cloudflare-composition-support.mjs";

test("a bad MCP setting fails the boot closed: 503 on every request, the problem named, the value never logged", async () => {
  const world = await composedWorld({
    env: { MCP_ALLOWED_ORIGINS: "SENTINEL-not-an-origin" },
  });
  assert.equal(world.composition, undefined, "no services were composed");
  const response = await world.workspace.fetch(
    new Request("https://hq.s-fx.com/"),
  );
  assert.equal(response.status, 503);
  await response.text();
  const failed = world.logs.find((e) => e.event === "workspace.boot_failed");
  assert.ok(failed, "the boot failure is logged");
  assert.match(failed.reason, /MCP_ALLOWED_ORIGINS/u);
  assert.ok(!JSON.stringify(world.logs).includes("SENTINEL-not-an-origin"));
  // Every RPC refuses, isGrantActive fails closed.
  await assert.rejects(
    world.workspace.killPrincipal({ principalKey: "a:b", by: "system" }),
  );
  assert.equal(
    await world.workspace.isGrantActive({ grantId: "g", principalKey: "a:b" }),
    false,
  );
  assert.deepEqual(await world.workspace.resolveAdminSession("x".repeat(43)), {
    ok: false,
  });
});

test("a bad master key fails the boot closed with the real services too", async () => {
  const world = await composedWorld({
    env: { MASTER_KEY_V1: "not-base64-!!" },
  });
  const response = await world.workspace.fetch(
    new Request("https://hq.s-fx.com/"),
  );
  assert.equal(response.status, 503);
  assert.ok(
    world.logs.some(
      (e) =>
        e.event === "workspace.boot_failed" &&
        e.errorName === "CredentialCryptoError",
    ),
  );
});
