// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The wiring decisions of `services.ts`, each pinned where it could silently
 * regress: the platform fetch is only ever called as a free function, the two
 * hosting factories share one token cache and journal differently, the egress
 * guard is applied exactly once and audited without paths, the providers
 * service invalidates the sites cache through the sites service, and the
 * source link default is wrangler.jsonc's.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ALICE,
  SECRET,
  composedWorld,
  readAll,
} from "./cloudflare-composition-support.mjs";
import { createFakeKinsta } from "./helpers/fake-kinsta.mjs";

const { DEFAULT_SOURCE_URL } = await import("../dist/cloudflare/services.js");

const countRequests = (world, pattern) =>
  world.kinsta.state.requests.filter((request) =>
    pattern.test(`${request.method} ${request.path}`),
  ).length;

test("the platform edge is only ever called as a free function (workerd throws Illegal invocation otherwise)", async () => {
  const kinsta = createFakeKinsta({ secret: SECRET });
  const strict = function (input, init) {
    // A method call would set `this` to the receiving object.
    if (this !== undefined) throw new TypeError("Illegal invocation");
    return kinsta.fetch(input, init);
  };
  const world = await composedWorld({ baseFetch: strict, kinsta });
  await world.acknowledge();
  const saved = await world.saveProvider();
  assert.equal(saved.status, 200);
  const listed = await readAll(
    await world.dashboard("/_dashboard/sites?profile=kinsta-main&refresh=1"),
  );
  assert.match(listed.text, /Acme/u);
  assert.ok(kinsta.state.requests.length >= 1);
  const failures = world.logs.filter((entry) => entry.event === "http.failure");
  assert.deepEqual(failures, [], "no request failed in the client");
});

test("source: the About page shows SOURCE_URL, and the default is exactly wrangler.jsonc's value", async () => {
  const jsonc = readFileSync(
    new URL("../wrangler.jsonc", import.meta.url),
    "utf8",
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"])\/\/.*$/gm, "$1")
    .replace(/,(\s*[}\]])/g, "$1");
  const wrangler = JSON.parse(jsonc);
  assert.equal(DEFAULT_SOURCE_URL, wrangler.vars.SOURCE_URL);

  const custom = await composedWorld({
    env: { SOURCE_URL: "https://git.example.org/hq-fork" },
  });
  await custom.acknowledge();
  const about = await readAll(await custom.dashboard("/about"));
  assert.ok(about.text.includes("https://git.example.org/hq-fork"));

  const fallback = await composedWorld();
  await fallback.acknowledge();
  const defaulted = await readAll(await fallback.dashboard("/about"));
  assert.ok(defaulted.text.includes(DEFAULT_SOURCE_URL));
});

test("two factories, one token cache: a company id loaded by one client is reused by the other", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  // No companyId on the profile: the Kinsta adapter resolves it through /validate.
  const saved = await readAll(
    await world.dashboard("/_dashboard/providers/save", {
      signals: {
        providerForm: {
          profile: "kinsta-main",
          provider: "kinsta",
          credentialValue: SECRET,
        },
      },
    }),
  );
  assert.equal(saved.status, 200);
  const { hosting, engineHosting } = world.composition.parts;
  const before = countRequests(world, /^GET \/validate$/u);
  const viaDashboard = await hosting.clientFromProfile("kinsta-main");
  await viaDashboard.listSites({});
  const viaEngine = await engineHosting.clientFromProfile("kinsta-main");
  await viaEngine.listSites({});
  assert.equal(
    countRequests(world, /^GET \/validate$/u) - before,
    1,
    "the cache is shared: /validate ran once for both factories",
  );
  assert.notEqual(hosting, engineHosting);
});

test("only the dashboard's factory is history-decorated; the engine's is not (the engine journals itself)", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  const { hosting, engineHosting } = world.composition.parts;
  const action = {
    kind: "clear-cache",
    cache: "site",
    body: { environment_id: "env-live" },
  };
  const journalled = await hosting.clientFromProfile("kinsta-main");
  await journalled.action(action);
  assert.equal(world.rows("SELECT COUNT(*) AS n FROM history")[0].n, 1);
  const raw = await engineHosting.clientFromProfile("kinsta-main");
  await raw.action(action);
  assert.equal(
    world.rows("SELECT COUNT(*) AS n FROM history")[0].n,
    1,
    "the undecorated client adds no journal row of its own",
  );
  assert.equal(countRequests(world, /^POST \/sites\/tools\/clear-cache$/u), 2);
});

