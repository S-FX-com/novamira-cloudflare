// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Sites page and `GET /_dashboard/sites`.
 *
 * This is the port of the sites half of Go's `server_test.go` — the toolbar, the
 * cache, the group and row markup, the push hint and the Setup entry point —
 * for a hosting-only inventory: HQ reports what the hosting providers say and
 * holds no WordPress connection state, so there is no connection pill, no
 * Connect button and no site-profile panel to test, and the assertions that
 * matter are that none of them is rendered.
 *
 * Fully offline and socket-free. Pages come from `app.dispatch`; SSE handlers
 * run against a recording stream. The inventory is the real durable
 * `InventoryCache` on an in-memory `node:sqlite` database. Provider calls go to
 * injected fake clients that count their own invocations, so the cache
 * assertions are made against call counts rather than against timing, and no
 * provider endpoint is contacted, ever. Nothing here spawns a process.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("last-updated text stays inline instead of inheriting hosting section grid layout", async () => {
  const css = await readFile(
    new URL("../src/web/static/app.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.last-updated\s*\{[^}]*display:\s*inline;/);
  assert.doesNotMatch(css, /\.last-updated\s*,/);
  assert.match(css, /\.sites-status\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(
    css,
    /\.sites-status \.last-updated\s*\{[^}]*white-space:\s*nowrap;/,
  );
});

import { actorKey } from "../dist/cloudflare/actor.js";
import { storedCredential } from "../dist/config/schema.js";
import { CliError } from "../dist/errors.js";
import {
  createSitesService,
  renderSitesResult,
  restrictToProfiles,
} from "../dist/web/index.js";
import {
  NOW,
  TOKEN,
  TOKEN_HEADER,
  actor,
  fixture as baseFixture,
  inventoryStore,
  request,
} from "./web-app-support.mjs";

/** A stored credential reference: the only kind the hosted build accepts. */
const stored = (seed) =>
  storedCredential(createHash("sha256").update(seed).digest("hex"));

const openFixtures = [];

test.after(async () => {
  for (const opened of openFixtures) await opened.cleanup();
});

/* -------------------------------------------------------------------------- */
/* Inventory fixtures                                                         */
/* -------------------------------------------------------------------------- */

function env(id, overrides = {}) {
  return {
    id,
    name: id,
    displayName: `${id} display`,
    isBlocked: false,
    isPremium: false,
    primaryDomain: `${id}.example.com`,
    ...overrides,
  };
}

/** Kinsta: environment-push capable and Novamira-setup capable. */
const KINSTA_SITES = [
  {
    id: "s1",
    name: "s1",
    displayName: "Multi Site",
    status: "live",
    primaryDomain: "multi.example.com",
    environments: [env("env-a"), env("env-b", { isPremium: true })],
  },
  {
    id: "s2",
    name: "s2",
    displayName: "Single Site",
    status: "live",
    primaryDomain: "single.example.com",
    environments: [env("env-c")],
  },
  {
    id: "s3",
    name: "",
    displayName: "",
    status: "live",
    environments: [],
  },
];

/** Pantheon: neither environment-push nor Novamira setup. */
const PANTHEON_SITES = [
  {
    id: "p1",
    name: "p1",
    displayName: "Plain Multi",
    status: "live",
    primaryDomain: "plain.example.com",
    environments: [env("env-p1"), env("env-p2")],
  },
];

const CONFIG = {
  version: 1,
  hostingProfiles: {
    prod: {
      provider: "kinsta",
      credential: stored("KINSTA_API_KEY"),
    },
    plain: {
      provider: "pantheon",
      credential: stored("PANTHEON_MACHINE_TOKEN"),
    },
  },
  pushes: {},
};

const ENVIRONMENT = {
  KINSTA_API_KEY: "kinsta-fake",
  HOSTINGER_API_TOKEN: "hostinger-fake",
  PANTHEON_MACHINE_TOKEN: "pantheon-fake",
  CPANEL_API_TOKEN: "cpanel-fake-not-a-real-secret",
  WHM_API_TOKEN: "whm-fake-not-a-real-secret",
};

/** cPanel: a site is a domain and its single environment is `domain:<domain>`. */
const CPANEL_CONFIG = {
  version: 1,
  hostingProfiles: {
    cp: {
      provider: "cpanel",
      credential: stored("CPANEL_API_TOKEN"),
      apiBaseUrl: "https://cpanel.example.test:2083/",
      companyId: "wptest",
    },
  },
  pushes: {},
};

const CPANEL_SITES = [
  {
    id: "wp.example.test",
    name: "wp.example.test",
    displayName: "wp.example.test",
    status: "live",
    primaryDomain: "wp.example.test",
    environments: [
      env("domain:wp.example.test", {
        name: "wp.example.test",
        displayName: "wp.example.test",
        primaryDomain: "wp.example.test",
      }),
    ],
  },
];

/** WHM: a site is `<account>:<domain>`, which is also its single environment id. */
const WHM_CONFIG = {
  version: 1,
  hostingProfiles: {
    srv: {
      provider: "whm",
      credential: stored("WHM_API_TOKEN"),
      apiBaseUrl: "https://whm.example.test:2087/",
      companyId: "root",
    },
  },
  pushes: {},
};

const WHM_SITES = [
  {
    id: "wptest:wp.example.test",
    name: "wp.example.test",
    displayName: "wp.example.test (wptest)",
    status: "live",
    primaryDomain: "wp.example.test",
    environments: [
      env("wptest:wp.example.test", {
        name: "live",
        displayName: "wp.example.test",
        primaryDomain: "wp.example.test",
      }),
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function serviceSite(label) {
  return {
    id: "shared",
    name: "shared",
    displayName: label,
    status: "live",
    primaryDomain: `${label.toLowerCase()}.example.com`,
    environments: [env("shared-env")],
  };
}

/**
 * The app over fake provider clients. `options.config` is a configuration
 * document (only its hosting profiles are used); `options.listError` makes the
 * Pantheon listing fail; `options.<provider>Sites` replaces a provider's sites.
 */
async function fixture(options = {}) {
  const listCalls = [];
  const client = (provider, sites) => ({
    provider,
    listSites: async (listOptions) => {
      listCalls.push({ provider, options: listOptions });
      if (options.listError !== undefined && provider === "pantheon")
        throw options.listError;
      return sites;
    },
  });
  const clients = {
    hostinger: () => client("hostinger", options.hostingerSites ?? []),
    kinsta: () => client("kinsta", options.kinstaSites ?? KINSTA_SITES),
    pantheon: () => client("pantheon", options.pantheonSites ?? PANTHEON_SITES),
    cpanel: () => client("cpanel", options.cpanelSites ?? CPANEL_SITES),
    whm: () => client("whm", options.whmSites ?? WHM_SITES),
  };
  let configured;
  const hosting = {
    clientFromEntry: async (entry) => clients[entry.profile.provider](),
    clientFromProfile: async (name) =>
      clients[
        (await configured.requireHostingProfile(name)).profile.provider
      ](),
  };
  const base = await baseFixture({
    profiles: (options.config ?? CONFIG).hostingProfiles,
    hosting,
    token: TOKEN,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  configured = base.core.config;
  base.runtime.acknowledgements.record(actorKey(actor()));
  openFixtures.push(base);
  return {
    server: base.app,
    sites: base.app.sites,
    store: base.core.config,
    base,
    listCalls,
  };
}

function authorized(path, options = {}) {
  return request(path, {
    ...options,
    headers: { [TOKEN_HEADER]: TOKEN, ...options.headers },
  });
}

async function page(server, path) {
  const response = await server.dispatch(request(path));
  assert.equal(response.kind, "html", path);
  assert.equal(response.status, 200, path);
  return response.body.markup;
}

function fakeSseStream() {
  const elements = [];
  const signals = [];
  return {
    elements,
    signals,
    get body() {
      return [
        ...signals.map((value) => JSON.stringify(value)),
        ...elements.map((patch) => patch.markup),
      ].join("\n");
    },
    get order() {
      return elements.map((patch) => `${patch.selectorId}/${patch.mode}`);
    },
    find(selectorId) {
      return elements.find((patch) => patch.selectorId === selectorId);
    },
    stream: {
      patchElements(markup, target) {
        elements.push({
          selectorId: target.selectorId,
          mode: target.mode,
          markup: markup.markup,
        });
      },
      patchSignals(values) {
        signals.push(values);
      },
      close() {},
    },
  };
}

async function sse(server, incoming) {
  const response = await server.dispatch(incoming);
  if (response.kind !== "sse") return { response, recorder: undefined };
  const recorder = fakeSseStream();
  await response.run(recorder.stream);
  return { response, recorder };
}

/** The one route this suite drives for inventory. */
function sitesRequest(query = "include_envs=true") {
  return authorized(`/_dashboard/sites?${query}`);
}

/* -------------------------------------------------------------------------- */
/* 1-3: the static page                                                       */
/* -------------------------------------------------------------------------- */

test("1: the toolbar refreshes in background on mount and offers one Refresh action", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/sites");
  for (const want of [
    'data-indicator="sites.loading"',
    "/_dashboard/sites?include_envs=true",
    // The `&` is hardened to `&` inside the JS string literal, so an
    // already-escaped attribute value cannot be re-interpreted after the HTML
    // parser un-escapes it.
    "include_envs=true\\u0026refresh=true",
    "data-on:change=",
    "data-on:submit__prevent=",
    ">Refresh</button>",
    "Last updated: never",
    'class="spinner"',
    '<option value="__all__">All hosting accounts</option>',
    ">prod (Kinsta)<",
    // The one way to add anything is a hosting account.
    'class="button primary" href="/hosting-accounts?new=host">Add hosting account</a>',
  ])
    assert.ok(markup.includes(want), want);
  assert.ok(markup.includes("data-init="));
  assert.ok(!markup.includes("Update hosting inventory"));
  assert.ok(!markup.includes(">Check connections</button>"));
  // Go's controls that HQ deletes: the site form, the manual load button and
  // the environments checkbox (the toolbar always asks for environments).
  for (const gone of [
    "Load Sites",
    "Include environments",
    "Add a site",
    "Add site manually",
    "Manually added sites",
    "__manual__",
    "new=cli",
    "site-name",
    "siteForm",
  ])
    assert.ok(!markup.includes(gone), gone);
  assert.ok(!/application[-_ ]?password/i.test(markup));
});

test("2: the toolbar has no connection filter: HQ holds no connection state", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/sites");
  for (const gone of [
    "sites-status-filter",
    "<span>Connection</span>",
    "All states",
    "Connection saved",
    "Needs attention",
    "data-sf-count",
    "seg-btn",
  ])
    assert.ok(!markup.includes(gone), gone);
});

test("3: the search box is the selector sites-filter.js delegates on", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/sites");
  assert.ok(markup.includes('data-bind="sites.search"'));
  assert.ok(markup.includes('<div id="sites-result" class="results empty">'));
  assert.ok(markup.includes('<div id="sites-status" class="sites-status">'));
  assert.ok(!markup.includes('class="sites-filter-bar"'));
  const toolbar = markup.match(
    /<form class="toolbar sites-toolbar"[\s\S]*?<\/form>/,
  )?.[0];
  assert.ok(toolbar?.includes('class="show-hidden-sites"'));
  assert.ok(toolbar?.includes('<label class="search"><span>Search</span>'));
  assert.match(
    toolbar,
    /class="sites-toolbar-meta">[\s\S]*id="sites-status"[\s\S]*class="show-hidden-sites"/,
  );
  assert.ok(
    markup.includes(
      'class="hosting-hidden-toggle" title="Visibility preferences are saved in this browser"',
    ),
  );
  assert.ok(!markup.includes("(saved in this browser)"));
});

/* -------------------------------------------------------------------------- */
/* 4-5: the route and its cache                                               */
/* -------------------------------------------------------------------------- */

test("4: the route patches status inner, result outer and toast outer, in that order", async () => {
  const { server } = await fixture();
  const { recorder } = await sse(server, sitesRequest());
  assert.deepEqual(recorder.order, [
    "sites-status/inner",
    "sites-result/outer",
    "toast/outer",
  ]);
  const result = recorder.find("sites-result").markup;
  assert.ok(result.startsWith('<div id="sites-result" class="results">'));
  // The inner fragment must not carry a wrapper of its own.
  const status = recorder.find("sites-status").markup;
  assert.ok(!status.includes('id="sites-status"'));
  assert.ok(status.includes(`data-checked-at="${String(NOW)}"`));
  assert.ok(status.includes("Last updated: "));
  // Never the page.
  assert.equal(recorder.find("main"), undefined);
  assert.equal(recorder.find("nav"), undefined);
});

test("5: a second call inside the TTL makes no provider request; refresh does", async () => {
  const { server, listCalls } = await fixture();
  await sse(server, sitesRequest());
  const first = listCalls.length;
  assert.equal(first, 2, "one listSites per hosting profile");
  assert.deepEqual(listCalls[0].options, { includeEnvironments: true });

  await sse(server, sitesRequest());
  assert.equal(listCalls.length, first, "the warm cache answered");

  await sse(server, sitesRequest("include_envs=true&refresh=true"));
  assert.equal(listCalls.length, first * 2, "refresh re-listed every profile");

  // A different cache key is a different entry, not a hit.
  await sse(server, sitesRequest("include_envs=false"));
  assert.equal(listCalls.length, first * 2 + 2);
});

test("5b: a provider mutation invalidates the cache, as Go's clearSitesCacheLocked did", async () => {
  const { server, sites, store, base, listCalls } = await fixture();
  await sse(server, sitesRequest());
  const before = listCalls.length;
  const epoch = base.runtime.inventory.epoch();
  // The injected provider service calls this from `onMutated`; nothing else
  // empties the cache before its five minutes are up.
  await sse(server, sitesRequest());
  assert.equal(listCalls.length, before, "the warm cache survived");
  await store.removeHostingProfile("plain");
  sites.invalidate({ profile: "plain" });
  assert.ok(base.runtime.inventory.epoch() > epoch, "the epoch moved");
  await sse(server, sitesRequest());
  assert.ok(listCalls.length > before, "the mutation dropped the cache");
  assert.equal(
    listCalls.slice(before).filter(({ provider }) => provider === "pantheon")
      .length,
    0,
    "and only the account that is left was listed",
  );
});

test("5b-2: a removed hosting account's sites never reappear from the stored snapshot", async () => {
  const { server, store, sites, base } = await fixture();
  await sse(server, sitesRequest());
  assert.ok((await page(server, "/sites")).includes("Plain Multi"));
  // The account is removed and the hook is NOT called (a provider service that
  // forgot to wire `onMutated`): the stored listing still has the group, and the
  // page must not show it.
  await store.removeHostingProfile("plain");
  const markup = await page(server, "/sites");
  assert.ok(!markup.includes("Plain Multi"), "removed account is hidden");
  const cachedRoute = await sse(
    server,
    authorized("/_dashboard/sites?cached=1&include_envs=true"),
  );
  assert.ok(!cachedRoute.recorder.body.includes("Plain Multi"));
  // Re-pointed at another provider under the same name: still not shown.
  await store.upsertHostingProfile("plain", {
    provider: "kinsta",
    credential: stored("elsewhere"),
  });
  assert.ok(!(await page(server, "/sites")).includes("Plain Multi"));
  // With the hook, the stored rows are gone as well.
  sites.invalidate({ profile: "plain" });
  assert.equal(sites.snapshot("__all__", true), undefined);
  assert.equal(base.runtime.inventory.snapshot("plain", true), undefined);
});

test("5c: a failing provider is a group error, and the others still render", async () => {
  const { server } = await fixture({
    listError: new CliError("network_error", "Pantheon said no.", {
      details: { host: "api.pantheon.invalid" },
    }),
  });
  const { recorder } = await sse(server, sitesRequest());
  const result = recorder.find("sites-result").markup;
  assert.ok(result.includes('<span class="pill danger">error</span>'));
  assert.ok(result.includes("Pantheon said no."));
  assert.ok(result.includes("Multi Site"), "the healthy group still rendered");
  // A group failure is not a page failure: the toast stays quiet.
  assert.ok(!recorder.find("toast").markup.includes("show"));
  // The message reaches the page; `details` never does, because a notice
  // bypasses `failureEnvelope`'s redaction entirely.
  assert.ok(!recorder.body.includes("api.pantheon.invalid"));
});

test("5c-2: one offline provider keeps its last sites while healthy providers refresh", async () => {
  let now = NOW;
  let round = 1;
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
        { name: "plain", profile: CONFIG.hostingProfiles.plain },
      ],
    },
    hosting: {
      clientFromEntry: async (entry) => ({
        listSites: async () => {
          if (entry.name === "plain" && round === 2) {
            throw new CliError("network_error", "Pantheon API unavailable.");
          }
          return [serviceSite(`${entry.name}-${round}`)];
        },
      }),
    },
    inventory: inventoryStore(() => now),
    now: () => now,
  });

  const first = await service.list({
    profile: "__all__",
    includeEnvs: true,
    refresh: true,
  });
  assert.equal(first.storedAt, NOW);

  now += 60_000;
  round = 2;
  const refreshed = await service.list({
    profile: "__all__",
    includeEnvs: true,
    refresh: true,
  });
  const healthy = refreshed.groups.find((group) => group.profile === "prod");
  const offline = refreshed.groups.find((group) => group.profile === "plain");

  assert.equal(healthy.sites[0].displayName, "prod-2");
  assert.equal(healthy.error, undefined);
  assert.equal(offline.sites[0].displayName, "plain-1");
  assert.equal(offline.stale, true);
  assert.equal(offline.error, "Pantheon API unavailable.");
  assert.equal(
    refreshed.storedAt,
    NOW,
    "the page timestamp does not claim the retained provider data is fresh",
  );
  // What is stored is what was returned (it is the same listing, now read back).
  const stored = service.snapshot("__all__", true);
  assert.deepEqual(stored.groups, refreshed.groups);
  assert.equal(stored.storedAt, refreshed.storedAt);

  const markup = renderSitesResult({
    ...refreshed,
    notice: { level: "neutral", message: "" },
  }).markup;
  assert.ok(markup.includes("plain-1"));
  assert.ok(markup.includes("API unavailable"));
  assert.ok(markup.includes("does not mean the sites are offline"));
  assert.ok(markup.includes("prod-2"));
});

test("cached snapshots survive TTL without provider calls", async () => {
  let calls = 0;
  let now = NOW;
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
      ],
    },
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => {
          calls++;
          return [serviceSite("Saved")];
        },
      }),
    },
    inventory: inventoryStore(() => now),
    now: () => now,
  });
  // The service is provider-only: nothing in it can reach a site CLI.
  assert.equal(service.verifyConnections, undefined);
  assert.equal(service.refreshWarm, undefined);
  assert.equal(service.snapshot("__all__", true), undefined);
  await service.list({ profile: "__all__", includeEnvs: true, refresh: true });
  now += 600000;
  assert.equal(
    service.snapshot("__all__", true).groups[0].sites[0].displayName,
    "Saved",
  );
  assert.equal(calls, 1);
  assert.equal(
    service.warm("__all__", true),
    undefined,
    "an expired inventory never serves the push pages",
  );
  service.invalidate();
  assert.equal(service.snapshot("__all__", true), undefined);
});

