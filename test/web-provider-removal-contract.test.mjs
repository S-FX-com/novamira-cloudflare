// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * "Remove hosting account" is two requests: a review that mints a one-use
 * confirmation, then the confirmed removal. The route table (and so every
 * handler factory) is rebuilt for each request, so the confirmation has to live
 * in a service the app builds once. These tests drive both requests through the
 * real app (`dispatch`), so each one gets a route table of its own, which is
 * exactly the situation a plan kept in a handler closure would fail in.
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actorKey } from "../dist/cloudflare/actor.js";
import { renderHtml } from "../dist/web/html.js";
import {
  MAX_PENDING_PER_ACTOR,
  REMOVAL_PLAN_TTL_MS,
  createMemoryRemovalPlans,
  createStoredRemovalPlans,
} from "../dist/web/services/removal-plans.js";
import {
  GRACE_OID,
  TOKEN,
  TOKEN_HEADER,
  actor,
  clock,
  fixture,
  request,
} from "./web-app-support.mjs";

const UNIFORM = /expired or was already used/;

/** Run an SSE response against a recorder. */
async function drain(response) {
  assert.equal(response.kind, "sse");
  const patches = [];
  await response.run({
    patchSignals() {},
    patchElements: (markup, options) => {
      patches.push({
        selector: options.selectorId,
        html: renderHtml(markup),
      });
    },
    close() {},
  });
  const main =
    patches.findLast((patch) => patch.selector === "main")?.html ?? "";
  const toast =
    patches.findLast((patch) => patch.selector === "toast")?.html ?? "";
  return {
    main,
    toast,
    // The providers page shows a notice inline, not in the toast.
    text: `${main}\n${toast}`,
    notice: /<div class="notice[^"]*">(.*?)<\/div>/s.exec(main)?.[1] ?? "",
  };
}

async function world(options = {}) {
  const calls = [];
  const diagnostics = [];
  const now = options.now ?? clock();
  const f = await fixture({
    now,
    ...(options.removalPlans === undefined
      ? {}
      : { removalPlans: options.removalPlans }),
    onDiagnostic: (label, payload) => {
      diagnostics.push({ label, payload });
    },
    services: {
      providers: {
        remove: async (name) => {
          calls.push(`hosting:${name}`);
          if (options.fail)
            throw new Error("the configuration could not be written");
          return { name };
        },
      },
    },
  });
  /** One request: a fresh route table, the way production serves it. */
  const post = async (query, overrides) =>
    drain(
      await f.app.dispatch(
        request(`/_dashboard/providers/remove?${query}`, {
          method: "POST",
          headers: { [TOKEN_HEADER]: TOKEN },
          body: "{}",
        }),
        overrides,
      ),
    );
  const review = async (profile = "hosting", overrides) => {
    const out = await post(`profile=${profile}`, overrides);
    return {
      ...out,
      id: out.main.match(/confirmation=([A-Za-z0-9_-]+)/)?.[1],
    };
  };
  return { f, calls, diagnostics, now, post, review };
}

const grace = { actor: actor({ oid: GRACE_OID, upn: "grace@s-fx.com" }) };

test("hosting removal is reviewed first, says websites are not deleted, and the confirm request removes it", async () => {
  const w = await world();
  try {
    const { main, id } = await w.review();
    assert.ok(id, "the review mints a one-use confirmation");
    assert.equal(id.length, 43, "32 random bytes, base64url");
    assert.ok(
      main.includes("Your websites and installed plugins will not be deleted."),
    );
    // The review is the whole first request: nothing is removed.
    assert.deepEqual(w.calls, []);
    // The removed site-connection choice is not offered, and not accepted.
    for (const gone of ["remove_sites", "linked sites", "this computer"])
      assert.ok(!main.includes(gone), gone);

    // A second, separate request: a different route table, the same plan.
    const confirmed = await w.post(`profile=hosting&confirmation=${id}`);
    assert.deepEqual(w.calls, ["hosting:hosting"]);
    assert.match(confirmed.text, /hosting removed\./);
  } finally {
    await w.f.cleanup();
  }
});

