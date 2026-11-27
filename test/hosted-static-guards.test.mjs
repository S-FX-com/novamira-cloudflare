// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static guards over the whole of `src/`, the Worker and Durable Object code:
 *
 * 1. nothing imports a Node built-in that workerd cannot run or that a hosted
 *    service must never use (files, child processes, sockets, the readline
 *    that silently hangs), except the one named test adapter;
 * 2. the real import closure of the Worker and Workspace entry roots stays
 *    inside a short list of built-ins that work under `nodejs_compat`, with no
 *    exemptions at all, does not contain the `node:sqlite` test adapter, and
 *    reaches only the two runtime dependencies.
 *
 * (That nothing reads `process.env` is asserted over the same tree in
 * `hosting-workerd-fetch.test.mjs`.) They read the TypeScript sources, so they
 * need no build and cannot be fooled by a stale `dist/`. Comments are stripped
 * first: they may mention anything.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** Source text with block and line comments removed (strings are kept). */
function stripComments(source) {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
    } else if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      index = end === -1 ? source.length : end;
    } else if (char === '"' || char === "'" || char === "`") {
      // Copy a string literal whole, so `"https://x"` is not read as a comment.
      let end = index + 1;
      while (end < source.length && source[end] !== char) {
        end += source[end] === "\\" ? 2 : 1;
      }
      out += source.slice(index, end + 1);
      index = end + 1;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

function typeScriptFiles(directory) {
  const files = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name !== "static") files.push(...typeScriptFiles(path));
    } else if (name.endsWith(".ts")) files.push(path);
  }
  return files;
}

const FILES = typeScriptFiles(SRC).map((file) => ({
  file,
  name: relative(SRC, file).replaceAll("\\", "/"),
  code: stripComments(readFileSync(file, "utf8")),
}));

/** Every module specifier a file imports, re-exports, `import()`s or `require`s. */
function specifiersOf(code) {
  const found = [];
  const pattern =
    /(?:^|[\s;}])(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|(?:^|[\s;}])import\s*["']([^"']+)["']|(?:^|[^.\w])import\(\s*["']([^"']+)["']\s*\)|(?:^|[^.\w])require\(\s*["']([^"']+)["']\s*\)/gu;
  for (const match of code.matchAll(pattern))
    found.push(match[1] ?? match[2] ?? match[3] ?? match[4]);
  return found;
}

const isRelative = (specifier) => specifier.startsWith(".");
/** The built-in a specifier names (`fs` for `node:fs` and for `fs`), or `undefined`. */
const builtinOf = (specifier) =>
  !isRelative(specifier) && isBuiltin(specifier)
    ? specifier.replace(/^node:/u, "")
    : undefined;

/**
 * Built-ins a hosted service must never import: file system, processes,
 * sockets and servers, the TTY-bound `readline` (it loads in workerd and then
 * silently does nothing), threads and `vm`. `node:sqlite` is the unit tests'
 * stand-in for Durable Object SQL and exists only in the Node test adapter.
 */
const FORBIDDEN = new Set([
  "fs",
  "fs/promises",
  "child_process",
  "readline",
  "readline/promises",
  "os",
  "http",
  "https",
  "http2",
  "dgram",
  "cluster",
  "worker_threads",
  "vm",
  "tls",
  "dns",
  "dns/promises",
  "repl",
  "inspector",
  "sqlite",
  "process",
]);

/**
 * The only files under `src/` allowed to import something forbidden, each with
 * the reason. The closure test below proves none of them is reachable from the
 * Worker or the Workspace Durable Object.
 */
const EXEMPT = new Map([
  [
    "cloudflare/do/node-sqlite.ts",
    "the `node:sqlite` adapter the unit tests run the SQL stores on; the Durable Object uses `ctx.storage.sql`",
  ],
]);

/**
 * Built-ins the Worker's closure may use. Each works under `nodejs_compat`
 * (observed in workerd, `docs/hosted/PROBES.md`) and none touches a file, a
 * process or the network.
 */