test("5d: invalidation supersedes an older in-flight provider load", async () => {
  const oldLoad = deferred();
  const newLoad = deferred();
  let calls = 0;
  const service = createSitesService({
    store: {
      listHostingProfiles: async () => [
        { name: "prod", profile: CONFIG.hostingProfiles.prod },
      ],
    },
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => {
          calls += 1;
          return calls === 1 ? oldLoad.promise : newLoad.promise;
        },
      }),
    },
    inventory: inventoryStore(() => NOW),
    now: () => NOW,
  });
  const request = {
    profile: "__all__",
    includeEnvs: true,
    refresh: false,
  };

  const oldResult = service.list(request);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  service.invalidate();
  const newResult = service.list(request);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    calls,
    2,
    "post-invalidation work does not join the old promise",
  );

  newLoad.resolve([serviceSite("New")]);
  assert.equal((await newResult).groups[0].sites[0].displayName, "New");
  oldLoad.resolve([serviceSite("Old")]);
  assert.equal(
    (await oldResult).groups[0].sites[0].displayName,
    "New",
    "the obsolete request retries against the current generation",
  );
  assert.equal(
    (await service.list(request)).groups[0].sites[0].displayName,
    "New",
  );
  assert.equal(calls, 2, "the obsolete load did not repopulate the cache");
});

