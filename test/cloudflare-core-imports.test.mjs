// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// Static guarantees of the core stores: they never import node:fs (or anything
// else workerd cannot run).

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist");

/** Node built-ins that must never be reachable from the Worker bundle. */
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

/** Built-ins the stores may use: all of them work in workerd (see PROBES.md). */
const ALLOWED = new Set([
  "crypto",
  "async_hooks",
  "util",
  "buffer",
  "url",
  "path",
  "zlib",
  "timers/promises",
]);

function jsFiles(directory) {
  const out = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) out.push(...jsFiles(path));
    else if (name.endsWith(".js")) out.push(path);
  }
  return out;
}

function importsOf(file) {
  const source = readFileSync(file, "utf8");
  const found = [];
  const pattern =
    /(?:^|\n)\s*(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|(?:^|[^.\w])import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(pattern))
    found.push(match[1] ?? match[2] ?? match[3] ?? match[4]);
  return found;
}

const builtinName = (specifier) => specifier.replace(/^node:/, "");
const isBuiltin = (specifier) =>
  specifier.startsWith("node:") || !specifier.startsWith(".");

// The files this work package owns, plus the neutral modules it extracted.
const OWNED = [
  ...jsFiles(join(DIST, "cloudflare", "do", "stores")),
  ...jsFiles(join(DIST, "cloudflare", "do", "crypto")),
  join(DIST, "cloudflare", "do", "migrations", "001-core.js"),
  ...jsFiles(join(DIST, "storage")),
  join(DIST, "credentials", "neutral.js"),
  join(DIST, "history", "entry.js"),
];

test("the compiled core stores import no node:fs, child_process, http, readline, os or sqlite", () => {
  assert.ok(OWNED.length >= 18, "the scan found the files");
  for (const file of OWNED) {
    for (const specifier of importsOf(file).filter(isBuiltin)) {
      const name = builtinName(specifier);
      assert.ok(
        !FORBIDDEN.has(name),
        `${relative(DIST, file)} imports ${specifier}`,
      );
      assert.ok(
        ALLOWED.has(name),
        `${relative(DIST, file)} imports ${specifier}, which is not on the workerd-safe list`,
      );
    }
  }
});

/**
 * Walk the relative-import closure of the owned files and report every chain
 * that reaches a forbidden built-in. There are no cut edges: `config/schema.js`
 * takes `isCredentialId` from `credentials/neutral.js`, so nothing a store
 * imports reaches `node:fs` or `node:child_process`.
 */
function violations(entries) {
  const seen = new Set();
  const found = [];
  const visit = (file, chain) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (isBuiltin(specifier)) {
        if (FORBIDDEN.has(builtinName(specifier)))
          found.push(
            [...chain, file].map((f) => relative(DIST, f)).join(" -> ") +
              ` => ${specifier}`,
          );
        continue;
      }
      const target = resolve(dirname(file), specifier);
      visit(target, [...chain, file]);
    }
  };
  for (const entry of entries) visit(entry, []);
  return { found, files: seen.size };
}

test("nothing the stores import, transitively, reaches a forbidden built-in", () => {
  const { found, files } = violations(OWNED);
  assert.ok(files > OWNED.length, "the walk followed relative imports");
  assert.deepEqual(found, []);
});

test("the ports module is type-only: it exports no runtime value", async () => {
  const ports = await import("../dist/storage/ports.js");
  assert.deepEqual(Object.keys(ports), []);
});
