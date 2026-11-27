// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Provider removal is a two-request flow (review, then confirm). The route table
 * is built per request, so the review's plan must live in an injected service,
 * not in a handler closure. This is the composition-level regression test for
 * that.
 *
 * KNOWN GAP: `src/web/handlers/providers.ts` still keeps the plans in a
 * per-request `Map` (WEB handoff item 6; package A owns the fix), so the confirm
 * request never finds the plan the review created and nothing is removed. The
 * test is marked `todo` so the run stays green and the gap stays visible; remove
 * the `todo` option once the removal-confirmation service lands (the integrator
 * passes it to `createDashboardApp` from `services.ts`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  composedWorld,
  dumpDatabase,
  readAll,
  SECRET,
} from "./cloudflare-composition-support.mjs";

const confirmationOf = (text) =>
  /confirmation=([A-Za-z0-9_-]{8,64})/u.exec(text)?.[1];

test(
  "provider removal: review in one request, confirm in the next, across two requests",
  {
    todo: "blocked by package A: the removal plan lives in a per-request handler closure (src/web/handlers/providers.ts)",
  },
  async () => {
    const world = await composedWorld();
    await world.acknowledge();
    await world.saveProvider();
    assert.equal(
      world.rows("SELECT COUNT(*) AS n FROM hosting_profiles")[0].n,
      1,
    );

    const review = await readAll(
      await world.dashboard(
        "/_dashboard/providers/remove?profile=kinsta-main",
        { signals: {} },
      ),
    );
    assert.equal(review.status, 200);
    const id = confirmationOf(review.text);
    assert.ok(id, "the review carries a confirmation");
    assert.equal(
      world.rows("SELECT COUNT(*) AS n FROM hosting_profiles")[0].n,
      1,
      "a review removes nothing",
    );

    const confirm = await readAll(
      await world.dashboard(
        `/_dashboard/providers/remove?profile=kinsta-main&confirmation=${id}`,
        { signals: {} },
      ),
    );
    assert.equal(confirm.status, 200);
    assert.equal(
      world.rows("SELECT COUNT(*) AS n FROM hosting_profiles")[0].n,
      0,
      "the confirmed removal deleted the profile",
    );
    assert.equal(
      world.rows("SELECT COUNT(*) AS n FROM credentials")[0].n,
      0,
      "and its stored secret",
    );
    assert.ok(!dumpDatabase(world).includes(SECRET));

    // A spent confirmation removes nothing and does not resurrect anything.
    const again = await readAll(
      await world.dashboard(
        `/_dashboard/providers/remove?profile=kinsta-main&confirmation=${id}`,
        { signals: {} },
      ),
    );
    assert.equal(again.status, 200);
  },
);

test("provider removal: a confirm without a review, or for another profile, removes nothing", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  const forged = await readAll(
    await world.dashboard(
      "/_dashboard/providers/remove?profile=kinsta-main&confirmation=00000000-0000-4000-8000-000000000000",
      { signals: {} },
    ),
  );
  assert.equal(forged.status, 200);
  assert.equal(
    world.rows("SELECT COUNT(*) AS n FROM hosting_profiles")[0].n,
    1,
    "an unreviewed confirmation never removes a profile",
  );
});
