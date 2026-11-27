// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { actorKey } from "../dist/cloudflare/actor.js";
import { renderHtml } from "../dist/web/html.js";
import { renderAboutPage } from "../dist/web/views/about.js";
import { renderSidebar } from "../dist/web/views/layout.js";
import { actor, fixture, request } from "./web-app-support.mjs";

const SOURCE = "https://source.example/novamira-hq";

test("About text links inherit text color and stay underlined", () => {
  const css = readFileSync(
    new URL("../dist/web/static/app.css", import.meta.url),
    "utf8",
  );
  assert.match(
    css,
    /\.about-page \.text-link\s*\{[^}]*color: inherit;[^}]*text-decoration: underline;/,
  );
});

test("About displays the running version, attribution, license and the deployment's source link", () => {
  const markup = renderHtml(
    renderAboutPage({ version: "9.8.7-test" }, { sourceUrl: SOURCE }),
  );
  for (const text of [
    "About Novamira HQ",
    "9.8.7-test",
    "<dt>Developed by</dt><dd>Dynamic.ooo</dd>",
    "Ovation S.r.l.",
    "© 2026",
    "AGPL-3.0-or-later",
    "Legal notices",
    "every user of this service may receive the corresponding source code",
    'class="page flow-page about-page"',
    'class="details-list about-details"',
    '<footer class="button-row about-actions">',
    'href="/assets/third-party-notices.txt"',
    'href="https://novamira.ai"',
    `<a class="button secondary" href="${SOURCE}">Source code ↗</a>`,
  ])
    assert.ok(markup.includes(text), text);
  // AGPL section 13: the link is the running deployment's, not the upstream's.
  assert.ok(!markup.includes("github.com/use-novamira"));
  assert.ok(
    renderHtml(
      renderAboutPage({ version: "<unsafe>" }, { sourceUrl: SOURCE }),
    ).includes("&lt;unsafe&gt;"),
  );
  // The hosted service is not a desktop application: nothing about a local
  // runtime, an update channel or an uninstall guide.
  for (const text of [
    "/updates",
    "/settings",
    "LGPL",
    "V8",
    "App updates",
    "Uninstall",
    "local dashboard",
  ])
    assert.ok(!markup.includes(text), text);
  // A source link that is not plain https cannot be rendered at all.
  for (const bad of ["javascript:alert(1)", "http://source.example/", ""])
    assert.throws(
      () => renderAboutPage({ version: "1" }, { sourceUrl: bad }),
      undefined,
      bad,
    );
});

test("the About page of a running app shows its configured source link and version", async () => {
  const f = await fixture({
    sourceUrl: "https://forks.example/s-fx/novamira-hq",
  });
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    const markup = (await f.app.dispatch(request("/about"))).body.markup;
    assert.ok(markup.includes('href="https://forks.example/s-fx/novamira-hq"'));
    assert.ok(markup.includes("0.1.0-test"));
    assert.ok(!markup.includes("github.com/use-novamira"));
  } finally {
    await f.cleanup();
  }
});

test("sidebar footer contains About and the actual app version", () => {
  const markup = renderHtml(renderSidebar({ version: "9.8.7-test" }, "about"));
  assert.ok(
    markup.includes('class="sidebar-about" href="/about" aria-current="page"'),
  );
  assert.ok(
    markup.includes('<small class="sidebar-version">v9.8.7-test</small>'),
  );
  const footer = markup.match(/<div class="sidebar-foot">(.*?)<\/div>/s)?.[0];
  assert.ok(footer.includes('href="/about"'));
  assert.ok(!markup.includes("App updates"));
  assert.ok(!markup.includes("AGPL-3.0-or-later"));
  assert.ok(!markup.includes("© 2026"));
  // Without an identity the sidebar has no sign-out control.
  assert.ok(!markup.includes("Sign out"));
});

test("the sidebar shows the signed-in user (UPN, else name) and a Sign out form, and nothing about roles", () => {
  const view = { version: "1" };
  const withUpn = renderHtml(
    renderSidebar(view, "sites", true, {
      label: "ada@s-fx.com",
      csrf: "t".repeat(64),
    }),
  );
  assert.match(
    withUpn,
    /<span class="sidebar-user"><span class="sr-only">Signed in as <\/span>ada@s-fx\.com<\/span>/,
  );
  assert.match(
    withUpn,
    /<form class="sidebar-signout" method="post" action="\/auth\/logout">/,
  );
  assert.ok(!/roles?\b|admin/i.test(withUpn.replaceAll('class="', "")));
});

test("the signed-in label is the UPN, else the display name, else a short object id", async () => {
  const f = await fixture();
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    const sidebarUser = async (overrides) => {
      f.runtime.acknowledgements.record(actorKey(actor(overrides)));
      const markup = (
        await f.app.dispatch(request("/about"), { actor: actor(overrides) })
      ).body.markup;
      return /<span class="sidebar-user"><span class="sr-only">Signed in as <\/span>([^<]*)<\/span>/.exec(
        markup,
      )?.[1];
    };
    assert.equal(await sidebarUser({}), "ada@s-fx.com");
    assert.equal(
      await sidebarUser({ upn: undefined, name: "Ada Lovelace" }),
      "Ada Lovelace",
    );
    assert.equal(
      await sidebarUser({ upn: undefined, name: undefined }),
      "aaaaaaaa",
    );
    // A hostile display name is text, never markup.
    const hostile = await sidebarUser({ upn: "<b>x</b>" });
    assert.equal(hostile, "&lt;b&gt;x&lt;/b&gt;");
  } finally {
    await f.cleanup();
  }
});