test("a confirmation removes the account exactly once", async () => {
  const w = await world();
  try {
    const { id } = await w.review();
    const query = `profile=hosting&confirmation=${id}`;
    await w.post(query);
    const again = await w.post(query);
    assert.deepEqual(w.calls, ["hosting:hosting"]);
    assert.match(again.text, UNIFORM);
    assert.doesNotMatch(again.text, /removed\./);
  } finally {
    await w.f.cleanup();
  }
});

test("a confirmation cannot be replayed against another account, and the mismatch burns it", async () => {
  const w = await world();
  try {
    const { id } = await w.review("hosting");
    const wrong = await w.post(`profile=other&confirmation=${id}`);
    assert.deepEqual(w.calls, []);
    assert.match(wrong.text, UNIFORM);
    // Even the right account needs a new review now.
    const right = await w.post(`profile=hosting&confirmation=${id}`);
    assert.deepEqual(w.calls, []);
    assert.match(right.text, UNIFORM);
  } finally {
    await w.f.cleanup();
  }
});

test("a failed removal reports the failure and the confirmation is not reusable", async () => {
  const w = await world({ fail: true });
  try {
    const { id } = await w.review();
    const first = await w.post(`profile=hosting&confirmation=${id}`);
    assert.notEqual(first.notice, "", "the failure is shown");
    assert.doesNotMatch(first.text, /removed\./);
    const second = await w.post(`profile=hosting&confirmation=${id}`);
    assert.match(second.text, UNIFORM);
    assert.deepEqual(w.calls, ["hosting:hosting"], "attempted exactly once");
  } finally {
    await w.f.cleanup();
  }
});

test("another member cannot confirm a review they did not plan, and that attempt burns it", async () => {
  const w = await world();
  try {
    const { id } = await w.review("hosting"); // Ada plans
    const stolen = await w.post(`profile=hosting&confirmation=${id}`, grace);
    assert.deepEqual(w.calls, [], "Grace removed nothing");
    assert.match(stolen.text, UNIFORM);
    // The planner is not helped either: a guessed or leaked id is spent.
    const planner = await w.post(`profile=hosting&confirmation=${id}`);
    assert.deepEqual(w.calls, []);
    assert.match(planner.text, UNIFORM);
  } finally {
    await w.f.cleanup();
  }
});

test("a review expires after five minutes", async () => {
  const w = await world();
  try {
    const fresh = await w.review();
    w.now.advance(REMOVAL_PLAN_TTL_MS - 1);
    await w.post(`profile=hosting&confirmation=${fresh.id}`);
    assert.deepEqual(w.calls, ["hosting:hosting"], "still valid just before");

    const stale = await w.review();
    w.now.advance(REMOVAL_PLAN_TTL_MS);
    const late = await w.post(`profile=hosting&confirmation=${stale.id}`);
    assert.deepEqual(w.calls, ["hosting:hosting"], "nothing more was removed");
    assert.match(late.text, UNIFORM);
  } finally {
    await w.f.cleanup();
  }
});

test("unknown, malformed, used, expired and someone else's ids all fail with one and the same message", async () => {
  const w = await world();
  try {
    const messages = new Set();
    const planned = await w.review();
    const used = await w.review();
    await w.post(`profile=hosting&confirmation=${used.id}`);
    const expired = await w.review();
    w.now.advance(REMOVAL_PLAN_TTL_MS + 1);
    const foreign = await w.review("hosting", grace);
    for (const [label, id, overrides] of [
      ["unknown", "A".repeat(43)],
      ["malformed", "not-an-id"],
      ["used", used.id],
      ["expired", expired.id],
      ["someone else's", foreign.id],
      ["planned by the same member but for the wrong profile", planned.id],
    ]) {
      const profile = label.includes("wrong profile") ? "other" : "hosting";
      const out = await w.post(
        `profile=${profile}&confirmation=${id}`,
        overrides,
      );
      assert.match(out.text, UNIFORM, label);
      messages.add(out.notice);
    }
    assert.equal(messages.size, 1, "the answers are indistinguishable");
    assert.deepEqual(
      w.calls,
      ["hosting:hosting"],
      "only the one valid removal",
    );
  } finally {
    await w.f.cleanup();
  }
});