/* -------------------------------------------------------------------------- */
/* 6-10: the result markup                                                    */
/* -------------------------------------------------------------------------- */

async function resultMarkup(options = {}) {
  const { server, ...rest } = await fixture(options);
  const { recorder } = await sse(server, sitesRequest());
  return { markup: recorder.find("sites-result").markup, server, ...rest };
}

test("6: a multi-environment site is a <details>, a single one a plain row", async () => {
  const { markup } = await resultMarkup();
  assert.ok(markup.includes('<details class="site-row site-row-multi"'));
  assert.ok(markup.includes('<span class="pill">2 environments</span>'));
  assert.equal(markup.split('class="env-subrow"').length - 1, 4);
  assert.ok(!markup.includes('<span class="env-tag">Premium</span>'));
  assert.ok(
    markup.includes(
      '>Environment details</summary><p class="field-help">Hosting tier: Premium</p></details>',
    ),
  );
  assert.ok(markup.includes(">env-a display<"));
  // The single-environment site is a div with no summary of its own.
  assert.match(markup, /<div class="site-row"[^>]+data-hosting-site-key=/);
  assert.ok(markup.includes(">Single Site<"));
  // The zero-environment site falls back to its id for a title.
  assert.ok(markup.includes(">s3<"));
  assert.ok(markup.includes('<span class="ui-item-count">3 sites</span>'));
});

