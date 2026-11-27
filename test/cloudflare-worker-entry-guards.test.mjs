// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The guards run in front of the OAuth library for the browser-facing OAuth
 * routes too: `Origin` and `Sec-Fetch-Site` are not checked by the front (it
 * checks `Host` only), so `POST /authorize` from another site must be stopped
 * before the library or the consent handler sees it.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { ORIGIN, entryWorld } from "./cloudflare-worker-entry-support.mjs";

test("POST /authorize from another site or origin never reaches the library, the consent handler or KV", async (t) => {
  const w = await entryWorld(t);
  const body = new URLSearchParams({
    handle: "x",
    decision: "approve",
  }).toString();
  for (const headers of [
    { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    { origin: "null", "sec-fetch-site": "cross-site" },
    { origin: ORIGIN, "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" },
    // `Origin: null` is allowed for the admin forms and logout, NOT for the consent form.
    {
      origin: "null",
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "navigate",
    },
  ]) {
    const response = await w.fetch(
      new Request(`${ORIGIN}/authorize`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body,
      }),
    );
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(await response.text(), "Request rejected.");
  }
  assert.equal(w.kv.writes, 0);
  assert.deepEqual(w.fetchLog.requests, [], "no client metadata was fetched");
});
