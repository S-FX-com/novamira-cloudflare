// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The composition root over the real service layer, with only the platform
 * edge faked (`test/helpers/fake-kinsta.mjs`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ALICE,
  SECRET,
  composedWorld,
  dumpDatabase,
  readAll,
} from "./cloudflare-composition-support.mjs";

test("the dashboard renders for a signed-in user, behind the first-run acknowledgement", async () => {
  const world = await composedWorld();
  const first = await readAll(await world.dashboard("/"));
  assert.equal(first.status, 200);
  assert.match(first.headers.get("content-type"), /text\/html/u);
  // The page carries the session-derived CSRF token (the root data-signals).
  const session = await world.signIn(ALICE);
  assert.ok(first.text.includes(session.csrf));
  assert.equal(await world.acknowledge(), 200);
  const sites = await readAll(await world.dashboard("/sites"));
  assert.equal(sites.status, 200);
  assert.match(sites.text, /Novamira HQ/u);
});

test("saving a provider stores the secret encrypted and never echoes it", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  const saved = await world.saveProvider();
  assert.equal(saved.status, 200);
  assert.ok(
    !saved.text.includes(SECRET),
    "the response must not echo the secret",
  );
  const profile = world.rows(
    "SELECT name, provider, created_by FROM hosting_profiles",
  );
  assert.deepEqual(profile, [
    { name: "kinsta-main", provider: "kinsta", created_by: ALICE.oid },
  ]);
  assert.ok(
    !dumpDatabase(world).includes(SECRET),
    "no table holds the plaintext secret",
  );
  const credentials = world.rows("SELECT * FROM credentials");
  assert.equal(credentials.length, 1);
});