test("7: no row or environment carries a connection state, attribute or action", async () => {
  const { markup } = await resultMarkup();
  for (const gone of [
    "data-nm-state",
    "data-connection-filter",
    "connection-status",
    "Connection not verified",
    "Not connected",
    "Check connection",
    "Access renewal required",
    ">Connect</",
    "/_dashboard/connect",
    "site-profiles",
    "site-cli",
    "novamira auth login",
    "cli-sites",
    "Manually added sites",
    "Disconnect",
  ])
    assert.ok(!markup.includes(gone), gone);
  // What stays is the inventory itself.
  assert.equal(markup.split("data-hosting-site-key=").length - 1, 4);
});

test("9: Push from here appears on each environment of a push-capable multi-env site", async () => {
  const { markup } = await resultMarkup();
  const hints = [
    ...markup.matchAll(/class="profile-menu-action" href="([^"]*)"/g),
  ]
    .map((match) => match[1])
    .filter((href) => href.startsWith("/push/new?"));
  assert.equal(hints.length, 2, "kinsta's two eligible environments only");
  for (const href of hints) {
    assert.ok(href.includes("profile=prod"));
    assert.ok(href.includes("site=s1"));
    assert.ok(href.includes("source=env-"));
    assert.ok(href.startsWith("/push/new?"));
  }
  assert.equal(markup.split(">Configure push…</a>").length - 1, 2);
});

