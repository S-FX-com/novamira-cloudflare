// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderHtml } from "../dist/web/html.js";
import { renderNav } from "../dist/web/views/layout.js";

test("primary navigation is the three hosting sections and nothing local", () => {
  const markup = renderHtml(renderNav("sites"));
  assert.ok(!markup.includes("How to use it"));
  assert.ok(!markup.includes('href="/how-to-use"'));
  assert.deepEqual(
    [...markup.matchAll(/<a class="nav-link[^>]*href="([^"]+)"/g)].map(
      (match) => match[1],
    ),
    ["/sites", "/hosting-accounts", "/push"],
  );
  for (const removed of ["Configure your AI", "Diagnostics", "Settings"])
    assert.ok(!markup.includes(removed), removed);
});

test("all page types share an outer container and left-aligned narrow content", () => {
  const css = readFileSync(
    new URL("../src/web/static/app.css", import.meta.url),
    "utf8",
  );
  assert.match(
    css,
    /\.page \{[^}]*max-width: 1360px;[^}]*--flow-width: 760px;/,
  );
  assert.match(
    css,
    /\.form-panel \{[^}]*width: 100%;[^}]*max-width: var\(--flow-width, 760px\);[^}]*justify-self: start;/,
  );
  assert.match(css, /\.flow-page > :not\(\.page-head\)/);
  assert.ok(!css.includes("max-width: 620px"));
  assert.ok(!css.includes(".connect-success-page { max-width:"));
  assert.match(
    css,
    /input::placeholder,\s*textarea::placeholder\s*\{[^}]*color: #757575;[^}]*font-weight: 400;[^}]*opacity: 1;/,
  );
});