const ALLOWED_IN_CLOSURE = new Map([
  ["crypto", "createHash, randomBytes, timingSafeEqual (probed)"],
  ["async_hooks", "AsyncLocalStorage for actor attribution (probed)"],
  ["buffer", "Buffer for byte handling (probed)"],
  ["zlib", "the plugin ZIP (probed)"],
  ["timers/promises", "setTimeout as a promise (probed)"],
  ["path", "pure string functions, supported by nodejs_compat"],
  ["util", "inspect and types (probed)"],
  ["events", "EventEmitter, in-memory only"],
  ["stream", "in-memory streams only"],
  ["stream/web", "the Web streams classes"],
  [
    "net",
    "`isIP`, `isIPv4` and `isIPv6` only (pure parsing); the sockets are checked below",
  ],
  ["string_decoder", "pure decoding"],
]);

test("the scan sees the sources", () => {
  assert.ok(FILES.length > 200, `found ${String(FILES.length)} files`);
  assert.ok(FILES.some((f) => f.name === "cloudflare/worker.ts"));
  assert.equal(
    stripComments('const a = "https://x.y"; // a comment'),
    'const a = "https://x.y"; ',
  );
});

test("nothing under src/ imports a Node built-in that workerd cannot or must not run, except the named exemptions", () => {
  const offenders = [];
  const used = new Set();
  for (const { name, code } of FILES) {
    for (const specifier of specifiersOf(code)) {
      const builtin = builtinOf(specifier);
      if (builtin === undefined || !FORBIDDEN.has(builtin)) continue;
      if (EXEMPT.has(name)) used.add(name);
      else offenders.push(`${name} imports ${specifier}`);
    }
  }
  assert.deepEqual(offenders, []);
  // An exemption nobody uses is a stale exemption.
  assert.deepEqual(
    [...EXEMPT.keys()].filter((name) => !used.has(name)),
    [],
    "remove the exemptions that no file needs any more",
  );
});