/** The `Set up Novamira…` links in a rendered inventory, as parsed URLs. */
function setupLinks(markup) {
  return [
    ...markup.matchAll(
      /class="profile-menu-action" href="(\/novamira-setup\?[^"]*)"/g,
    ),
  ].map(
    (match) => new URL(match[1].replaceAll("&amp;", "&"), "http://hq.test"),
  );
}

test("10: supported hosting rows open Setup with their hosting target", async () => {
  const { markup } = await resultMarkup();
  const links = setupLinks(markup);
  // Kinsta offers Setup on its three environments; Pantheon cannot be set up.
  assert.equal(links.length, 3);
  assert.equal(markup.split(">Set up Novamira…</a>").length - 1, 3);
  for (const link of links) {
    assert.equal(link.pathname, "/novamira-setup");
    assert.equal(link.searchParams.get("profile"), "prod");
    assert.match(link.searchParams.get("env"), /^env-[abc]$/);
    assert.ok(link.searchParams.get("site"));
    assert.ok(link.searchParams.get("envname"));
  }
  const first = links.find((link) => link.searchParams.get("env") === "env-a");
  assert.equal(first.searchParams.get("site"), "Multi Site");
  assert.equal(first.searchParams.get("envname"), "env-a display");
  assert.ok(!markup.includes("profile=plain&amp;env="), "no Setup on Pantheon");
  assert.ok(!markup.includes("Install / check Novamira"));
  assert.ok(!markup.includes("Fix set up"));
  assert.ok(!markup.includes("connected-directly"));
});

