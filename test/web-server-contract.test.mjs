// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard's route table and the pipeline around it: pages, the app shell,
 * 404 and 405, the mutation-token invariant, the frozen route surface, removed
 * routes, the status map, and the build's asset directories.
 *
 * Fully offline and socket-free: the pipeline is driven through
 * `app.dispatch(request)` with a plain request object, and `app.handle` where a
 * real `Response` is the point. The guards that used to live here — the loopback
 * bind, `Host`, `Origin`, `Sec-Fetch-Site` — belong to the Worker now and are
 * tested there; the token guard, the body cap, HEAD and the security headers are
 * in `web-app-contract.test.mjs`.
 */

import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actorKey } from "../dist/cloudflare/actor.js";
import { CliError } from "../dist/errors.js";
import {
  createRouteTable,
  DEFERRED_ROUTES,
  PAGE_ROUTE_PATHS,
} from "../dist/web/index.js";
import {
  TOKEN,
  TOKEN_HEADER,
  actor,
  fixture,
  request,
  unescapeHtml,
  webRequest,
} from "./web-app-support.mjs";

const TEST_ROUTES = [
  {
    method: "GET",
    path: "/_dashboard/test/guarded",
    auth: "token",
    handler: () => ({
      kind: "text",
      status: 200,
      contentType: "text/plain; charset=utf-8",
      body: "reached",
    }),
  },
  // Deliberately NOT under `/_dashboard/`: that prefix may not carry a public
  // row, and `createRouteTable` refuses to build a table that contains one.
  {
    method: "GET",
    path: "/test/cli-error",
    auth: "public",
    handler: () => {
      throw new CliError("rate_limited", "Slow down.");
    },
  },
  {
    method: "GET",
    path: "/test/plain-error",
    auth: "public",
    handler: () => {
      throw new Error("a stack trace that must not reach the browser");
    },
  },
];

/**
 * The minimum `RouteContext`. A test that only wants the *table* still has to
 * supply the context a handler would close over, which is the point: a handler
 * cannot be constructed without the things it needs.
 */
function routeContext(overrides = {}) {
  return {
    loadConfigView: async () => ({
      profiles: [],
      pushes: [],
      version: "0.0.0-test",
    }),
    version: "0.0.0-test",
    token: TOKEN,
    actor: actor(),
    signal: new AbortController().signal,
    now: () => 1_700_000_000_000,
    history: { list: async () => [] },
    providers: {
      upsert: async () => ({ name: "x" }),
      remove: async () => ({ name: "x" }),
      validate: async () => ({}),
      recordChecked: () => undefined,
      clearChecked: () => undefined,
      lastChecked: () => null,
    },
    sites: {
      list: async () => ({
        profile: "__all__",
        includeEnvs: true,
        cached: false,
        storedAt: null,
        expiresAt: null,
        groups: [],
      }),
      snapshot: () => undefined,
      warm: () => undefined,
      invalidate: () => undefined,
      envResolver:
        () =>
        ({ envId }) => ({ name: envId, domain: "" }),
      resolveSite: () => undefined,
    },
    pushes: { upsert: async () => "x", remove: async () => "x" },
    setupJobs: {
      getFor: async () => undefined,
      latestFor: async () => undefined,
    },
    acknowledgements: {
      forUser: () => ({ accepted: async () => true, accept: async () => {} }),
    },
    sourceUrl: "https://source.example/novamira-hq",
    ...overrides,
  };
}

async function accepted(f) {
  f.runtime.acknowledgements.record(actorKey(actor()));
}

/* -------------------------------------------------------------------------- */
/* Per-user acknowledgement through the push routes                           */
/* -------------------------------------------------------------------------- */