test("egress: the provisioning fetch is guarded, audited by host, port and outcome only, and rate limited", async () => {
  const world = await composedWorld();
  const { siteFetch } = world.composition.parts;
  for (const url of [
    "http://example.com/x?token=SECRET-QUERY",
    "https://127.0.0.1/admin?token=SECRET-QUERY",
    "https://internal.localhost/x",
    "https://example.com:8443/x",
  ]) {
    await assert.rejects(siteFetch(url), undefined, url);
  }
  assert.deepEqual(world.kinsta.state.requests, [], "nothing left the guard");
  const rows = world.rows(
    "SELECT kind, subject, detail_json FROM audit WHERE kind LIKE 'egress.%'",
  );
  assert.ok(rows.length >= 3, "blocked requests are audited one by one");
  for (const row of rows) {
    assert.equal(row.kind, "egress.blocked");
    assert.ok(!`${row.subject}${row.detail_json}`.includes("SECRET-QUERY"));
    assert.ok(
      !/\/x|\/admin/u.test(`${row.subject}${row.detail_json}`),
      "no path",
    );
  }
  // A flood of refusals cannot crowd out the kill-switch evidence.
  for (let i = 0; i < 200; i += 1) {
    await siteFetch("http://example.com/flood").catch(() => undefined);
  }
  const blocked = world.rows(
    "SELECT COUNT(*) AS n FROM audit WHERE kind = 'egress.blocked'",
  )[0].n;
  assert.ok(
    blocked <= 60,
    `at most 60 blocked rows per window (got ${String(blocked)})`,
  );
});

test("saving a provider again invalidates the sites cache through the sites service", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  const list = async (refresh) =>
    readAll(
      await world.dashboard(
        `/_dashboard/sites?profile=kinsta-main${refresh ? "&refresh=1" : ""}`,
      ),
    );
  await list(true);
  const first = countRequests(world, /^GET \/sites$/u);
  assert.equal(first, 1);
  await list(false);
  assert.equal(
    countRequests(world, /^GET \/sites$/u),
    1,
    "a warm listing is served from the cache",
  );

  // A credential change must not be answered from the old account's cache.
  const second = await readAll(
    await world.dashboard("/_dashboard/providers/save", {
      signals: {
        providerForm: {
          profile: "kinsta-main",
          provider: "kinsta",
          credentialValue: SECRET,
          companyId: "company-1",
          force: true,
        },
      },
    }),
  );
  assert.equal(second.status, 200);
  await list(false);
  assert.equal(
    countRequests(world, /^GET \/sites$/u),
    2,
    "the save emptied the cache: the next listing asked the provider again",
  );
});

test("the alarm flushes the routine audit summary and a failing audit write never fails the work", async () => {
  const world = await composedWorld();
  await world.acknowledge();
  await world.saveProvider();
  await readAll(
    await world.dashboard("/_dashboard/sites?profile=kinsta-main&refresh=1"),
  );
  assert.equal(
    world.rows(
      "SELECT COUNT(*) AS n FROM audit WHERE kind = 'egress.summary'",
    )[0].n,
    0,
  );
  world.composition.engine.runAlarm();
  await world.alarm();
  assert.ok(
    world.rows(
      "SELECT COUNT(*) AS n FROM audit WHERE kind = 'egress.summary'",
    )[0].n >= 1,
  );

  // A broken audit table is logged and dropped.
  world.sql.exec("ALTER TABLE audit RENAME TO audit_gone");
  const response = await readAll(
    await world.dashboard("/_dashboard/sites?profile=kinsta-main&refresh=1"),
  );
  assert.equal(response.status, 200);
  world.composition.parts.flushAudit();
  assert.ok(world.logs.some((entry) => entry.event === "audit.failed"));
  assert.ok(ALICE);
});