test("the Set up Novamira link is the entry to the Setup page for that target", async () => {
  const { markup, server } = await resultMarkup();
  const link = setupLinks(markup).find(
    (candidate) => candidate.searchParams.get("env") === "env-c",
  );
  const setup = await page(server, link.pathname + link.search);
  assert.ok(setup.includes("Novamira setup"));
  assert.ok(setup.includes("Single Site"));
  assert.ok(setup.includes("env-c display"));
  // Setup starts a provider job; it is never reached through a connection form.
  assert.ok(setup.includes("/_dashboard/setup/start"));
  assert.ok(!setup.includes("/_dashboard/connect"));
});

test("a cPanel site offers Set up Novamira with its hosting target, Create backup, and no Restore", async () => {
  const { markup, listCalls } = await resultMarkup({
    config: CPANEL_CONFIG,
  });
  assert.deepEqual(
    listCalls.map(({ provider }) => provider),
    ["cpanel"],
  );
  // The hosting profile and the cPanel environment id travel with the link,
  // exactly as for the other setup providers.
  const [setup, ...others] = setupLinks(markup);
  assert.equal(others.length, 0);
  assert.equal(setup.searchParams.get("profile"), "cp");
  assert.equal(setup.searchParams.get("env"), "domain:wp.example.test");
  assert.equal(setup.searchParams.get("site"), "wp.example.test");

  const actions = [
    ...markup.matchAll(/class="profile-menu-action" href="([^"]*)"/g),
  ].map((match) => match[1]);
  const backup = actions.find((href) => href.startsWith("/backup-create?"));
  assert.ok(backup, "Create backup is in the site menu");
  assert.ok(backup.includes("profile=cp"));
  assert.ok(backup.includes("site=wp.example.test"));
  assert.ok(backup.includes("env=domain%3Awp.example.test"));
  assert.equal(markup.split(">Create backup…</a>").length - 1, 1);
  assert.ok(actions.some((href) => href.startsWith("/hosting-tools?")));
  // cPanel's user API cannot restore a backup.
  assert.ok(!markup.includes(">Restore backup…</a>"));
  assert.ok(!actions.some((href) => href.startsWith("/backup-restore")));
});

test("a WHM site offers Set up Novamira with its hosting target, Create backup, and no Restore", async () => {
  const { markup, listCalls } = await resultMarkup({
    config: WHM_CONFIG,
  });
  assert.deepEqual(
    listCalls.map(({ provider }) => provider),
    ["whm"],
  );
  const [setup, ...others] = setupLinks(markup);
  assert.equal(others.length, 0);
  assert.equal(setup.searchParams.get("profile"), "srv");
  assert.equal(setup.searchParams.get("env"), "wptest:wp.example.test");
  const actions = [
    ...markup.matchAll(/class="profile-menu-action" href="([^"]*)"/g),
  ].map((match) => match[1]);
  const backup = actions.find((href) => href.startsWith("/backup-create?"));
  assert.ok(backup, "Create backup is in the site menu");
  assert.ok(backup.includes("profile=srv"));
  assert.ok(backup.includes("env=wptest%3Awp.example.test"));
  assert.equal(markup.split(">Create backup…</a>").length - 1, 1);
  assert.ok(actions.some((href) => href.startsWith("/hosting-tools?")));
  // WHM, like cPanel, has no restore API.
  assert.ok(!markup.includes(">Restore backup…</a>"));
  assert.ok(!actions.some((href) => href.startsWith("/backup-restore")));
});

test("15: the inventory route refuses a missing or wrong token", async () => {
  const { server, listCalls } = await fixture();
  for (const headers of [{}, { [TOKEN_HEADER]: "0".repeat(64) }]) {
    const response = await server.dispatch(
      request("/_dashboard/sites?include_envs=true", { headers, body: "{}" }),
    );
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(response.envelope.error.code, "usage_error");
  }
  assert.equal(listCalls.length, 0);
});

