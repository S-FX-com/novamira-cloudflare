// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRemoveHandler } from "../dist/web/handlers/providers.js";
import { renderHtml } from "../dist/web/html.js";

function fixture({ fail = false } = {}) {
  const calls = [];
  const handler = createProviderRemoveHandler({
    token: "token",
    loadConfigView: async () => ({ profiles: [], pushes: [], version: "test" }),
    providers: {
      remove: async (name) => {
        calls.push(`hosting:${name}`);
        if (fail) throw new Error("the configuration could not be written");
        return { name };
      },
    },
    // Removing a hosting account touches hosting only: there is no inventory
    // round and no site connection to ask about, so a call here is a bug.
    sites: {
      list: async () => {
        calls.push("inventory");
        throw new Error("removal must not list sites");
      },
    },
  });
  const invoke = async (query) => {
    let markup = "";
    const response = handler({
      query: new URLSearchParams(query),
      body: async () => "{}",
      signal: new AbortController().signal,
    });
    await response.run({
      patchSignals() {},
      patchElements: (html, options) => {
        if (options.selectorId === "main") markup = renderHtml(html);
      },
      close() {},
    });
    return markup;
  };
  const review = async (profile = "hosting") => {
    const markup = await invoke(`profile=${profile}`);
    assert.deepEqual(calls, []);
    return { markup, id: markup.match(/confirmation=([a-f0-9-]+)/)?.[1] };
  };
  return { calls, invoke, review };
}

test("hosting removal is reviewed first and says that websites are not deleted", async () => {
  const f = fixture();
  const { markup, id } = await f.review();
  assert.ok(id, "the review mints a one-use confirmation");
  assert.ok(
    markup.includes("Your websites and installed plugins will not be deleted."),
  );
  // The review is the whole first call: nothing is removed, nothing is listed.
  assert.deepEqual(f.calls, []);
  // The removed site-connection choice is not offered, and not accepted.
  for (const gone of ["remove_sites", "linked sites", "this computer"])
    assert.ok(!markup.includes(gone), gone);
  await f.invoke(`profile=hosting&confirmation=${id}`);
  assert.deepEqual(f.calls, ["hosting:hosting"]);
});

test("a confirmation removes the account exactly once", async () => {
  const f = fixture();
  const { id } = await f.review();
  const query = `profile=hosting&confirmation=${id}`;
  await f.invoke(query);
  const again = await f.invoke(query);
  assert.deepEqual(f.calls, ["hosting:hosting"]);
  assert.ok(again.length === 0 || !again.includes("removed."));
});

test("a confirmation cannot be replayed against another account", async () => {
  const f = fixture();
  const { id } = await f.review("hosting");
  await f.invoke(`profile=other&confirmation=${id}`);
  assert.deepEqual(f.calls, []);
  // The mismatch burned it: even the right account needs a new review.
  await f.invoke(`profile=hosting&confirmation=${id}`);
  assert.deepEqual(f.calls, []);
});

test("a failed removal reports the failure and is not retried", async () => {
  const f = fixture({ fail: true });
  const { id } = await f.review();
  await f.invoke(`profile=hosting&confirmation=${id}`);
  await f.invoke(`profile=hosting&confirmation=${id}`);
  assert.deepEqual(f.calls, ["hosting:hosting"]);
});