test("app acknowledgement and the push routes use token-protected POST routes", async () => {
  const f = await fixture();
  try {
    const initial = await f.app.dispatch(request("/sites"));
    assert.match(initial.body.markup, /Before you start/);
    for (const path of [
      "/_dashboard/app/acknowledge",
      "/_dashboard/pushes/plan",
      "/_dashboard/pushes/apply",
    ]) {
      assert.equal((await f.app.dispatch(request(path))).status, 405);
      assert.equal(
        (await f.app.dispatch(request(path, { method: "POST" }))).status,
        403,
      );
    }
    assert.equal(
      f.runtime.acknowledgements.isAccepted(actorKey(actor())),
      false,
    );
    const patches = [];
    const stream = {
      patchSignals() {},
      patchElements(value) {
        patches.push(value);
      },
      close() {},
    };
    const acknowledgement = await f.app.dispatch(
      request("/_dashboard/app/acknowledge", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(acknowledgement.kind, "sse");
    await acknowledgement.run(stream);
    assert.equal(
      f.runtime.acknowledgements.isAccepted(actorKey(actor())),
      true,
    );
    assert.ok(patches.length >= 3);
    const { renderHtml } = await import("../dist/web/html.js");
    const repainted = patches.map(renderHtml).join("");
    assert.match(repainted, /<h1>Add hosting account<\/h1>/);
    assert.doesNotMatch(repainted, /Add site|Connect your agents/);
    const page = await f.app.dispatch(request("/sites"));
    assert.doesNotMatch(page.body.markup, /Before you start/);
    const review = await f.app.dispatch(request("/?review-notice=1"));
    assert.match(review.body.markup, /Before you start/);
    assert.doesNotMatch(
      review.body.markup,
      /I understand and accept|\/_dashboard\/app\/acknowledge/,
    );
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Pages, 404 and 405                                                         */
/* -------------------------------------------------------------------------- */

test("every routed page renders the shell with all three patch targets", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    for (const path of PAGE_ROUTE_PATHS) {
      const response = await f.app.dispatch(request(path));
      assert.equal(response.kind, "html", path);
      assert.equal(response.status, 200, path);
      const markup = response.body.markup;
      for (const id of ['id="main"', 'id="nav"', 'id="toast"'])
        assert.ok(markup.includes(id), `${path} ${id}`);
      assert.ok(markup.startsWith("<!doctype html>"), path);
    }
  } finally {
    await f.cleanup();
  }
});

test("#main carries its per-page class, and renderPlaceholderBody is gone", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    for (const [path, page] of [
      ["/", "sites"],
      ["/hosting-accounts", "providers"],
      ["/sites", "sites"],
      ["/how-to-use", "how-to-use"],
      ["/push", "pushes"],
      ["/push/new", "push-new"],
      ["/novamira-setup", "novamira-setup"],
    ]) {
      const markup = (await f.app.dispatch(request(path))).body.markup;
      assert.ok(
        markup.includes(
          `<main id="main" tabindex="-1" class="main main-${page}">`,
        ),
        `${path} is missing its per-page #main class`,
      );
    }
  } finally {
    await f.cleanup();
  }
  // 6a's empty body is deleted, not deprecated: `views/pages.ts` replaced it.
  const layout = await import("../dist/web/views/layout.js");
  assert.equal(layout.renderPlaceholderBody, undefined);
  const barrel = await import("../dist/web/index.js");
  assert.equal(barrel.renderPlaceholderBody, undefined);
});

test("the nav active link follows the two page aliases", async () => {
  const f = await fixture();
  const activeHref = (markup) =>
    /<a class="nav-link active" href="([^"]+)"/.exec(markup)?.[1];
  try {
    await accepted(f);
    for (const [path, href] of [
      ["/", "/sites"],
      ["/hosting-accounts", "/hosting-accounts"],
      ["/sites", "/sites"],
      ["/how-to-use", undefined],
      ["/novamira-setup", "/sites"],
      ["/push", "/push"],
      ["/push/new", "/push"],
    ]) {
      const response = await f.app.dispatch(request(path));
      assert.equal(activeHref(response.body.markup), href, path);
    }
  } finally {
    await f.cleanup();
  }
});

test("How to use it explains the complete handoff and links to both entry paths", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    const response = await f.app.dispatch(request("/how-to-use"));
    const markup = response.body.markup;
    for (const want of [
      "<h1>How to use it</h1>",
      ">Add a hosting account</strong>",
      ">Set up Novamira</strong>",
      ">Ask your AI</strong>",
      'href="/hosting-accounts?new=host"',
      'href="/sites"',
      "Authorize the site from your own computer with the Novamira CLI",
      "does not contain an AI chat",
      "never holds a site's credentials",
    ])
      assert.ok(markup.includes(want), want);
    // The local-machine hand-offs of the desktop app are gone, link and copy;
    // without a configured public origin the page says nothing about MCP at all.
    for (const gone of [
      "/sites?new=cli",
      "/configure-ai",
      "/mcp",
      "MCP",
      "Configure AI",
      "Configure MCP",
      "this computer",
      "skill installation",
    ])
      assert.ok(!markup.includes(gone), gone);
  } finally {
    await f.cleanup();
  }
});

