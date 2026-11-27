// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static guarantees of the Worker package: which modules may import
 * `cloudflare:workers`, that nothing the pipeline or the Workspace core reaches
 * imports a Node built-in workerd cannot run, and that none of it reads
 * `process.env` or writes to the console.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const SRC = join(ROOT, "src");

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

function files(directory, extension) {
  const out = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) out.push(...files(path, extension));
    else if (name.endsWith(extension) && !name.endsWith(".d.ts"))
      out.push(path);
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

const isBuiltin = (specifier) =>
  specifier.startsWith("node:") ||
  (!specifier.startsWith(".") && !specifier.startsWith("cloudflare:"));
const builtinName = (specifier) => specifier.replace(/^node:/, "");

/** The Worker package's own modules. */
const OWN_SRC = [
  join(SRC, "cloudflare", "worker.ts"),
  join(SRC, "cloudflare", "workspace.ts"),
  join(SRC, "cloudflare", "workspace-core.ts"),
  join(SRC, "cloudflare", "assets.ts"),
  join(SRC, "cloudflare", "do", "migrations", "004-worker.ts"),
  ...files(join(SRC, "cloudflare", "worker"), ".ts"),
  ...files(join(SRC, "cloudflare", "auth"), ".ts"),
  ...files(join(SRC, "cloudflare", "http"), ".ts"),
];

test("only worker.ts and workspace.ts may import cloudflare:workers (today only the class module does)", () => {
  const importers = files(join(SRC, "cloudflare"), ".ts")
    .filter((file) =>
      importsOf(file).some((specifier) => specifier === "cloudflare:workers"),
    )
    .map((file) => relative(SRC, file))
    .sort();
  const allowed = new Set(["cloudflare/worker.ts", "cloudflare/workspace.ts"]);
  for (const importer of importers) {
    assert.ok(allowed.has(importer), `${importer} imports cloudflare:workers`);
  }
  assert.ok(importers.includes("cloudflare/workspace.ts"));
});

test("the main module exports only classes and functions: workerd refuses to load anything else", () => {
  // Found by running the production entry in workerd (scripts/workerd-smoke.mjs,
  // phase 2): re-exporting a Symbol from worker.ts failed the whole module load
  // with "Incorrect type for map entry ... not of type 'function or ExportedHandler'".
  const source = readFileSync(join(SRC, "cloudflare", "worker.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  assert.ok(
    !/^export\s+(const|let|var|enum|abstract)\b/m.test(source),
    "worker.ts exports a value that is not a class or function",
  );
  for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    const names = match[1]
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "" && !name.startsWith("type "));
    assert.deepEqual(
      names,
      ["Workspace"],
      "only the Durable Object class is re-exported",
    );
  }
  assert.ok(!/CREATE_SERVICES/.test(source.replace(/\/\*[\s\S]*?\*\//g, "")));
});

test("the Worker package never reads process.env or writes to the console", () => {
  for (const file of OWN_SRC) {
    const code = readFileSync(file, "utf8")
      // Comments may mention both.
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    assert.ok(
      !/process\.env/.test(code),
      `${relative(SRC, file)} reads process.env`,
    );
    assert.ok(!/\bconsole\./.test(code), `${relative(SRC, file)} uses console`);
    assert.ok(
      readFileSync(file, "utf8").startsWith(
        "// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>\n// SPDX-License-Identifier: AGPL-3.0-or-later\n",
      ),
      `${relative(SRC, file)} lacks the SPDX header`,
    );
  }
});

/**
 * The relative-import closure of the pipeline and the core. The known edge
 * `config/schema.js -> credentials/store.js` (the file-backed credential shim,
 * owned by the config/credentials package, which still re-exports the desktop
 * backend) is cut; it disappears when `schema.ts` imports `credentials/neutral.js`.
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
      if (specifier.startsWith("cloudflare:")) {
        found.push(
          [...chain, file].map((f) => relative(DIST, f)).join(" -> ") +
            ` => ${specifier}`,
        );
        continue;
      }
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

test("nothing the pipeline, the asset server or the Workspace core reach imports a forbidden built-in or cloudflare:workers", () => {
  const entries = [
    join(DIST, "cloudflare", "worker", "pipeline.js"),
    join(DIST, "cloudflare", "assets.js"),
    join(DIST, "cloudflare", "workspace-core.js"),
  ];
  const { found, files: count } = violations(entries);
  assert.ok(
    count > 40,
    `the walk followed relative imports (${String(count)} files)`,
  );
  assert.deepEqual(found, []);
});

test("node:sqlite is imported only by the test adapter", () => {
  const importers = files(join(SRC), ".ts")
    .filter((file) => importsOf(file).some((s) => builtinName(s) === "sqlite"))
    .map((file) => relative(SRC, file));
  assert.deepEqual(importers, ["cloudflare/do/node-sqlite.ts"]);
});
