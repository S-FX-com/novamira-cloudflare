// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// Static guarantees of the core stores: they never import node:fs (or anything
// else workerd cannot run), and the extraction left every old import path
// working with the very same values.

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
 * that reaches a forbidden built-in.
 *
 * `config/schema.js -> credentials/store.js` is cut: schema.ts is owned by
 * another work package and still takes `isCredentialId` from the store shim,
 * which re-exports the file backend. Pointing that one import at
 * `credentials/neutral.js` removes the cut; every other path is checked.
 */
const CUT_EDGES = new Set([
  `${join(DIST, "config", "schema.js")} -> ${join(DIST, "credentials", "store.js")}`,
]);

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
      if (CUT_EDGES.has(`${file} -> ${target}`)) continue;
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

test("the one known leak is exactly the schema -> store import", () => {
  // If this starts failing, schema.ts stopped importing the store shim: delete
  // CUT_EDGES and the test.
  const withoutCut = new Set();
  const seen = new Set();
  const visit = (file, chain) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (isBuiltin(specifier)) {
        if (FORBIDDEN.has(builtinName(specifier)))
          withoutCut.add(
            chain
              .concat(file)
              .map((f) => relative(DIST, f))
              .join(" -> "),
          );
        continue;
      }
      visit(resolve(dirname(file), specifier), [...chain, file]);
    }
  };
  for (const entry of OWNED) visit(entry, []);
  const schemaImportsStore = importsOf(
    join(DIST, "config", "schema.js"),
  ).includes("../credentials/store.js");
  if (!schemaImportsStore) {
    assert.equal(
      withoutCut.size,
      0,
      "schema.ts no longer leaks: remove the cut",
    );
    return;
  }
  assert.ok(withoutCut.size > 0, "the scan is able to see the leak it cuts");
  for (const chain of withoutCut)
    assert.match(chain, /config\/schema\.js -> credentials\/store\.js/, chain);
});

test("the ports module is type-only: it exports no runtime value", async () => {
  const ports = await import("../dist/storage/ports.js");
  assert.deepEqual(Object.keys(ports), []);
});

test("the extraction left every old import path working with the very same values", async () => {
  const neutral = await import("../dist/credentials/neutral.js");
  const store = await import("../dist/credentials/store.js");
  for (const name of [
    "SecretValue",
    "SECRET_PLACEHOLDER",
    "BackendCredentialStore",
    "credentialId",
    "isCredentialId",
    "beginCredentialTransaction",
    "withCredentialTransaction",
    "withLockedCredentialTransaction",
    "serializeCredentialRecord",
    "CREDENTIAL_RECORD_VERSION",
    "DEFAULT_CREDENTIAL_FIELD",
  ]) {
    assert.ok(neutral[name] !== undefined, `neutral exports ${name}`);
    assert.equal(store[name], neutral[name], `store re-exports ${name}`);
  }
  assert.equal(typeof store.createCredentialStore, "function");
  assert.equal(typeof store.FileCredentialBackend, "function");

  const keys = await import("../dist/storage/lock-keys.js");
  const profiles = await import("../dist/config/profiles.js");
  const lock = await import("../dist/config/lock.js");
  for (const name of [
    "hostingProfileLockKey",
    "pushLockKey",
    "HOSTING_PROFILE_LOCK_PREFIX",
    "PUSH_LOCK_PREFIX",
  ])
    assert.equal(profiles[name], keys[name], `profiles re-exports ${name}`);
  assert.equal(lock.CONFIG_LOCK_KEY, keys.CONFIG_LOCK_KEY);
  assert.equal(typeof profiles.ConfigStore, "function");
  assert.equal(typeof lock.ProfileLockManager, "function");

  const entry = await import("../dist/history/entry.js");
  const history = await import("../dist/history/index.js");
  for (const name of [
    "HISTORY_LIMIT",
    "needsAttention",
    "attentionEntries",
    "historyText",
  ])
    assert.equal(history[name], entry[name], `history re-exports ${name}`);
  assert.equal(typeof history.HistoryStore, "function");
});

test("the widened credential diagnostic keeps the desktop file backend's shape", async () => {
  const { FileCredentialBackend } =
    await import("../dist/credentials/store.js");
  const diagnostic = new FileCredentialBackend("/nowhere", {}).diagnostic();
  assert.deepEqual(Object.keys(diagnostic).sort(), [
    "backend",
    "osBackedEncryption",
    "warning",
  ]);
  assert.equal(diagnostic.backend, "file");
});