test("How to use it states the real MCP endpoint when the public origin is configured", async () => {
  const f = await fixture({ publicOrigin: "https://hq.example" });
  try {
    await accepted(f);
    const markup = (await f.app.dispatch(request("/how-to-use"))).body.markup;
    assert.match(
      markup,
      /<code class="mcp-endpoint">https:\/\/hq\.example\/mcp<\/code>/,
    );
    // Stated as text for people to copy, never as a link, form or request.
    assert.doesNotMatch(markup, /(?:href|action|data-on[^=]*)="[^"]*\/mcp/);
    assert.match(markup, /hosting only|These tools cover hosting only/);
  } finally {
    await f.cleanup();
  }
});

test("a public origin or source URL that is not plain https is refused at construction", async () => {
  const { createDashboardApp } = await import("../dist/web/app.js");
  const f = await fixture();
  try {
    for (const bad of [
      { publicOrigin: "http://hq.example" },
      { publicOrigin: "https://hq.example/app" },
      { publicOrigin: "javascript:alert(1)" },
      { publicOrigin: "https://user:pw@hq.example" },
      { sourceUrl: "http://source.example" },
      { sourceUrl: "javascript:alert(1)" },
      { sourceUrl: "https://source.example/a b" },
      { sourceUrl: "data:text/html,<b>" },
      { sourceUrl: "" },
      { sourceUrl: "//source.example/x" },
    ])
      assert.throws(
        () => createDashboardApp({ ...f.dependencies, ...bad }),
        (error) => {
          assert.equal(error.code, "config_error", JSON.stringify(bad));
          return true;
        },
        JSON.stringify(bad),
      );
    // And the accepted forms are normalized.
    const ok = createDashboardApp({
      ...f.dependencies,
      sourceUrl: "https://source.example/novamira-hq#readme",
      publicOrigin: "https://hq.example/",
    });
    assert.ok(ok);
  } finally {
    await f.cleanup();
  }
});

test("the sidebar offers one direct Add hosting account link", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    const markup = (await f.app.dispatch(request("/hosting-accounts"))).body
      .markup;
    // An anchor is inline, a <button> is inline-block. The pair that keeps the
    // link a full-width button is this element plus `.new-button`'s `display`
    // in app.css, so pin both together.
    assert.ok(
      markup.includes(
        '<a class="button primary new-button" href="/hosting-accounts?new=host">Add hosting account</a>',
      ),
    );
    for (const gone of [
      ">Add site</button>",
      "<strong>Manually</strong>",
      'class="new-pop"',
      "/sites?new=cli",
      "Connect an existing Novamira site",
    ])
      assert.ok(!markup.includes(gone), gone);
    const css = await readFile(
      new URL("../src/web/static/app.css", import.meta.url),
      "utf8",
    );
    const rule = /\.new-button \{([^}]*)\}/.exec(css)?.[1] ?? "";
    assert.match(rule, /display:\s*(flex|inline-flex|block|grid)/);
    assert.match(rule, /width:\s*100%/);
  } finally {
    await f.cleanup();
  }
});

test("the dashboard uses flat gold accents without yellow glows", async () => {
  const css = await readFile(
    new URL("../src/web/static/app.css", import.meta.url),
    "utf8",
  );
  assert.ok(!css.includes("gold-glow"));
  assert.ok(!css.includes("gold-focus"));
  assert.ok(!css.includes("rgba(248, 202, 80"));
  assert.match(
    css,
    /\.onboard-card\.feat \{[^}]*border-color:\s*var\(--border-strong\)/s,
  );
  assert.match(css, /input:focus,[^}]*outline:\s*2px solid var\(--gold\)/s);
});