test("Hostinger Agency environments offer no Setup; classic ones do", async () => {
  const config = {
    version: 1,
    hostingProfiles: {
      host: {
        provider: "hostinger",
        credential: stored("HOSTINGER_API_TOKEN"),
      },
    },
    pushes: {},
  };
  const hostingerSites = ["agency:example", "classic.example.test"].map(
    (id) => ({
      id,
      name: id,
      displayName: id,
      status: "active",
      primaryDomain: "wp.example.test",
      environments: [env(id, { primaryDomain: "wp.example.test" })],
    }),
  );
  const { markup } = await resultMarkup({ config, hostingerSites });
  const links = setupLinks(markup);
  assert.equal(links.length, 1, "only the classic site can be set up");
  assert.equal(links[0].searchParams.get("profile"), "host");
  assert.equal(links[0].searchParams.get("env"), "classic.example.test");
  assert.ok(!markup.includes("env=agency%3Aexample&amp;site"));
});

/* -------------------------------------------------------------------------- */
/* The durable inventory behind the service                                   */
/* -------------------------------------------------------------------------- */

function oneProfileStore() {
  return {
    listHostingProfiles: async () => [
      { name: "prod", profile: CONFIG.hostingProfiles.prod },
    ],
    requireHostingProfile: async () => ({
      name: "prod",
      profile: CONFIG.hostingProfiles.prod,
    }),
  };
}

function countingHosting(counter, label = "Live") {
  return {
    clientFromEntry: async () => ({
      listSites: async () => {
        counter.calls += 1;
        return [serviceSite(label)];
      },
    }),
  };
}

const LIST_ALL = { profile: "__all__", includeEnvs: true, refresh: false };

/** The port, with `put` and nothing else replaced. */
function inventoryWith(real, overrides) {
  return {
    epoch: () => real.epoch(),
    get: (...args) => real.get(...args),
    snapshot: (...args) => real.snapshot(...args),
    put: (...args) => real.put(...args),
    invalidate: () => real.invalidate(),
    forget: (name) => real.forget(name),
    ...overrides,
  };
}

test("concurrent loads of one key collapse into a single provider round", async () => {
  const counter = { calls: 0 };
  const gate = deferred();
  const service = createSitesService({
    store: oneProfileStore(),
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => {
          counter.calls += 1;
          return gate.promise;
        },
      }),
    },
    inventory: inventoryStore(() => NOW),
    now: () => NOW,
  });
  const first = service.list(LIST_ALL);
  const second = service.list(LIST_ALL);
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve([serviceSite("Once")]);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(counter.calls, 1);
  assert.equal(a.groups[0].sites[0].displayName, "Once");
  assert.equal(b.groups[0].sites[0].displayName, "Once");
});

test("the stored listing is what a rebuilt service reads: a restart does not turn the inventory cold", async () => {
  const counter = { calls: 0 };
  const inventory = inventoryStore(() => NOW);
  const options = {
    store: oneProfileStore(),
    hosting: countingHosting(counter),
    inventory,
    now: () => NOW,
  };
  await createSitesService(options).list(LIST_ALL);
  assert.equal(counter.calls, 1);

  const reborn = createSitesService(options);
  const warm = reborn.warm("__all__", true);
  assert.equal(warm.cached, true);
  assert.equal(warm.storedAt, NOW);
  assert.equal(warm.expiresAt, NOW + 300_000);
  assert.equal((await reborn.list(LIST_ALL)).cached, true);
  assert.equal(counter.calls, 1, "the reborn service answered from storage");
  // Names and domains for the push pages come from the same rows.
  const resolve = reborn.envResolver();
  assert.deepEqual(
    resolve({
      profile: "prod",
      siteId: "shared",
      envId: "shared-env",
      storedName: "",
    }),
    { name: "shared-env display", domain: "shared-env.example.com" },
  );
  assert.equal(reborn.resolveSite("prod", "shared").label, "Live");
});

test("the TTL is five minutes: warm until then, a snapshot afterwards", async () => {
  let now = NOW;
  const counter = { calls: 0 };
  const service = createSitesService({
    store: oneProfileStore(),
    hosting: countingHosting(counter),
    inventory: inventoryStore(() => now),
    now: () => now,
  });
  await service.list(LIST_ALL);
  now += 299_999;
  assert.ok(service.warm("__all__", true));
  now += 1;
  assert.equal(service.warm("__all__", true), undefined);
  assert.ok(service.snapshot("__all__", true), "the snapshot has no TTL");
  assert.equal((await service.list(LIST_ALL)).cached, false);
  assert.equal(counter.calls, 2);
});

test("the page timestamp stays conservative across a restart when a provider falls back to its snapshot", async () => {
  let now = NOW;
  let fail = false;
  const inventory = inventoryStore(() => now);
  const options = () => ({
    store: oneProfileStore(),
    hosting: {
      clientFromEntry: async () => ({
        listSites: async () => {
          if (fail) throw new CliError("network_error", "Offline.");
          return [serviceSite("Remembered")];
        },
      }),
    },
    inventory,
    now: () => now,
  });
  await createSitesService(options()).list(LIST_ALL);
  now += 3_600_000;
  fail = true;
  const result = await createSitesService(options()).list({
    ...LIST_ALL,
    refresh: true,
  });
  assert.equal(result.groups[0].stale, true);
  assert.equal(result.groups[0].sites[0].displayName, "Remembered");
  assert.equal(result.storedAt, NOW, "not the time of the failed refresh");
  // And the stored copy carries the same conservative stamp, not the store's clock.
  assert.equal(
    createSitesService(options()).snapshot("__all__", true).storedAt,
    NOW,
  );
});