test("node:net may be imported for isIP parsing only, never for a socket", () => {
  const importing = [];
  for (const { name, code } of FILES) {
    // Every way of naming the module, then the clause must be a named import
    // of the three pure parsers; `import net from`, `* as net`, a bare
    // `import "node:net"`, a re-export or a dynamic `import()` all fail.
    const clauses = [
      ...code.matchAll(
        /import\s+(?:type\s+)?([^"';]*?)\s*from\s*["'](?:node:)?net["']/gu,
      ),
    ].map((match) => match[1].trim());
    const others =
      (code.match(/["'](?:node:)?net["']/gu) ?? []).length - clauses.length;
    if (clauses.length + Math.max(others, 0) === 0) continue;
    importing.push(name);
    assert.equal(
      others,
      0,
      `${name} names node:net in a form other than a static import`,
    );
    for (const clause of clauses)
      assert.match(
        clause,
        /^\{\s*(?:isIP|isIPv4|isIPv6)(?:\s*,\s*(?:isIP|isIPv4|isIPv6))*\s*,?\s*\}$/u,
        `${name} imports more than isIP from node:net: ${clause}`,
      );
  }
  // The scan itself recognises the bad forms.
  const bad = stripComments('import net from "node:net";\nimport("net");');
  assert.equal((bad.match(/["'](?:node:)?net["']/gu) ?? []).length, 2);
  assert.ok(
    importing.every((name) => !EXEMPT.has(name)),
    "the exempt files are not the ones that parse IPs",
  );
});

test("the import specifiers the scan reads include dynamic, bare and re-export forms", () => {
  const specifiers = specifiersOf(
    stripComments(
      [
        'import a from "node:fs";',
        'import { b } from "child_process";',
        'export { c } from "node:readline";',
        'import "node:os";',
        'const d = await import("node:http");',
        'const e = require("node:vm");',
        '// import f from "node:net";',
        "const note = 1; /* import g from 'node:tls'; */",
      ].join("\n"),
    ),
  );
  assert.deepEqual(specifiers.map(builtinOf), [
    "fs",
    "child_process",
    "readline",
    "os",
    "http",
    "vm",
  ]);
  assert.ok(specifiers.every((s) => FORBIDDEN.has(builtinOf(s))));
});

/* -------------------------------------------------------------------------- */
/* The real closure                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The roots the Worker and the Workspace Durable Object execute. A root that
 * does not exist yet is skipped (the services composition root lands with the
 * Worker package), so the list can name it before it does.
 */
const ROOTS = [
  "cloudflare/worker.ts",
  "cloudflare/workspace.ts",
  "cloudflare/workspace-core.ts",
  "cloudflare/services.ts",
  "cloudflare/mcp/index.ts",
  "cloudflare/jobs/engine.ts",
  "cloudflare/do/migrations/index.ts",
  "web/app.ts",
  "mcp/handler.ts",
  "hosting/factory.ts",
  "hosting/providers/index.ts",
].filter((name) => existsSync(join(SRC, name)));

const BY_PATH = new Map(FILES.map((f) => [f.file, f]));

function closureOf(roots) {
  const seen = new Set();
  const stack = roots.map((name) => join(SRC, name));
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    const entry = BY_PATH.get(file);
    assert.ok(
      entry,
      `an import resolves to a file that does not exist: ${file}`,
    );
    seen.add(file);
    for (const specifier of specifiersOf(entry.code))
      if (isRelative(specifier))
        stack.push(resolve(dirname(file), specifier.replace(/\.js$/u, ".ts")));
  }
  return seen;
}

test("the Worker and Workspace roots exist and their closure is the service layer", () => {
  assert.ok(ROOTS.length >= 8, `roots: ${ROOTS.join(", ")}`);
  const closure = closureOf(ROOTS);
  assert.ok(closure.size > 180, `closure of ${String(closure.size)} files`);
  for (const must of [
    "cloudflare/worker.ts",
    "web/app.ts",
    "mcp/handler.ts",
    "cloudflare/jobs/engine.ts",
    "hosting/factory.ts",
    "config/schema.ts",
    "credentials/neutral.ts",
  ])
    assert.ok(closure.has(join(SRC, must)), `${must} is in the closure`);
});

test("the closure imports only built-ins that work under nodejs_compat, with no exemption", () => {
  const closure = closureOf(ROOTS);
  const offenders = [];
  const seen = new Set();
  for (const file of closure) {
    const { name, code } = BY_PATH.get(file);
    for (const specifier of specifiersOf(code)) {
      const builtin = builtinOf(specifier);
      if (builtin === undefined) continue;
      seen.add(builtin);
      if (FORBIDDEN.has(builtin) || !ALLOWED_IN_CLOSURE.has(builtin))
        offenders.push(`${name} imports ${specifier}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.ok(seen.has("crypto"), "the walk saw a built-in at all");
});

test("the node:sqlite test adapter is outside the Worker closure", () => {
  const closure = closureOf(ROOTS);
  for (const name of EXEMPT.keys())
    assert.ok(
      !closure.has(join(SRC, name)),
      `${name} must not be reachable from the Worker or the Workspace`,
    );
});

test("the closure imports only the allowlisted third-party packages", () => {
  const closure = closureOf(ROOTS);
  const packages = new Set();
  for (const file of closure)
    for (const specifier of specifiersOf(BY_PATH.get(file).code))
      if (!isRelative(specifier) && builtinOf(specifier) === undefined)
        packages.add(specifier);
  // `cloudflare:workers` is the runtime's own module (the Durable Object base
  // class); the other two are the only runtime dependencies.
  assert.deepEqual([...packages].sort(), [
    "@cloudflare/workers-oauth-provider",
    "@starfederation/datastar-sdk/web",
    "cloudflare:workers",
  ]);
});