test("an unknown path is a not_found failure envelope", async () => {
  const f = await fixture();
  try {
    const response = await f.app.dispatch(request("/nope"));
    assert.equal(response.kind, "json");
    assert.equal(response.status, 404);
    assert.equal(response.envelope.ok, false);
    assert.equal(response.envelope.error.code, "not_found");
  } finally {
    await f.cleanup();
  }
});

test("a wrong method on a known path is 405 with Allow", async () => {
  const f = await fixture();
  try {
    const response = await f.app.dispatch(
      request("/hosting-accounts", { method: "POST" }),
    );
    assert.equal(response.status, 405);
    assert.equal(response.headers.Allow, "GET, HEAD");
    assert.equal(response.envelope.error.code, "usage_error");
    // Static assets are the Worker's: the app answers no `/assets/` path.
    for (const method of ["GET", "HEAD", "POST"]) {
      const asset = await f.app.dispatch(
        request("/assets/app.css", { method }),
      );
      assert.equal(asset.status, 404, method);
      assert.equal(asset.envelope.error.code, "not_found");
    }
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* The token invariant                                                        */
/* -------------------------------------------------------------------------- */

test("a public route under /_dashboard/ is refused when the table is built", () => {
  for (const auth of ["public", undefined]) {
    assert.throws(
      () =>
        createRouteTable(
          routeContext({
            extraRoutes: [
              {
                method: "POST",
                path: "/_dashboard/test/public",
                auth,
                handler: () => ({ kind: "text", status: 200, body: "" }),
              },
            ],
          }),
        ),
      (error) => {
        assert.equal(error.code, "internal_error");
        assert.match(error.message, /must require the mutation token/);
        return true;
      },
      String(auth),
    );
  }
  // Every shipped row keeps the invariant: nothing under the prefix is public.
  const table = createRouteTable(routeContext());
  for (const route of table)
    if (route.path.startsWith("/_dashboard/"))
      assert.equal(route.auth, "token", route.path);
  // And the three credential-touching rows 6b-1 shipped are in it.
  for (const path of [
    "/_dashboard/providers/save",
    "/_dashboard/providers/remove",
    "/_dashboard/providers/validate",
  ])
    assert.ok(
      table.some((route) => route.path === path && route.auth === "token"),
      path,
    );
});

test("the token appears in the root data-signals, which round-trips to the declared keys", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    const markup = (await f.app.dispatch(request("/"))).body.markup;
    const signals = /<div class="shell" data-signals="([^"]*)"/.exec(markup);
    assert.ok(signals, "the shell carries the root signal object");
    const parsed = JSON.parse(unescapeHtml(signals[1]));
    assert.equal(parsed.token, f.app.token);
    assert.deepEqual(Object.keys(parsed).sort(), [
      "hostingTools",
      "providerForm",
      "pushForm",
      "restoreForm",
      "setup",
      "sites",
      "token",
    ]);
    assert.ok(!("siteForm" in parsed));
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* The frozen surface and the removed routes                                  */
/* -------------------------------------------------------------------------- */

/**
 * The shipped route surface, exactly as the route contract lists it. With
 * nothing left to defer, the property worth pinning is the *positive* one — the
 * dashboard answers these paths and no others — so a route added without a
 * contract row, a test row and a reviewer's attention fails here. The two asset
 * rows are gone: `/assets/*` is served by the Worker's assets binding.
 */
const SHIPPED_ROUTES = [
  "GET /about",
  "GET /",
  "GET /_dashboard/pushes/remove",
  "GET /_dashboard/pushes/save",
  "GET /_dashboard/providers/remove",
  "GET /_dashboard/providers/save",
  "GET /_dashboard/providers/validate",
  "GET /_dashboard/setup/jobs/",
  "GET /_dashboard/setup/start",
  "GET /_dashboard/sites",
  "GET /push",
  "GET /backup-restore",
  "GET /backup-create",
  "GET /hosting-tools",
  "GET /_dashboard/hosting-tools/run",
  "GET /_dashboard/jobs/resolve",
  "GET /_dashboard/backups/create-plan",
  "GET /_dashboard/backups/catalog",
  "GET /_dashboard/backups/plan",
  "GET /_dashboard/backups/apply",
  "GET /_dashboard/backups/status",
  "GET /push/new",
  "GET /history",
  "GET /hosting-activity",
  "GET /hosting-accounts",
  "GET /how-to-use",
  "GET /novamira-setup",
  "GET /providers",
  "GET /sites",
  "GET /_dashboard/app/acknowledge",
  "GET /_dashboard/pushes/plan",
  "GET /_dashboard/pushes/apply",
  "GET /_dashboard/pushes/status",
];

test("the deferred-route list is empty and the shipped surface is frozen", async () => {
  assert.deepEqual([...DEFERRED_ROUTES], []);

  const f = await fixture();
  try {
    // The mechanism still works: a row declared here would have to 404.
    for (const entry of DEFERRED_ROUTES) {
      const response = await f.app.dispatch(
        request(entry.path, { headers: { [TOKEN_HEADER]: TOKEN } }),
      );
      assert.equal(response.status, 404, entry.path);
    }

    // Every path in the table answers something other than 404, and no path
    // outside it does. `matchRoute` collapses the method, so the surface is
    // listed as `GET <path>`; a POST-only path is reachable by GET as a 405,
    // which is the distinction being pinned.
    const table = createRouteTable(routeContext());
    const surface = [
      ...new Set(table.map((route) => `${"GET"} ${route.path}`)),
    ].sort();
    assert.deepEqual(surface, [...SHIPPED_ROUTES].sort());
    for (const route of table)
      if (route.path.startsWith("/_dashboard/"))
        assert.equal(route.auth, "token", route.path);
    // Nothing is served from an asset prefix, and no row is HEAD-only.
    assert.ok(table.every((route) => !route.path.startsWith("/assets")));
    assert.ok(table.every((route) => route.method !== "HEAD"));
  } finally {
    await f.cleanup();
  }
});

/**
 * Every path the hosted build removed, with the methods it used to take.
 *
 * Under the "honest 404 over stub" convention a removed route is absent from
 * the table and from `DEFERRED_ROUTES`, so it answers the generic 404 for any
 * method, token or not, and nothing the dashboard renders may link to it.
 */
const REMOVED_PATHS = [
  // Go's two deleted site-profile writes.
  "/_dashboard/sites/save",
  "/_dashboard/sites/remove",
  // Site connection and the site-CLI profile actions.
  "/_dashboard/connect",
  "/_dashboard/site-profiles/connect",
  "/_dashboard/site-profiles/logout",
  "/_dashboard/site-profiles/rename",
  "/_dashboard/site-profiles/remove",
  // Local AI-client setup: pages, bundle download, registrar.
  "/mcp",
  "/configure-ai",
  "/mcp/novamira-hq.mcpb",
  "/_dashboard/mcp/connect",
  "/_dashboard/mcp/verify",
  "/_dashboard/mcp/relocation/dismiss",
  "/_dashboard/agents/status",
  "/_dashboard/agents/install",
  "/_dashboard/agents/repair",
  "/_dashboard/agents/remove",
  "/_dashboard/agents/cancel",
  "/_dashboard/agents/dismiss",
  "/_dashboard/agents/command",
  // Pro and Read Mode: they ran PHP on a site through the site CLI.
  "/novamira-pro",
  "/read-mode",
  "/_dashboard/pro/save",
  "/_dashboard/pro/remove",
  "/_dashboard/pro/plan",
  "/_dashboard/pro/install",
  "/_dashboard/read-mode/check",
  "/_dashboard/read-mode/enable",
  // The desktop app's own pages.
  "/updates",
  "/_dashboard/updates/check",
  "/_dashboard/updates/install",
  "/diagnostics",
  "/_dashboard/diagnostics/doctor",
  "/_dashboard/diagnostics/capabilities",
  "/settings",
];

test("the removed local-machine and site-connection routes exist nowhere", async () => {
  assert.equal(
    DEFERRED_ROUTES.some((entry) => REMOVED_PATHS.includes(entry.path)),
    false,
  );
  const table = createRouteTable(routeContext());
  for (const route of table)
    assert.ok(!REMOVED_PATHS.includes(route.path), route.path);
  assert.ok(!PAGE_ROUTE_PATHS.some((path) => REMOVED_PATHS.includes(path)));
  const f = await fixture();
  try {
    await accepted(f);
    for (const path of REMOVED_PATHS) {
      for (const method of ["GET", "POST", "HEAD"]) {
        for (const headers of [{}, { [TOKEN_HEADER]: TOKEN }]) {
          const response = await f.app.dispatch(
            request(path, { method, headers }),
          );
          assert.equal(response.status, 404, `${method} ${path}`);
          assert.equal(response.envelope.error.code, "not_found");
        }
      }
    }
    // Nothing a page renders links to, posts to or loads one of them.
    for (const path of PAGE_ROUTE_PATHS) {
      const markup = (await f.app.dispatch(request(path))).body.markup;
      for (const removed of REMOVED_PATHS)
        assert.ok(!markup.includes(removed), `${path} mentions ${removed}`);
    }
    // ...nor does any shipped browser script.
    // (The vendored Datastar runtime is not ours to scan.)
    const staticRoot = fileURLToPath(
      new URL("../src/web/static/", import.meta.url),
    );
    for (const name of await readdir(staticRoot)) {
      if (!name.endsWith(".js") || name === "datastar.js") continue;
      const script = await readFile(join(staticRoot, name), "utf8");
      for (const removed of REMOVED_PATHS)
        assert.ok(!script.includes(removed), `${name} mentions ${removed}`);
    }
  } finally {
    await f.cleanup();
  }
});

test("the setup-jobs prefix row matches both shapes and is token-guarded", async () => {
  // The only prefix row. It has to match a job id and a job id plus `/stream`,
  // and it has to be guarded like every other `/_dashboard/*` row —
  // `createRouteTable` refuses to build a table where it is not, so the guard
  // below is the check that the row *exists* at all.
  const f = await fixture();
  try {
    for (const path of [
      "/_dashboard/setup/jobs/abc123",
      "/_dashboard/setup/jobs/abc123/stream",
    ]) {
      const anonymous = await f.app.dispatch(request(path));
      assert.equal(anonymous.status, 403, path);
      assert.equal(anonymous.envelope.error.code, "usage_error");
      // With the token the row is reached, and the unknown id is its own 404 —
      // a *routing* 404 would answer "No such dashboard route." instead.
      const authorized = await f.app.dispatch(
        request(path, { headers: { [TOKEN_HEADER]: TOKEN } }),
      );
      assert.equal(authorized.status, 404, path);
      assert.equal(authorized.envelope.error.message, "Setup job not found.");
    }
    // A POST to the prefix is a 405 with an Allow header, not a 404: the path
    // exists, the method does not.
    const wrongMethod = await f.app.dispatch(
      request("/_dashboard/setup/jobs/abc123", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.Allow, "GET");
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Error mapping, and dispatch against the Web adapter                        */
/* -------------------------------------------------------------------------- */

test("a handler failure becomes the mapped status and a redacted envelope", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    const mapped = await f.app.dispatch(request("/test/cli-error"));
    assert.equal(mapped.status, 429);
    assert.equal(mapped.envelope.error.code, "rate_limited");

    const plain = await f.app.dispatch(request("/test/plain-error"));
    assert.equal(plain.status, 500);
    assert.equal(plain.envelope.error.code, "internal_error");
    const body = JSON.stringify(plain.envelope);
    assert.ok(!body.includes("stack trace"));
    assert.ok(!body.includes("web-server-contract"));
    // A diagnostic carries the code and the path, never the message.
    assert.deepEqual(f.diagnostics.map((entry) => entry.payload.code).sort(), [
      "internal_error",
      "rate_limited",
    ]);
  } finally {
    await f.cleanup();
  }
});

test("dispatch and the Web adapter agree", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    for (const path of ["/about", "/nope"]) {
      const direct = await f.app.dispatch(request(path));
      const overWire = await f.app.handle(webRequest(path));
      assert.equal(overWire.status, direct.status, path);
      const text = await overWire.text();
      if (direct.kind === "html") assert.equal(text, direct.body.markup, path);
      else assert.equal(text, `${JSON.stringify(direct.envelope)}\n`, path);
    }
  } finally {
    await f.cleanup();
  }
});

test("a POST route that reads its body still streams its patches through the adapter", async () => {
  // The regression this pins: on Node an `IncomingMessage` emitted `close` as
  // soon as its body had been consumed and the old SDK wiring ended the response
  // from it, so every `POST` under `/_dashboard/` answered a real mutation with
  // `200` and zero bytes. The Web adapter reads the body first and streams after.
  const f = await fixture();
  try {
    const response = await f.app.handle(
      webRequest("/_dashboard/pushes/save", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ pushForm: {} }),
      }),
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const body = await response.text();
    assert.notEqual(body, "", "the SSE stream wrote nothing");
    assert.match(body, /^event: datastar-patch-elements$/m);
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* The build's asset directories                                              */
/* -------------------------------------------------------------------------- */

async function filesUnder(directory, prefix = "") {
  const found = [];
  for (const entry of await readdir(join(directory, prefix), {
    withFileTypes: true,
  })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory())
      found.push(...(await filesUnder(directory, relative)));
    else found.push(relative);
  }
  return found.sort();
}

const REQUIRED_ASSETS = [
  "app.css",
  "datastar.js",
  "relative-time.js",
  "sites-filter.js",
  "ui-feedback.js",
  "novamira-hq-logo-white.svg",
  "fonts/montserrat-var.woff2",
  "fonts/montserrat-OFL.txt",
  "fonts/jetbrains-mono-var.woff2",
  "fonts/jetbrains-mono-OFL.txt",
];

test("the build ships all assets under dist/web/static and public/assets", async () => {
  const dist = new URL("../dist/web/static/", import.meta.url);
  const assets = new URL("../public/assets/", import.meta.url);
  for (const asset of REQUIRED_ASSETS) {
    for (const root of [dist, assets]) {
      const bytes = await readFile(new URL(asset, root));
      assert.ok(bytes.byteLength > 0, `${root.pathname}${asset}`);
    }
  }
  for (const root of [dist, assets]) {
    const notices = await readFile(
      new URL("third-party-notices.txt", root),
      "utf8",
    );
    assert.match(notices, /LEGAL AND THIRD-PARTY NOTICES/);
  }
  for (const licence of [
    "fonts/montserrat-OFL.txt",
    "fonts/jetbrains-mono-OFL.txt",
  ]) {
    const text = await readFile(new URL(licence, assets), "utf8");
    assert.match(text, /SIL OPEN FONT LICENSE/i, licence);
  }
});

test("public/assets is exactly the source assets plus the notices, byte for byte", async () => {
  const source = fileURLToPath(new URL("../src/web/static/", import.meta.url));
  const assets = fileURLToPath(new URL("../public/assets/", import.meta.url));
  const expected = [
    ...(await filesUnder(source)),
    "third-party-notices.txt",
  ].sort();
  assert.deepEqual(await filesUnder(assets), expected);
  for (const relative of await filesUnder(source)) {
    assert.deepEqual(
      await readFile(join(assets, relative)),
      await readFile(join(source, relative)),
      relative,
    );
  }
  assert.deepEqual(
    await readFile(join(assets, "third-party-notices.txt")),
    await readFile(
      fileURLToPath(
        new URL("../dist/web/static/third-party-notices.txt", import.meta.url),
      ),
    ),
  );
  assert.ok((await stat(assets)).isDirectory());
});

test("every /assets/ URL a page references is in the deployable asset directory", async () => {
  const f = await fixture();
  try {
    await accepted(f);
    const assets = fileURLToPath(new URL("../public/assets/", import.meta.url));
    const available = new Set(await filesUnder(assets));
    const referenced = new Set();
    for (const path of PAGE_ROUTE_PATHS) {
      const markup = (await f.app.dispatch(request(path))).body.markup;
      for (const match of markup.matchAll(/(?:href|src)="\/assets\/([^"]+)"/g))
        referenced.add(match[1]);
    }
    const css = await readFile(join(assets, "app.css"), "utf8");
    for (const match of css.matchAll(/url\(\s*["']?\/assets\/([^)"']+)/g))
      referenced.add(match[1]);
    assert.ok(referenced.size >= 6, [...referenced].join(", "));
    for (const asset of referenced)
      assert.ok(available.has(asset), `${asset} is referenced but not shipped`);
  } finally {
    await f.cleanup();
  }
});