test("a fill that keeps being invalidated is retried three times and then returned uncached", async () => {
  const counter = { calls: 0 };
  const puts = [];
  const inventory = inventoryWith(
    inventoryStore(() => NOW),
    {
      put: (...args) => {
        puts.push(args[3]);
        return "stale_epoch";
      },
    },
  );
  const service = createSitesService({
    store: oneProfileStore(),
    hosting: countingHosting(counter),
    inventory,
    now: () => NOW,
  });
  const result = await service.list(LIST_ALL);
  assert.equal(counter.calls, 3);
  assert.equal(puts.length, 3);
  assert.equal(result.cached, false);
  assert.equal(result.groups[0].sites[0].displayName, "Live");
  assert.equal(service.warm("__all__", true), undefined, "nothing was stored");
});

test("a listing too large to store is still returned; it is just not cached", async () => {
  const counter = { calls: 0 };
  const service = createSitesService({
    store: oneProfileStore(),
    hosting: countingHosting(counter),
    inventory: inventoryWith(
      inventoryStore(() => NOW),
      {
        put: () => "too_large",
      },
    ),
    now: () => NOW,
  });
  const result = await service.list(LIST_ALL);
  assert.equal(result.groups.length, 1);
  assert.equal(service.warm("__all__", true), undefined);
  await service.list(LIST_ALL);
  assert.equal(counter.calls, 2);
});

test("a row this build cannot read is treated as nothing cached, never as an error", async () => {
  const counter = { calls: 0 };
  const inventory = inventoryStore(() => NOW);
  for (const garbage of [
    null,
    "text",
    { groups: "no" },
    { groups: [{ profile: 1 }] },
    { groups: [{ profile: "p", provider: "not-a-provider", sites: [] }] },
    { groups: [{ profile: "p", provider: "kinsta", sites: "no" }] },
  ]) {
    inventory.invalidate();
    inventory.put("__all__", true, garbage, inventory.epoch());
    const service = createSitesService({
      store: oneProfileStore(),
      hosting: countingHosting(counter),
      inventory,
      now: () => NOW,
    });
    assert.equal(service.warm("__all__", true), undefined);
    assert.equal(service.snapshot("__all__", true), undefined);
    assert.equal(
      service.envResolver()({
        profile: "p",
        siteId: "s",
        envId: "e",
        storedName: "",
      }).name,
      "e",
    );
    assert.equal(service.resolveSite("p", "s"), undefined);
    assert.equal((await service.list(LIST_ALL)).groups.length, 1);
  }
});

test("invalidate drops the cache and the __all__ snapshot, and the named profile's rows", async () => {
  const counter = { calls: 0 };
  const inventory = inventoryStore(() => NOW);
  const service = createSitesService({
    store: oneProfileStore(),
    hosting: countingHosting(counter),
    inventory,
    now: () => NOW,
  });
  await service.list(LIST_ALL);
  await service.list({ profile: "prod", includeEnvs: true, refresh: false });
  await service.list({ profile: "prod", includeEnvs: false, refresh: false });
  const epoch = inventory.epoch();
  service.invalidate({ profile: "prod" });
  assert.ok(inventory.epoch() > epoch);
  assert.equal(service.warm("__all__", true), undefined);
  assert.equal(service.snapshot("__all__", true), undefined);
  assert.equal(service.snapshot("prod", true), undefined);
  assert.equal(service.snapshot("prod", false), undefined);
});

test("restrictToProfiles keeps only accounts that exist now, with the provider they have now", () => {
  const group = (profile, provider) => ({ profile, provider, sites: [] });
  const result = {
    profile: "__all__",
    includeEnvs: true,
    cached: true,
    storedAt: 1,
    expiresAt: null,
    groups: [
      group("a", "kinsta"),
      group("b", "kinsta"),
      group("c", "pantheon"),
    ],
  };
  const kept = restrictToProfiles(
    result,
    new Map([
      ["a", "kinsta"],
      ["c", "wpengine"],
    ]),
  );
  assert.deepEqual(
    kept.groups.map((entry) => entry.profile),
    ["a"],
  );
  // Nothing to remove: the same object comes back, and absent stays absent.
  const all = new Map([
    ["a", "kinsta"],
    ["b", "kinsta"],
    ["c", "pantheon"],
  ]);
  assert.equal(restrictToProfiles(result, all), result);
  assert.equal(restrictToProfiles(undefined, all), undefined);
});
