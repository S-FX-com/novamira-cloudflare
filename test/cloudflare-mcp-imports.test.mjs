// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static guarantees of the MCP packages: what they may import (they run in the
 * Worker and the Durable Object), that they never read `process.env`, never
 * print, and that the pure MCP core does not depend on the OAuth library.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else if (path.endsWith(".ts") && !path.endsWith(".d.ts")) files.push(path);
  }
  return files;
}

/** The source without comments, so prose cannot trip a code check. */
function code(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

const MCP_CORE = walk(join(root, "src/mcp"));
const MCP_OAUTH = walk(join(root, "src/cloudflare/mcp"));

/** Every import/export-from specifier of a TypeScript source, type-only ones included. */
function specifiers(source) {
  const found = [];
  const pattern =
    /(?:import|export)\s[^'";]*?from\s*["']([^"']+)["']|import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gu;
  for (const match of source.matchAll(pattern))
    found.push(match[1] ?? match[2] ?? match[3]);
  return found;
}

const NODE_ALLOWED = new Set([
  "crypto",
  "util",
  "async_hooks",
  "timers/promises",
  "zlib",
  "buffer",
  "url",
  "path",
  "string_decoder",
  "events",
  "stream/web",
]);

const LIBRARY = "@cloudflare/workers-oauth-provider";

function check(files, { allowLibrary }) {
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const name = relative(root, file);
    assert.ok(
      source.startsWith(
        "// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>\n// SPDX-License-Identifier: AGPL-3.0-or-later\n",
      ),
      `${name}: SPDX header`,
    );
    for (const specifier of specifiers(source)) {
      if (specifier.startsWith(".")) {
        assert.match(
          specifier,
          /\.js$/u,
          `${name}: relative import without .js: ${specifier}`,
        );
        continue;
      }
      if (specifier.startsWith("node:")) {
        assert.ok(
          NODE_ALLOWED.has(specifier.slice(5)),
          `${name}: node:${specifier.slice(5)} is not Worker-safe`,
        );
        continue;
      }
      if (specifier === LIBRARY) {
        assert.ok(
          allowLibrary,
          `${name}: the pure MCP core must not import the OAuth library`,
        );
        continue;
      }
      assert.fail(`${name}: unexpected import ${specifier}`);
    }
    assert.doesNotMatch(
      source,
      /\bprocess\.env\b|\bprocess\b\.\w/u,
      `${name}: process is empty in production`,
    );
    assert.doesNotMatch(source, /\bconsole\./u, `${name}: no console in src`);
    assert.doesNotMatch(
      source,
      /\brequire\(|\beval\(|new Function\(/u,
      `${name}: dynamic code`,
    );
    assert.doesNotMatch(
      source,
      /\bBuffer\b/u,
      `${name}: Buffer is a Node global`,
    );
  }
}

test("the pure MCP core imports only relative modules, never the OAuth library", () => {
  assert.ok(MCP_CORE.length >= 9);
  check(MCP_CORE, { allowLibrary: false });
});

test("the Worker-side OAuth package imports only relative modules and the pinned library", () => {
  assert.ok(MCP_OAUTH.length >= 14);
  check(MCP_OAUTH, { allowLibrary: true });
});

test("the MCP core reaches no front end; of the Worker packages it imports only the type-only ports", () => {
  const ports = /^(\.\.\/)+cloudflare\/(actor|ops-port|workspace-port)\.js$/u;
  for (const file of MCP_CORE) {
    const name = relative(root, file);
    const source = readFileSync(file, "utf8");
    for (const specifier of specifiers(source)) {
      assert.doesNotMatch(
        specifier,
        /(^|\/)(web|cli|integration|provisioning|doctor|update)\//u,
        `${name}: ${specifier}`,
      );
      if (/cloudflare\//u.test(specifier)) {
        assert.match(specifier, ports, `${name}: ${specifier}`);
        // A port is a contract: it must be imported as a type, never as a value.
        const at = source.indexOf(specifier);
        assert.match(
          source.slice(source.lastIndexOf("import", at), at),
          /^import type\b/u,
          `${name}: ${specifier} must be a type-only import`,
        );
      }
    }
  }
});

test("the OAuth package builds options and exports no Worker, no provider instance and no global state", () => {
  const sources = MCP_OAUTH.map((file) => [
    relative(root, file),
    code(readFileSync(file, "utf8")),
  ]);
  for (const [name, source] of sources) {
    assert.doesNotMatch(
      source,
      /export default/u,
      `${name}: no default export (no Worker)`,
    );
    assert.doesNotMatch(
      source,
      /new OAuthProvider\b|new OAuthAuthorizationServer\b/u,
      `${name}: the provider is instantiated by the Worker`,
    );
    assert.doesNotMatch(
      source,
      /^(let|var)\s/mu,
      `${name}: module-level mutable binding`,
    );
    assert.doesNotMatch(source, /\bglobalThis\b/u, `${name}: global state`);
  }
});

test("the MCP handler and registry hold no module-level mutable state", () => {
  for (const file of MCP_CORE) {
    const source = readFileSync(file, "utf8");
    const name = relative(root, file);
    assert.doesNotMatch(
      source,
      /^(let|var)\s/mu,
      `${name}: module-level mutable binding`,
    );
    assert.doesNotMatch(
      source,
      /^const\s+\w+\s*(?::[^=]+)?=\s*(new Map|new Set|\[\]|\{\})\s*;?\s*$/mu,
      `${name}: module-level mutable collection`,
    );
  }
});

test("the library is pinned to one exact version", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(
    manifest.dependencies["@cloudflare/workers-oauth-provider"],
    "1.4.0",
  );
  const installed = JSON.parse(
    readFileSync(
      join(
        root,
        "node_modules/@cloudflare/workers-oauth-provider/package.json",
      ),
      "utf8",
    ),
  );
  assert.equal(installed.version, "1.4.0");
});
