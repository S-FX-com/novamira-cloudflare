// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Hosting history page shows who acted. Display only: the UPN when the entry
 * has one, else the short object id; the full object id is never printed, and
 * the pasteable technical report does not carry it either.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { actorKey } from "../dist/cloudflare/actor.js";
import { renderHtml } from "../dist/web/html.js";
import {
  historyActorLabel,
  actorLabel,
  shortOid,
} from "../dist/web/identity.js";
import { renderHistoryPage } from "../dist/web/views/history.js";
import {
  ADA_OID,
  GRACE_OID,
  actor,
  fixture,
  request,
} from "./web-app-support.mjs";

function entry(overrides = {}) {
  return {
    id: "h1",
    profile: "dev",
    provider: "kinsta",
    channel: "dashboard",
    action: "create-backup",
    status: "succeeded",
    startedAt: "2026-11-27T10:00:00.000Z",
    updatedAt: "2026-11-27T10:00:05.000Z",
    siteId: "site-1",
    environmentId: "env-1",
    ...overrides,
  };
}

test("identity labels: UPN, else name, else the first eight characters of the object id", () => {
  assert.equal(shortOid(ADA_OID), "aaaaaaaa");
  assert.equal(
    actorLabel({ oid: ADA_OID, upn: "ada@s-fx.com", name: "Ada" }),
    "ada@s-fx.com",
  );
  assert.equal(actorLabel({ oid: ADA_OID, upn: "  ", name: "Ada" }), "Ada");
  assert.equal(actorLabel({ oid: ADA_OID }), "aaaaaaaa");
  assert.equal(
    historyActorLabel({ actorOid: ADA_OID, actorUpn: "ada@s-fx.com" }),
    "ada@s-fx.com",
  );
  assert.equal(historyActorLabel({ actorOid: ADA_OID }), "aaaaaaaa");
  assert.equal(historyActorLabel({ actorUpn: "ada@s-fx.com" }), "ada@s-fx.com");
  assert.equal(historyActorLabel({}), undefined);
  assert.equal(historyActorLabel({ actorOid: "" }), undefined);
});

test("a history card says who started the request, and the report never prints the full object id", () => {
  const markup = renderHtml(
    renderHistoryPage([
      entry({ id: "h1", actorOid: ADA_OID, actorUpn: "ada@s-fx.com" }),
      entry({ id: "h2", actorOid: GRACE_OID }),
      entry({ id: "h3" }),
    ]),
  );
  assert.match(markup, /<dt>Started by<\/dt><dd>ada@s-fx\.com<\/dd>/);
  assert.match(markup, /<dt>Started by<\/dt><dd>bbbbbbbb<\/dd>/);
  // An entry with no recorded actor (written before accounts existed) says nothing.
  assert.equal(markup.split("<dt>Started by</dt>").length - 1, 2);
  // Neither oid appears anywhere in full, in the cards or in the report.
  assert.ok(!markup.includes(ADA_OID));
  assert.ok(!markup.includes(GRACE_OID));
  const report = /<pre id="history-copy-report"[^>]*>([\s\S]*?)<\/pre>/.exec(
    markup,
  )[1];
  assert.match(report, /startedBy: ada@s-fx\.com/);
  assert.match(report, /startedBy: bbbbbbbb/);
  assert.ok(!report.includes("actorOid"));
  assert.ok(!report.includes("actorUpn"));
});

test("a hostile UPN in the history is text, never markup", () => {
  const markup = renderHtml(
    renderHistoryPage([entry({ actorUpn: "<script>alert(1)</script>" })]),
  );
  assert.ok(!markup.includes("<script>alert"));
  assert.ok(markup.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});

test("the history page of a running app shows the acting users recorded in storage", async () => {
  const f = await fixture();
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    await f.core.history.begin({
      profile: "dev",
      provider: "kinsta",
      channel: "dashboard",
      action: "create-backup",
      siteId: "site-1",
      environmentId: "env-1",
      actorOid: ADA_OID,
      actorUpn: "ada@s-fx.com",
    });
    const markup = (await f.app.dispatch(request("/hosting-activity"))).body
      .markup;
    assert.match(markup, /<dt>Started by<\/dt><dd>ada@s-fx\.com<\/dd>/);
    assert.ok(!markup.includes(ADA_OID));
  } finally {
    await f.cleanup();
  }
});