test("pending reviews are capped per member and one member cannot crowd out another", async () => {
  const w = await world();
  try {
    for (let index = 0; index < MAX_PENDING_PER_ACTOR; index += 1) {
      const { id } = await w.review(`account-${String(index)}`);
      assert.ok(id, `review ${String(index)}`);
    }
    const refused = await w.review("one-too-many");
    assert.equal(refused.id, undefined);
    assert.match(refused.text, /Too many pending removal reviews/);
    assert.ok(w.diagnostics.some((entry) => entry.payload.code === "conflict"));
    // Another member is unaffected.
    const other = await w.review("hosting", grace);
    assert.ok(other.id);
    // Expired reviews do not count against the cap.
    w.now.advance(REMOVAL_PLAN_TTL_MS + 1);
    assert.ok((await w.review("fresh")).id);
  } finally {
    await w.f.cleanup();
  }
});

test("a review hands back only the handle, the account name and the expiry", async () => {
  const plans = createMemoryRemovalPlans({ now: () => 1_000 });
  const planned = await plans.plan(actor(), "hosting");
  assert.deepEqual(Object.keys(planned).sort(), [
    "confirmation",
    "expiresAt",
    "profile",
  ]);
  assert.equal(planned.expiresAt, 1_000 + REMOVAL_PLAN_TTL_MS);
  assert.equal(planned.profile, "hosting");
});

/* -------------------------------------------------------------------------- */
/* The durable variant                                                         */
/* -------------------------------------------------------------------------- */

test("the confirmation-store variant behaves the same, and a plan survives the app being rebuilt", async () => {
  const w = await world({
    removalPlans: ({ runtime }) =>
      createStoredRemovalPlans(runtime.confirmations),
  });
  try {
    const { id } = await w.review();
    assert.ok(id);
    // The plan is a row in the durable store, bound to the planner, with only
    // the account name as payload and only the hash of the id stored.
    const [row] = w.f.sql.exec("SELECT * FROM confirmations").toArray();
    assert.equal(row.kind, "provider-removal");
    assert.equal(row.actor_key, actorKey(actor()));
    assert.deepEqual(JSON.parse(row.payload_json), { profile: "hosting" });
    assert.ok(!JSON.stringify(row).includes(id), "the raw id is never stored");

    const stolen = await w.post(`profile=hosting&confirmation=${id}`, grace);
    assert.match(stolen.text, UNIFORM);
    assert.deepEqual(w.calls, []);
    assert.equal(
      w.f.sql.exec("SELECT * FROM confirmations").toArray().length,
      0,
      "the failed attempt burned it",
    );

    const again = await w.review();
    await w.post(`profile=hosting&confirmation=${again.id}`);
    assert.deepEqual(w.calls, ["hosting:hosting"]);
    const replay = await w.post(`profile=hosting&confirmation=${again.id}`);
    assert.match(replay.text, UNIFORM);
    assert.deepEqual(w.calls, ["hosting:hosting"]);

    // Wrong account: burned.
    const third = await w.review("hosting");
    await w.post(`profile=other&confirmation=${third.id}`);
    const afterwards = await w.post(`profile=hosting&confirmation=${third.id}`);
    assert.match(afterwards.text, UNIFORM);
    assert.deepEqual(w.calls, ["hosting:hosting"]);

    // Expiry.
    const old = await w.review();
    w.now.advance(REMOVAL_PLAN_TTL_MS + 1);
    const late = await w.post(`profile=hosting&confirmation=${old.id}`);
    assert.match(late.text, UNIFORM);
    assert.deepEqual(w.calls, ["hosting:hosting"]);
  } finally {
    await w.f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* No other handler keeps state across requests                                */
/* -------------------------------------------------------------------------- */

test("no handler keeps state in a closure or a module variable", async () => {
  const root = fileURLToPath(new URL("../src/web/handlers/", import.meta.url));
  for (const name of await readdir(root)) {
    if (!name.endsWith(".ts")) continue;
    const code = (await readFile(join(root, name), "utf8"))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    // An empty collection is somewhere to put things between requests.
    assert.doesNotMatch(
      code,
      /new\s+(Map|Set|WeakMap|WeakSet)(<[^>(]*>)?\(\s*\)/,
      `${name} creates an empty collection`,
    );
    // A module-level `let` is shared by every request of an isolate.
    assert.doesNotMatch(code, /^let\s/m, `${name} has a module-level let`);
    assert.doesNotMatch(code, /^var\s/m, `${name} has a module-level var`);
  }
});
