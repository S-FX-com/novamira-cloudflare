// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Everything the Worker reaches through the provider layer imports only what
 * workerd can run. The roots are the modules the Workspace Durable Object
 * composes: the egress policy, the provider factory and all thirteen adapters,
 * the schema, the stored-only resolver, the receipt and token-cache modules,
 * the history client and the two provisioning seams. Their whole relative-import
 * closure is walked.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");

const FORBIDDEN = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "http",
  "https",
  "http2",
  "readline",
  "os",
  "sqlite",
  "net",
  "tls",
  "dgram",
  "worker_threads",
  "cluster",
  "vm",
]);
const ALLOWED = new Set([
  "crypto",
  "async_hooks",
  "util",
  "buffer",
  "url",
  "path",
  "zlib",
  "timers/promises",
  "string_decoder",
  "events",
  "stream/web",
]);

const ROOTS = [
  "cloudflare/egress/index.js",
  "cloudflare/do/receipt-store.js",
  "config/schema.js",
  "credentials/resolve.js",
  "credentials/neutral.js",
  "history/client.js",
  "hosting/factory.js",
  "hosting/endpoint-policy.js",
  "hosting/operation-receipts.js",
  "hosting/token-cache.js",
  "hosting/http-client.js",
  "hosting/novamira-archive.js",
  "hosting/providers/index.js",
  "provisioning/http.js",
  "provisioning/site-url.js",
].map((file) => join(DIST, file));

function importsOf(file) {
  const source = readFileSync(file, "utf8");
  const found = [];
  const pattern =
    /(?:^|\n)\s*(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|(?:^|[^.\w])import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(pattern))
    found.push(match[1] ?? match[2] ?? match[3] ?? match[4]);
  return found;
}

const isBuiltin = (specifier) =>
  specifier.startsWith("node:") || !specifier.startsWith(".");
const builtinName = (specifier) => specifier.replace(/^node:/, "");

function walk(entries) {
  const seen = new Set();
  const violations = [];
  const unlisted = [];
  const visit = (file, chain) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (isBuiltin(specifier)) {
        const name = builtinName(specifier);
        const where = `${[...chain, file].map((f) => relative(DIST, f)).join(" -> ")} => ${specifier}`;
        if (FORBIDDEN.has(name)) violations.push(where);
        else if (!ALLOWED.has(name)) unlisted.push(where);
        continue;
      }
      visit(resolve(dirname(file), specifier), [...chain, file]);
    }
  };
  for (const entry of entries) visit(entry, []);
  return { seen, violations, unlisted };
}

test("the provider layer's import closure reaches no forbidden built-in", () => {
  const { seen, violations, unlisted } = walk(ROOTS);
  assert.ok(
    seen.size > 50,
    `the walk followed the adapters (${String(seen.size)} files)`,
  );
  assert.deepEqual(violations, []);
  assert.deepEqual(unlisted, [], "every built-in is on the workerd-safe list");
});

test("the walk is able to see a leak: the file-backed stores are not in the closure", () => {
  const { seen } = walk(ROOTS);
  for (const leaky of [
    "credentials/store.js",
    "credentials/keychain-backends.js",
    "config/profiles.js",
    "config/lock.js",
    "config/file-security.js",
    "history/index.js",
  ])
    assert.ok(!seen.has(join(DIST, leaky)), `${leaky} must not be reachable`);
  // And the scan does see them when asked.
  const { violations } = walk([
    join(DIST, "credentials", "store.js"),
    join(DIST, "config", "profiles.js"),
  ]);
  assert.ok(violations.length > 0, "the scan can detect a forbidden built-in");
});

test("the resolver and the schema no longer import the file-backed credential store", () => {
  assert.ok(
    !importsOf(join(DIST, "config", "schema.js")).includes(
      "../credentials/store.js",
    ),
  );
  assert.ok(
    importsOf(join(DIST, "config", "schema.js")).includes(
      "../credentials/neutral.js",
    ),
  );
  assert.ok(
    !importsOf(join(DIST, "credentials", "resolve.js")).some((s) =>
      /store\.js|file-security|^node:fs/.test(s),
    ),
  );
});
