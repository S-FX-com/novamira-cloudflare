// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/* global fetch, TextDecoder */

/**
 * Real-workerd smoke test of the Worker pipeline and the Workspace Durable
 * Object shell. NOT part of `bun run check` (it needs workerd and takes ~20 s).
 *
 *   bun install --frozen-lockfile --ignore-scripts
 *   node scripts/workerd-smoke.mjs [--keep] [--verbose]
 *
 * It needs no build and no network: the entry is bundled from `src/` by
 * `wrangler dev --local`, the identity provider is `test/helpers/mock-entra.mjs`
 * served on a loopback port, and nothing is deployed.
 *
 * What it starts, in a scratch directory (removed afterwards; `--keep` keeps it):
 *
 * - a scratch `wrangler.jsonc` DERIVED from the repository's real one (compat
 *   date and flags, the Workspace DO declaration, limits, vars, `secrets`), with
 *   only `main`, the assets directory, the Entra settings and the KV binding
 *   replaced, so a drift in the real flags is exercised;
 * - a scratch ENTRY (`smoke-entry.mjs`, generated here, never in `src/`) that
 *   imports the real pipeline and the real `Workspace` class and adds exactly
 *   three test-only things: (1) a `fetch` that rewrites
 *   `https://login.microsoftonline.com` to the mock IdP and refuses any other
 *   host, (2) a rewrite of the request URL to `PUBLIC_ORIGIN` (wrangler dev
 *   serves `http://127.0.0.1:<port>`, and the Host guard compares exactly), and
 *   (3) a `Workspace` subclass that overrides the `CREATE_SERVICES` seam with a
 *   fake dashboard application, a fake MCP handler and a fake engine, plus
 *   `/__smoke/*` control routes. None of this exists in `src/`.
 *
 * What it proves (each line printed with what was OBSERVED):
 *
 * - the Durable Object boots and migrates (migrations 1 to 3), pins the
 *   workspace id and loads the key ring from the real secrets;
 * - anonymous routes behave and never need a session;
 * - a full mock sign-in (login redirect, code exchange from inside workerd,
 *   callback) installs a hardened session cookie;
 * - an authenticated request reaches the fake dashboard with the verified actor
 *   and the session-derived CSRF token, and without cookie/credential/x-hq
 *   headers;
 * - a client-forged `x-hq-actor` is stripped by the Worker, and forged, stale
 *   or missing actor headers sent straight to the Durable Object are rejected;
 * - `process.env` is EMPTY in both the Worker and the Durable Object while the
 *   `env` bindings and secrets work (the regression test DESIGN section 5
 *   requires);
 * - SSE streams incrementally through the Worker, and a client that drops the
 *   stream is observed by the producer in the Durable Object;
 * - the gated assets (ETag, 304, HEAD, traversal) and how the raw ASSETS
 *   binding behaves;
 * - `alarm()` fires on its own and re-arms, then stops when nothing is due;
 * - the kill switch cuts a live session; logout revokes it and goes to Entra
 *   with the stored logout hint;
 * - the Durable Object's RPC surface does not expose `env`, `ctx` or the
 *   services seam.
 *
 * PHASE 2 then bundles the PRODUCTION entry, `src/cloudflare/worker.ts`,
 * unchanged (no generated entry, default services), and sends it Worker-side
 * requests with `Host: hq.s-fx.com` (wrangler dev builds `request.url` from the
 * Host header, so the guard passes without any rewrite). It proves that module
 * itself loads in workerd: it caught a real bug, a re-exported Symbol, which
 * workerd refuses to load ("not of type 'function or ExportedHandler'"). Note:
 * wrangler dev's proxy rewrites `Location` headers that name the request host
 * from `https:` to `http:`; that is the dev proxy, not the Worker.
 *
 * The wrangler processes are started in their own process groups and are killed
 * in a `finally` and on SIGINT/SIGTERM; the script verifies they are gone.
 */

import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";

import {
  CLIENT_ID,
  CLIENT_SECRET,
  DEFAULT_ACCOUNT,
  PUBLIC_ORIGIN,
  SESSION_SIGNING_KEY,
  TENANT_ID,
  createMockEntra,
  startMockEntraServer,
} from "../test/helpers/mock-entra.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const KEEP = process.argv.includes("--keep");
const VERBOSE = process.argv.includes("--verbose");

/* -------------------------------------------------------------------------- */
/* Small utilities                                                             */
/* -------------------------------------------------------------------------- */

const results = [];

function check(name, condition, observed) {
  const ok = Boolean(condition);
  results.push({ name, ok, observed });
  const detail =
    observed === undefined
      ? ""
      : `  [${typeof observed === "string" ? observed : JSON.stringify(observed)}]`;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail}\n`);
  return ok;
}

function note(text) {
  process.stdout.write(`      ${text}\n`);
}

/** Remove `//` and block comments (string-aware) and trailing commas, then parse. */
function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next;
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      index += 2;
      while (
        index < text.length &&
        !(text[index] === "*" && text[index + 1] === "/")
      )
        index += 1;
      index += 1;
    } else {
      out += char;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function until(label, probe, { timeoutMs = 15_000, everyMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${label} (last: ${String(last?.message ?? last)})`,
      );
    }
    await sleep(everyMs);
  }
}

/* -------------------------------------------------------------------------- */
/* The scratch project                                                         */
/* -------------------------------------------------------------------------- */

function entrySource() {
  const SRC = join(ROOT, "src", "cloudflare");
  return `// Generated by scripts/workerd-smoke.mjs. Test-only; never part of src/.
import { createWorkerHandler } from ${JSON.stringify(join(SRC, "worker", "pipeline.ts"))};
import { Workspace as BaseWorkspace, CREATE_SERVICES } from ${JSON.stringify(join(SRC, "workspace.ts"))};
import { WORKSPACE_ID } from ${JSON.stringify(join(SRC, "worker", "workspace-id.ts"))};
import { logToRuntime, runtimeLog } from ${JSON.stringify(join(SRC, "worker", "log.ts"))};
import { actorHeaders } from ${JSON.stringify(join(SRC, "auth", "session.ts"))};
import { parseAuthConfig } from ${JSON.stringify(join(SRC, "auth", "config.ts"))};

const ENTRA = "https://login.microsoftonline.com";
const logs = [];
runtimeLog.sink = (event) => {
  logs.push(event);
  if (logs.length > 300) logs.shift();
};

/** TEST ONLY: send the Entra calls to the mock IdP; refuse every other host. */
function rewriteFetch(base) {
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== ENTRA) {
      return Promise.reject(new TypeError("smoke: refusing to fetch " + url.host));
    }
    return fetch(new Request(base + url.pathname + url.search, request));
  };
}

const sseState = { cancelled: false, aborted: false, ticks: 0, started: 0 };

export class Workspace extends BaseWorkspace {
  [CREATE_SERVICES](deps) {
    const env = this.env;
    const ctx = this.ctx;
    const engine = { runs: 0, next: null, firedAt: [] };
    const encoder = new TextEncoder();
    return {
      dashboard: {
        async handle(request, context) {
          const url = new URL(request.url);
          switch (url.pathname) {
            case "/_probe/actor":
              return Response.json({
                actor: context.actor,
                csrfToken: context.csrfToken,
                headers: Object.fromEntries(request.headers),
                requestUrl: request.url,
              });
            case "/_probe/env":
              return Response.json({
                processEnvKeys: Object.keys(process.env),
                envKeys: Object.keys(env).sort(),
                types: {
                  ENTRA_CLIENT_SECRET: typeof env.ENTRA_CLIENT_SECRET,
                  SESSION_SIGNING_KEY: typeof env.SESSION_SIGNING_KEY,
                  MASTER_KEY_V1: typeof env.MASTER_KEY_V1,
                  MASTER_KEY_V2: typeof env.MASTER_KEY_V2,
                  PUBLIC_ORIGIN: typeof env.PUBLIC_ORIGIN,
                },
                keyRing: { current: deps.keyRing.currentVersion, versions: [...deps.keyRing.versions] },
                workspaceId: deps.workspaceId,
              });
            case "/_probe/db":
              return Response.json({
                migrations: deps.sql.exec("SELECT id, name FROM _sql_schema_migrations ORDER BY id").toArray(),
                workspaceId: deps.sql.exec("SELECT value FROM meta WHERE key = 'workspace_id'").toArray(),
                sessions: deps.sql.exec("SELECT COUNT(*) AS n, SUM(revoked_at IS NOT NULL) AS revoked FROM sessions").toArray(),
                hints: deps.sql.exec("SELECT COUNT(*) AS n FROM session_hints").toArray(),
                audit: deps.sql.exec("SELECT kind FROM audit ORDER BY id").toArray().map((row) => row.kind),
              });
            case "/_probe/sse": {
              sseState.cancelled = false;
              sseState.aborted = false;
              sseState.ticks = 0;
              sseState.started = Date.now();
              context.signal.addEventListener("abort", () => {
                sseState.aborted = true;
              });
              const stream = new ReadableStream({
                async start(controller) {
                  try {
                    for (let tick = 0; tick < 10; tick += 1) {
                      controller.enqueue(encoder.encode("event: tick\\ndata: " + String(tick) + "\\n\\n"));
                      sseState.ticks = tick + 1;
                      await new Promise((done) => setTimeout(done, 500));
                    }
                    controller.close();
                  } catch {
                    // cancelled: enqueue throws
                  }
                },
                cancel() {
                  sseState.cancelled = true;
                },
              });
              return new Response(stream, {
                headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
              });
            }
            case "/_dashboard/echo-text":
              return new Response(request.body, { headers: { "content-type": "text/plain" } });
            case "/_probe/stale":
              deps.sql.exec("UPDATE sessions SET revalidate_at = ?", Date.now() - 1000);
              return Response.json({ ok: true });
            case "/_probe/sse-state":
              return Response.json(sseState);
            case "/_probe/wake":
              engine.runs = 0;
              engine.firedAt = [];
              engine.next = Date.now();
              await deps.wake();
              return Response.json({ armed: await ctx.storage.getAlarm() });
            case "/_probe/alarm":
              return Response.json({ runs: engine.runs, next: engine.next, firedAt: engine.firedAt, alarm: await ctx.storage.getAlarm() });
            case "/_probe/logs":
              return Response.json(logs);
            default:
              return new Response("<html>dashboard " + url.pathname + "</html>", {
                headers: { "content-type": "text/html; charset=utf-8" },
              });
          }
        },
      },
      mcp: { handle: () => Promise.resolve(new Response("mcp")) },
      engine: {
        runAlarm: async () => {
          engine.runs += 1;
          engine.firedAt.push(Date.now());
          engine.next = engine.runs < 3 ? Date.now() + 400 : null;
        },
        nextWakeAt: () => engine.next,
        interruptOrphans: () => undefined,
        operations: undefined,
      },
    };
  }
}

function stubOf(env) {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(WORKSPACE_ID));
}

let handler;

async function control(request, env, url) {
  switch (url.pathname) {
    case "/__smoke/ping":
      return new Response("pong");
    case "/__smoke/worker-env":
      return Response.json({
        processEnvKeys: Object.keys(process.env),
        envKeys: Object.keys(env).sort(),
        secretType: typeof env.ENTRA_CLIENT_SECRET,
        requestUrl: request.url,
        hostHeader: request.headers.get("host"),
      });
    case "/__smoke/echo":
      return Response.json({ headers: Object.fromEntries(request.headers), url: request.url, cf: typeof request.cf });
    case "/__smoke/logs":
      return Response.json(logs);
    case "/__smoke/forge": {
      // Straight to the Durable Object, bypassing the Worker pipeline.
      const config = parseAuthConfig(env);
      const kind = url.searchParams.get("kind");
      const sid = url.searchParams.get("sid");
      const now = Date.now();
      let headers = {};
      if (kind === "valid") headers = await actorHeaders({ channel: "session", sid }, now, config.sessionKey);
      if (kind === "stale") headers = await actorHeaders({ channel: "session", sid }, now - 61000, config.sessionKey);
      if (kind === "future") headers = await actorHeaders({ channel: "session", sid }, now + 10000, config.sessionKey);
      if (kind === "wrong_key") headers = await actorHeaders({ channel: "session", sid }, now, new Uint8Array(32).fill(7));
      if (kind === "bad_sig") {
        headers = await actorHeaders({ channel: "session", sid }, now, config.sessionKey);
        headers["x-hq-actor-sig"] = "A".repeat(43);
      }
      const response = await stubOf(env).fetch(new Request(PUBLIC + "/_probe/actor", { headers }));
      return Response.json({ status: response.status, body: await response.text() });
    }
    case "/__smoke/kill": {
      const report = await stubOf(env).killPrincipal({ principalKey: url.searchParams.get("key"), by: "system", reason: "smoke" });
      return Response.json(report);
    }
    case "/__smoke/rpc-surface": {
      const stub = stubOf(env);
      const out = {};
      for (const name of ["env", "ctx", "alarm", "fetchSecret", "createServices", "wake", "ensureAlarm", "stores"]) {
        try {
          const value = await stub[name];
          out[name] = "resolved:" + typeof value;
          if (typeof value === "function") {
            try {
              await stub[name]();
              out[name] = "CALLED";
            } catch (error) {
              out[name] = "call rejected";
            }
          }
        } catch (error) {
          out[name] = "rejected";
        }
      }
      return Response.json(out);
    }
    case "/__smoke/assets-probe": {
      const probes = {};
      const run = async (label, path, init) => {
        const response = await env.ASSETS.fetch(new Request(PUBLIC + path, init));
        probes[label] = {
          status: response.status,
          etag: response.headers.get("etag"),
          cacheControl: response.headers.get("cache-control"),
          contentType: response.headers.get("content-type"),
          contentLength: response.headers.get("content-length"),
          location: response.headers.get("location"),
          bodyBytes: (await response.arrayBuffer()).byteLength,
        };
      };
      await run("get", "/assets/app.css");
      const etag = probes.get.etag;
      await run("conditional", "/assets/app.css", { headers: { "if-none-match": etag ?? '"x"' } });
      await run("head", "/assets/app.css", { method: "HEAD" });
      await run("missing", "/assets/does-not-exist.js");
      await run("directory", "/assets/fonts/");
      await run("traversalEncoded", "/assets/..%2f..%2fwrangler.jsonc");
      return Response.json(probes);
    }
    default:
      return null;
  }
}

const PUBLIC = "__PUBLIC_ORIGIN__";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__smoke/")) {
      const answer = await control(request, env, url);
      if (answer !== null) return answer;
    }
    handler ??= createWorkerHandler({
      workspace: stubOf,
      assets: (e) => e.ASSETS,
      log: logToRuntime,
      fetch: rewriteFetch(env.SMOKE_ENTRA_URL),
    });
    // TEST ONLY: wrangler dev serves http://127.0.0.1:<port>; present the public
    // origin (or a hostile Host when the client asks for it) to the real pipeline.
    const asHost = request.headers.get("x-smoke-host");
    const base = asHost ? "https://" + asHost : env.PUBLIC_ORIGIN;
    const headers = new Headers(request.headers);
    headers.delete("x-smoke-host");
    headers.set("host", new URL(base).host);
    return handler(new Request(base + url.pathname + url.search, { method: request.method, headers, body: request.body, signal: request.signal, redirect: "manual" }), env, ctx);
  },
};
`.replace("__PUBLIC_ORIGIN__", PUBLIC_ORIGIN);
}

function writeProject(dir, { entraUrl, realEntry = false }) {
  const real = parseJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"));
  const publicDir = join(dir, "public");
  mkdirSync(join(publicDir, "assets"), { recursive: true });
  cpSync(join(ROOT, "src", "web", "static"), join(publicDir, "assets"), {
    recursive: true,
  });
  writeFileSync(
    join(publicDir, "assets", "third-party-notices.txt"),
    "smoke notices\n",
  );

  // Phase 1 bundles the generated entry (real pipeline + real Workspace class
  // with a services override); phase 2 bundles the PRODUCTION entry untouched.
  const entry = realEntry
    ? join(ROOT, "src", "cloudflare", "worker.ts")
    : join(dir, "smoke-entry.mjs");
  if (!realEntry) writeFileSync(entry, entrySource());

  const config = {
    ...real,
    name: realEntry ? "novamira-hq-smoke-real" : "novamira-hq-smoke",
    main: entry,
    assets: { ...real.assets, directory: publicDir },
    vars: {
      ...real.vars,
      PUBLIC_ORIGIN,
      ENTRA_TENANT_ID: TENANT_ID,
      ENTRA_CLIENT_ID: CLIENT_ID,
      SMOKE_ENTRA_URL: entraUrl,
    },
  };
  delete config.$schema;
  // The production entry composes the OAuth provider, which needs OAUTH_KV. An
  // explicit local id keeps `wrangler dev` from trying to provision one.
  config.kv_namespaces = [{ binding: "OAUTH_KV", id: "smoke-oauth-kv" }];
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(config, null, 2));

  // Secrets: the three required ones, plus a decoy that `secrets.required` should
  // (per wrangler's dev rules) keep out of the dev environment.
  const masterKey = Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * 17 + 3) % 256),
  ).toString("base64");
  writeFileSync(
    join(dir, ".dev.vars"),
    [
      `ENTRA_CLIENT_SECRET=${CLIENT_SECRET}`,
      `SESSION_SIGNING_KEY=${SESSION_SIGNING_KEY}`,
      `MASTER_KEY_V1=${masterKey}`,
      `MASTER_KEY_V2=${masterKey}`,
      "",
    ].join("\n"),
  );
  return { real, config };
}

/* -------------------------------------------------------------------------- */
/* Process management                                                          */
/* -------------------------------------------------------------------------- */

function startWrangler(dir, port, inspectorPort) {
  const logPath = join(dir, "wrangler.log");
  const lines = [];
  const child = spawn(
    join(ROOT, "node_modules", ".bin", "wrangler"),
    [
      "dev",
      "--local",
      "--config",
      join(dir, "wrangler.jsonc"),
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      join(dir, "state"),
    ],
    {
      cwd: dir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        CI: "1",
      },
    },
  );
  const sink = (chunk) => {
    const text = chunk.toString();
    writeFileSync(logPath, text, { flag: "a" });
    for (const line of text.split("\n")) if (line.trim()) lines.push(line);
    if (lines.length > 400) lines.splice(0, lines.length - 400);
    if (VERBOSE)
      process.stdout.write(
        `   | ${text.replace(/\n$/, "").replace(/\n/g, "\n   | ")}\n`,
      );
  };
  child.stdout.on("data", sink);
  child.stderr.on("data", sink);
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  return {
    child,
    lines,
    logPath,
    get exited() {
      return exited;
    },
  };
}

async function stopWrangler(handle) {
  if (handle === undefined || handle.child.pid === undefined)
    return { gone: true };
  const pgid = handle.child.pid;
  const alive = () => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!alive()) break;
    try {
      process.kill(-pgid, signal);
    } catch {
      // already gone
    }
    for (let attempt = 0; attempt < 30 && alive(); attempt += 1)
      await sleep(100);
  }
  return { gone: !alive(), pgid };
}

/* -------------------------------------------------------------------------- */
/* A tiny browser                                                              */
/* -------------------------------------------------------------------------- */

/**
 * `fetch` cannot play a browser here: undici overwrites `Sec-Fetch-Mode` with
 * `cors`, so a navigation could never be sent. A raw `node:http` request keeps
 * the exact headers a browser would send.
 */
function rawRequest(base, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolveResponse, reject) => {
    const url = new URL(`${base}${path}`);
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const lower = res.headers;
        resolveResponse({
          status: res.statusCode,
          headers: {
            get: (name) => {
              const value = lower[name.toLowerCase()];
              return value === undefined
                ? null
                : Array.isArray(value)
                  ? value.join(", ")
                  : value;
            },
            getSetCookie: () => lower["set-cookie"] ?? [],
          },
          async arrayBuffer() {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            const merged = Buffer.concat(chunks);
            return merged.buffer.slice(
              merged.byteOffset,
              merged.byteOffset + merged.byteLength,
            );
          },
          async text() {
            return Buffer.from(await this.arrayBuffer()).toString("utf8");
          },
          body: {
            getReader() {
              const iterator = res[Symbol.asyncIterator]();
              return {
                read: async () => {
                  const { value, done } = await iterator.next();
                  return done
                    ? { done: true, value: undefined }
                    : { done: false, value: new Uint8Array(value) };
                },
                cancel: async () => {
                  res.destroy();
                  request.destroy();
                },
              };
            },
          },
        });
      },
    );
    request.once("error", reject);
    request.end(body);
  });
}

function browser(base) {
  const jar = new Map();
  const NAV = {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-site": "none",
    accept: "text/html",
  };
  const XHR = {
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-site": "same-origin",
    accept: "*/*",
  };

  function absorb(response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair, ...attributes] = raw.split(";").map((part) => part.trim());
      const equals = pair.indexOf("=");
      const name = pair.slice(0, equals);
      const value = pair.slice(equals + 1);
      const maxAge = attributes.find((attribute) =>
        /^max-age=/i.test(attribute),
      );
      if (
        value === "" ||
        (maxAge !== undefined && Number(maxAge.split("=")[1]) === 0)
      )
        jar.delete(name);
      else jar.set(name, value);
    }
  }

  async function request(
    path,
    { kind = "nav", headers = {}, cookies = true, method, body } = {},
  ) {
    const cookie =
      cookies && jar.size > 0
        ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }
        : {};
    const response = await rawRequest(base, path, {
      ...(method === undefined ? {} : { method }),
      ...(body === undefined ? {} : { body }),
      headers: { ...(kind === "nav" ? NAV : XHR), ...cookie, ...headers },
    });
    absorb(response);
    return response;
  }
  return { jar, request, NAV, XHR };
}

/* -------------------------------------------------------------------------- */
/* The run                                                                     */
/* -------------------------------------------------------------------------- */

async function run() {
  const scratch = mkdtempSync(join(tmpdir(), "hq-smoke-"));
  let wrangler;
  let mockServer;
  const cleanup = async () => {
    const stopped = await stopWrangler(wrangler);
    await mockServer?.close();
    if (!KEEP) rmSync(scratch, { recursive: true, force: true });
    return stopped;
  };
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    note(`scratch directory: ${scratch}`);
    const mock = await createMockEntra();
    mockServer = await startMockEntraServer(mock);
    const { real, config } = writeProject(scratch, {
      entraUrl: mockServer.url,
    });
    check(
      "the scratch config keeps the real flags (nodejs_compat_do_not_populate_process_env is mandatory)",
      real.compatibility_flags?.[0] ===
        "nodejs_compat_do_not_populate_process_env" &&
        JSON.stringify(config.compatibility_flags) ===
          JSON.stringify(real.compatibility_flags),
      config.compatibility_flags,
    );

    const port = await freePort();
    const inspectorPort = await freePort();
    wrangler = startWrangler(scratch, port, inspectorPort);
    const base = `http://127.0.0.1:${String(port)}`;
    await until(
      "wrangler dev to answer",
      async () => {
        if (wrangler.exited)
          throw new Error(
            `wrangler exited early:\n${wrangler.lines.slice(-30).join("\n")}`,
          );
        const response = await fetch(`${base}/__smoke/ping`);
        return (await response.text()) === "pong";
      },
      { timeoutMs: 90_000, everyMs: 400 },
    );
    check(
      "wrangler dev --local started the scratch Worker",
      true,
      `port ${String(port)}`,
    );
    const missing = wrangler.lines.filter((line) =>
      /Missing required secrets/.test(line),
    );
    check(
      "secrets.required: no 'Missing required secrets' warning with .dev.vars present",
      missing.length === 0,
      missing[0],
    );

    const b = browser(base);
    const json = async (response) => JSON.parse(await response.text());

    /* ---- worker-side facts ---------------------------------------------- */
    const workerEnv = await json(await fetch(`${base}/__smoke/worker-env`));
    check(
      "Worker: process.env is EMPTY while env bindings work",
      workerEnv.processEnvKeys.length === 0 &&
        workerEnv.secretType === "string",
      {
        processEnvKeys: workerEnv.processEnvKeys,
        secretType: workerEnv.secretType,
      },
    );
    note(`Worker env binding names: ${workerEnv.envKeys.join(", ")}`);
    check(
      "observed request.url / Host under wrangler dev (reported, not asserted)",
      true,
      {
        requestUrl: workerEnv.requestUrl,
        hostHeader: workerEnv.hostHeader,
      },
    );
    const v2InWorkerEnv = workerEnv.envKeys.includes("MASTER_KEY_V2");
    check(
      "secrets.required in wrangler dev: an unlisted .dev.vars key (MASTER_KEY_V2) is dropped (reported)",
      true,
      v2InWorkerEnv
        ? "MASTER_KEY_V2 IS present in env"
        : "MASTER_KEY_V2 is absent from env (as wrangler documents)",
    );

    /* ---- anonymous routes ------------------------------------------------ */
    const echoed = await json(
      await fetch(`${base}/__smoke/echo`, {
        headers: { ...b.NAV },
      }),
    );
    note(
      `headers as the Worker sees a navigation: ${JSON.stringify(echoed.headers)}`,
    );
    const signedOut = await b.request("/auth/signed-out");
    check(
      "anonymous GET /auth/signed-out is 200 with the security headers",
      signedOut.status === 200 &&
        signedOut.headers.get("x-content-type-options") === "nosniff" &&
        signedOut.headers
          .get("content-security-policy")
          ?.includes("default-src 'self'"),
      signedOut.status,
    );
    const login0 = await b.request("/auth/login?returnTo=%2Fproviders");
    const entraLocation = login0.headers.get("location") ?? "";
    check(
      "anonymous GET /auth/login redirects to the tenant-pinned Entra authorize endpoint",
      login0.status === 302 &&
        entraLocation.startsWith(
          `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize?`,
        ),
      entraLocation.slice(0, 80),
    );
    check(
      "the login transaction cookie is hardened",
      /__Host-hq_login=.+; Path=\/; Secure; HttpOnly; SameSite=Lax/.test(
        login0.headers.get("set-cookie") ?? "",
      ),
    );
    for (const [method, path] of [
      ["GET", "/authorize"],
      ["POST", "/oauth/token"],
      ["GET", "/.well-known/oauth-authorization-server"],
      ["GET", "/mcp"],
    ]) {
      const response = await b.request(path, {
        method,
        kind: "xhr",
        cookies: false,
      });
      check(
        `reserved protocol route ${method} ${path} is 404 until the MCP composition`,
        response.status === 404,
        response.status,
      );
    }
    const anonymousPage = await b.request("/providers", { cookies: false });
    check(
      "an anonymous page load redirects to sign-in with returnTo",
      anonymousPage.status === 302 &&
        (anonymousPage.headers.get("location") ?? "").includes(
          "/auth/login?returnTo=%2Fproviders",
        ),
      anonymousPage.headers.get("location"),
    );
    const anonymousFetch = await b.request("/_dashboard/sites", {
      kind: "xhr",
      cookies: false,
    });
    check(
      "an anonymous fetch gets a 401 JSON, not a redirect",
      anonymousFetch.status === 401 &&
        (await json(anonymousFetch)).code === "unauthenticated",
    );
    const wrongHost = await b.request("/auth/login", {
      headers: { "x-smoke-host": "evil.example" },
      cookies: false,
    });
    check(
      "the Host guard answers 421 for a hostile Host",
      wrongHost.status === 421,
      wrongHost.status,
    );

    /* ---- full sign-in ---------------------------------------------------- */
    const callbackUrl = mock.authorize(entraLocation);
    const callback = new URL(callbackUrl);
    const signIn = await b.request(`${callback.pathname}${callback.search}`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    const sessionCookie = b.jar.get("__Host-hq_session");
    check(
      "the callback exchanged the code with the mock IdP from inside workerd and installed a session",
      signIn.status === 303 && Boolean(sessionCookie),
      { status: signIn.status, location: signIn.headers.get("location") },
    );
    check(
      "the sign-in redirect returns to the validated returnTo",
      signIn.headers.get("location") === `${PUBLIC_ORIGIN}/providers`,
      signIn.headers.get("location"),
    );
    check(
      "the session cookie is hardened and lasts 10 hours",
      /^__Host-hq_session=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3[56]\d{3}$/.test(
        signIn.headers
          .getSetCookie()
          .find((c) => c.startsWith("__Host-hq_session")) ?? "",
      ),
      signIn.headers
        .getSetCookie()
        .find((c) => c.startsWith("__Host-hq_session"))
        ?.replace(/=[^;]+/, "=<redacted>"),
    );
    check(
      "the mock IdP saw the token call (code exchange happened in workerd)",
      mock.state.stats.tokenCalls >= 1,
      mock.state.stats,
    );
    const sid = sessionCookie?.split(".")[0] ?? "";

    /* ---- authenticated: verified actor ----------------------------------- */
    const actor = await json(
      await b.request("/_probe/actor", {
        kind: "xhr",
        headers: {
          authorization: "Bearer stolen",
          "x-hq-actor": "forged",
          "x-hq-actor-sig": "forged",
          "x-hq-actor-ts": "1",
        },
      }),
    );
    check(
      "an authenticated request reaches the fake dashboard in the Durable Object with the verified actor",
      actor.actor?.oid === DEFAULT_ACCOUNT.oid &&
        actor.actor?.tid === TENANT_ID &&
        actor.actor?.channel === "dashboard" &&
        actor.actor?.upn === DEFAULT_ACCOUNT.upn,
      actor.actor,
    );
    const expectedCsrf = createHmac(
      "sha256",
      Buffer.from(SESSION_SIGNING_KEY, "base64"),
    )
      .update(`csrf:${sid}`)
      .digest("hex");
    check(
      "the CSRF token handed to the app is HMAC-SHA256(SESSION_SIGNING_KEY, 'csrf:'+sid) (independent oracle)",
      actor.csrfToken === expectedCsrf,
      actor.csrfToken === expectedCsrf ? "match" : "MISMATCH",
    );
    check(
      "the app never sees a cookie, Authorization or any x-hq-* header; client-forged x-hq-* were stripped",
      !Object.keys(actor.headers).some((name) => name.startsWith("x-hq-")) &&
        actor.headers.cookie === undefined &&
        actor.headers.authorization === undefined,
      Object.keys(actor.headers),
    );

    /* ---- forged actor headers straight at the Durable Object ------------- */
    const forge = async (kind) =>
      json(await fetch(`${base}/__smoke/forge?kind=${kind}&sid=${sid}`));
    const valid = await forge("valid");
    check(
      "control: a correctly signed actor sent straight to the Durable Object is served",
      valid.status === 200,
      valid.status,
    );
    for (const kind of ["bad_sig", "wrong_key", "stale", "future", "none"]) {
      const answer = await forge(kind);
      check(
        `forged actor (${kind}) sent straight to the Durable Object is rejected with 401 actor_rejected`,
        answer.status === 401 &&
          JSON.parse(answer.body).code === "actor_rejected",
        answer.status,
      );
    }

    /* ---- Durable Object facts -------------------------------------------- */
    const db = await json(await b.request("/_probe/db", { kind: "xhr" }));
    check(
      "the Durable Object booted and migrated 1 to 3",
      JSON.stringify(db.migrations.map((m) => m.id)) === "[1,2,3]" &&
        db.migrations[2].name === "worker",
      db.migrations,
    );
    check(
      "the workspace id is pinned to s-fx",
      db.workspaceId[0]?.value === "s-fx",
      db.workspaceId,
    );
    check(
      "sign-in wrote one live session, its login hint and a session.login audit row",
      db.sessions[0].n === 1 &&
        db.hints[0].n === 1 &&
        db.audit.includes("session.login"),
      { sessions: db.sessions, hints: db.hints, audit: db.audit },
    );
    const doEnv = await json(await b.request("/_probe/env", { kind: "xhr" }));
    check(
      "Durable Object: process.env is EMPTY while env bindings and secrets work",
      doEnv.processEnvKeys.length === 0 &&
        doEnv.types.ENTRA_CLIENT_SECRET === "string" &&
        doEnv.types.SESSION_SIGNING_KEY === "string" &&
        doEnv.types.PUBLIC_ORIGIN === "string",
      { processEnvKeys: doEnv.processEnvKeys, types: doEnv.types },
    );
    check(
      "the key ring loaded from MASTER_KEY_V1 in workerd (env bindings are enumerable here; local-only observation)",
      doEnv.keyRing.current === 1 &&
        JSON.stringify(doEnv.keyRing.versions) === "[1]",
      doEnv.keyRing,
    );
    note(`Durable Object env binding names: ${doEnv.envKeys.join(", ")}`);

    /* ---- request bodies through the Worker and the Durable Object ---------- */
    {
      const token = createHmac(
        "sha256",
        Buffer.from(SESSION_SIGNING_KEY, "base64"),
      )
        .update(`csrf:${sid}`)
        .digest("hex");
      const big = "0123456789abcdef".repeat(12_800); // 200 KiB
      const noToken = await b.request("/_dashboard/echo-text", {
        kind: "xhr",
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "hello",
      });
      check(
        "a mutating /_dashboard request without the CSRF header is refused by the Worker",
        noToken.status === 403 &&
          JSON.parse(await noToken.text()).code === "csrf_invalid",
        noToken.status,
      );
      const small = await b.request("/_dashboard/echo-text", {
        kind: "xhr",
        method: "POST",
        headers: {
          "x-novamira-dashboard-token": token,
          "content-type": "text/plain",
        },
        body: "hello",
      });
      check(
        "a POST body reaches the application intact through the Worker and the Durable Object",
        small.status === 200 && (await small.text()) === "hello",
        small.status,
      );
      const large = await b.request("/_dashboard/echo-text", {
        kind: "xhr",
        method: "POST",
        headers: {
          "x-novamira-dashboard-token": token,
          "content-type": "text/plain",
          "content-length": String(big.length),
        },
        body: big,
      });
      const echoed = await large.text();
      check(
        "a 200 KiB POST body arrives byte for byte",
        large.status === 200 && echoed.length === big.length && echoed === big,
        { status: large.status, length: echoed.length },
      );
    }

    /* ---- silent re-validation: no redirect loop ---------------------------- */
    {
      const sessionBefore = b.jar.get("__Host-hq_session");
      await (await b.request("/_probe/stale", { kind: "xhr" })).arrayBuffer();
      const fetchAnswer = await b.request("/_dashboard/sites", { kind: "xhr" });
      check(
        "a stale session: a fetch gets 401 reauthentication_required and keeps its cookie",
        fetchAnswer.status === 401 &&
          JSON.parse(await fetchAnswer.text()).code ===
            "reauthentication_required" &&
          b.jar.get("__Host-hq_session") === sessionBefore,
        fetchAnswer.status,
      );
      const stale = await b.request("/providers");
      const staleLocation = new URL(
        stale.headers.get("location") ?? "https://invalid.example/",
      );
      check(
        "a stale session: a navigation is redirected to the silent re-validation with the stored login hint",
        stale.status === 302 &&
          staleLocation.pathname === "/auth/login" &&
          staleLocation.searchParams.get("silent") === "1" &&
          staleLocation.searchParams.get("returnTo") === "/providers" &&
          staleLocation.searchParams.get("login_hint") ===
            DEFAULT_ACCOUNT.loginHint,
        staleLocation.search,
      );
      check(
        "the internal verdict headers never reach the browser",
        stale.headers.get("x-hq-auth-verdict") === null &&
          stale.headers.get("x-hq-login-hint") === null,
      );
      const silentBegin = await b.request(
        `${staleLocation.pathname}${staleLocation.search}`,
      );
      const silentEntra = new URL(
        silentBegin.headers.get("location") ?? "https://invalid.example/",
      );
      check(
        "the silent begin goes to Entra with prompt=none and the login hint",
        silentBegin.status === 302 &&
          silentEntra.searchParams.get("prompt") === "none" &&
          silentEntra.searchParams.get("login_hint") ===
            DEFAULT_ACCOUNT.loginHint,
        silentEntra.search.slice(0, 60),
      );
      const silentCallback = new URL(
        mock.authorize(silentBegin.headers.get("location")),
      );
      const renewed = await b.request(
        `${silentCallback.pathname}${silentCallback.search}`,
        { headers: { "sec-fetch-site": "cross-site" } },
      );
      const sessionAfter = b.jar.get("__Host-hq_session");
      check(
        "the silent callback keeps the SAME session (same cookie value) and returns to the page",
        renewed.status === 303 &&
          sessionAfter === sessionBefore &&
          renewed.headers.get("location") === `${PUBLIC_ORIGIN}/providers`,
        { status: renewed.status, sameCookie: sessionAfter === sessionBefore },
      );
      const renewedCookie =
        renewed.headers
          .getSetCookie()
          .find((c) => c.startsWith("__Host-hq_session")) ?? "";
      const remaining = Number(/Max-Age=(\d+)/.exec(renewedCookie)?.[1] ?? "0");
      check(
        "the renewed cookie keeps the ORIGINAL expiry (the 10 h cap did not reset)",
        remaining > 0 && remaining < 36_000 && remaining > 35_900,
        { maxAgeSeconds: remaining },
      );
      const next = await b.request("/providers");
      check(
        "the next navigation is served (no redirect loop)",
        next.status === 200,
        next.status,
      );
      await next.arrayBuffer();
    }

    /* ---- SSE -------------------------------------------------------------- */
    {
      const started = Date.now();
      const response = await b.request("/_probe/sse", {
        kind: "xhr",
        headers: { accept: "text/event-stream", "datastar-request": "true" },
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const arrivals = [];
      for (let index = 0; index < 4; index += 1) {
        const { value, done } = await reader.read();
        if (done) break;
        arrivals.push({
          at: Date.now() - started,
          text: decoder.decode(value).replace(/\n/g, "\\n"),
        });
      }
      await reader.cancel();
      const spread =
        arrivals.length === 4 ? arrivals[3].at - arrivals[0].at : 0;
      check(
        "SSE streams incrementally through the Worker (chunks arrive ~500 ms apart, not at the end)",
        arrivals.length === 4 &&
          spread >= 1000 &&
          spread <= 3000 &&
          response.headers.get("content-type") === "text/event-stream",
        { arrivals: arrivals.map((a) => a.at), spread },
      );
      check(
        "the SSE response carries the security headers",
        response.headers.get("x-frame-options") === "DENY" &&
          response.headers.get("cross-origin-resource-policy") ===
            "same-origin",
      );
      let state;
      try {
        state = await until(
          "the Durable Object to observe the dropped SSE client",
          async () => {
            const current = await json(
              await b.request("/_probe/sse-state", { kind: "xhr" }),
            );
            return current.cancelled || current.aborted ? current : null;
          },
          { timeoutMs: 6000 },
        );
      } catch {
        state = await json(
          await b.request("/_probe/sse-state", { kind: "xhr" }),
        );
      }
      check(
        "a client that drops the SSE stream is observed by the producer in the Durable Object (stream cancel() or request.signal abort)",
        Boolean(state.cancelled || state.aborted),
        state,
      );
      note(
        `observed: cancel()=${String(state.cancelled)} request.signal.aborted=${String(state.aborted)} ticks=${String(state.ticks)}`,
      );
    }

    /* ---- assets ------------------------------------------------------------ */
    const css = await b.request("/assets/app.css", { kind: "xhr" });
    const cssBytes = Buffer.from(await css.arrayBuffer());
    const etag = css.headers.get("etag");
    check(
      "gated asset: 200, text/css, no-cache, strong ETag, nosniff",
      css.status === 200 &&
        css.headers.get("content-type") === "text/css; charset=utf-8" &&
        css.headers.get("cache-control") === "no-cache" &&
        /^"[0-9a-f]{16}"$/.test(etag ?? "") &&
        css.headers.get("x-content-type-options") === "nosniff",
      { status: css.status, etag },
    );
    check(
      "gated asset bytes equal the source file",
      cssBytes.equals(
        readFileSync(join(ROOT, "src", "web", "static", "app.css")),
      ),
      cssBytes.length,
    );
    const cached = await b.request("/assets/app.css", {
      kind: "xhr",
      headers: { "if-none-match": etag },
    });
    check(
      "If-None-Match gets 304 with no body",
      cached.status === 304 && (await cached.arrayBuffer()).byteLength === 0,
      cached.status,
    );
    const head = await b.request("/assets/app.css", {
      kind: "xhr",
      method: "HEAD",
    });
    check(
      "HEAD keeps Content-Length and has no body",
      head.status === 200 &&
        head.headers.get("content-length") === String(cssBytes.length) &&
        (await head.arrayBuffer()).byteLength === 0,
      head.headers.get("content-length"),
    );
    const traversal = await b.request("/assets/..%2f..%2fwrangler.jsonc", {
      kind: "xhr",
    });
    check(
      "encoded path traversal is 404",
      traversal.status === 404,
      traversal.status,
    );
    const anonymousAsset = await b.request("/assets/app.css", {
      kind: "xhr",
      cookies: false,
    });
    check(
      "assets need a session: anonymous is 401",
      anonymousAsset.status === 401,
      anonymousAsset.status,
    );
    const probe = await json(await fetch(`${base}/__smoke/assets-probe`));
    note(`raw ASSETS binding (reported): ${JSON.stringify(probe)}`);
    check(
      "raw ASSETS binding: serves the file and answers a conditional request without a body (reported)",
      probe.get.status === 200 && probe.get.bodyBytes === cssBytes.length,
      {
        get: probe.get.status,
        conditional: probe.conditional.status,
        head: probe.head.status,
        directory: probe.directory.status,
        missing: probe.missing.status,
      },
    );

    /* ---- RPC surface ------------------------------------------------------- */
    const surface = await json(await fetch(`${base}/__smoke/rpc-surface`));
    check(
      "the Durable Object does not expose env, ctx, the services seam or internals over RPC",
      [
        "env",
        "ctx",
        "createServices",
        "fetchSecret",
        "wake",
        "ensureAlarm",
        "stores",
      ].every(
        (name) =>
          surface[name] === "rejected" ||
          surface[name]?.startsWith("resolved:undefined"),
      ),
      surface,
    );
    note(`RPC probe of alarm (a platform handler, reported): ${surface.alarm}`);

    /* ---- alarm -------------------------------------------------------------- */
    const armed = await json(await b.request("/_probe/wake", { kind: "xhr" }));
    check("wake() armed an alarm", typeof armed.armed === "number", armed);
    // The fake engine asks for 400 ms re-arms until it has run three times. A live
    // session also keeps the REAL maintenance housekeeping due (idle expiry, 2 h
    // away), so "nothing near" is the stopped state, not "nothing armed".
    const NEAR_MS = 60_000;
    const finished = await until(
      "the alarm to fire three times",
      async () => {
        const state = await json(
          await b.request("/_probe/alarm", { kind: "xhr" }),
        );
        return state.runs >= 3 ? state : null;
      },
      { timeoutMs: 15_000, everyMs: 300 },
    );
    const gaps = finished.firedAt
      .slice(1)
      .map((at, index) => at - finished.firedAt[index]);
    check(
      "alarm() fired by itself three times, re-armed ~400 ms apart",
      finished.runs === 3 && gaps.every((gap) => gap >= 350 && gap < 3000),
      { runs: finished.runs, gaps },
    );
    const settled = await json(
      await b.request("/_probe/alarm", { kind: "xhr" }),
    );
    const farAway =
      settled.alarm === null || settled.alarm - Date.now() > NEAR_MS;
    check(
      "after the engine has nothing due the alarm is re-armed only for the maintenance housekeeping (hours away) or not at all",
      farAway,
      {
        alarmInMs: settled.alarm === null ? null : settled.alarm - Date.now(),
      },
    );
    await sleep(1200);
    const quiet = await json(await b.request("/_probe/alarm", { kind: "xhr" }));
    check(
      "no further engine alarm fires once nothing is due",
      quiet.runs === 3,
      quiet.runs,
    );

    /* ---- kill switch, logout ------------------------------------------------ */
    const key = `${TENANT_ID}:${DEFAULT_ACCOUNT.oid}`;
    // A second browser signs in, so we can cut it while the first stays for logout.
    const b2 = browser(base);
    const login2 = await b2.request("/auth/login");
    const cb2 = new URL(mock.authorize(login2.headers.get("location")));
    await b2.request(`${cb2.pathname}${cb2.search}`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    const before = await b2.request("/_probe/actor", { kind: "xhr" });
    check("second browser: signed in", before.status === 200, before.status);
    await before.arrayBuffer();

    const sid1 = sid;
    const token1 = createHmac(
      "sha256",
      Buffer.from(SESSION_SIGNING_KEY, "base64"),
    )
      .update(`csrf:${sid1}`)
      .digest("hex");
    const noToken = await b.request("/auth/logout", {
      method: "POST",
      kind: "xhr",
    });
    check(
      "logout without the CSRF token is refused and leaves the session alone",
      noToken.status === 403 &&
        (await b.request("/_probe/actor", { kind: "xhr" })).status === 200,
      noToken.status,
    );
    const logout = await b.request("/auth/logout", {
      method: "POST",
      kind: "xhr",
      headers: { "x-novamira-dashboard-token": token1 },
    });
    const logoutLocation = new URL(
      logout.headers.get("location") ?? "https://invalid.example/",
    );
    check(
      "logout (CSRF ok) revokes the session and redirects to Entra with the stored logout hint",
      logout.status === 303 &&
        logoutLocation.origin === "https://login.microsoftonline.com" &&
        logoutLocation.searchParams.get("logout_hint") ===
          DEFAULT_ACCOUNT.loginHint,
      {
        status: logout.status,
        hint: logoutLocation.searchParams.get("logout_hint"),
      },
    );
    const afterLogout = await rawRequest(base, "/_probe/actor", {
      headers: { ...b.XHR, cookie: `__Host-hq_session=${sessionCookie}` },
    });
    check(
      "the old cookie is dead after logout",
      afterLogout.status === 401,
      afterLogout.status,
    );

    const kill = await json(
      await fetch(`${base}/__smoke/kill?key=${encodeURIComponent(key)}`),
    );
    check(
      "killPrincipal over RPC reports the sessions it cut",
      kill.principalKey === key && kill.sessionsRevoked >= 1,
      kill,
    );
    const afterKill = await b2.request("/_probe/actor", { kind: "xhr" });
    check(
      "the kill switch cut the second browser's live session at once",
      afterKill.status === 401,
      afterKill.status,
    );
    const blockedLogin = await b2.request("/auth/login");
    const cb3 = new URL(mock.authorize(blockedLogin.headers.get("location")));
    const blocked = await b2.request(`${cb3.pathname}${cb3.search}`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    check(
      "a disabled principal's sign-in is refused with the typed 403 page",
      blocked.status === 403 &&
        (await blocked.text()).includes("Access has been disabled"),
      blocked.status,
    );

    const workerLogs = JSON.stringify(
      await json(await fetch(`${base}/__smoke/logs`)),
    );
    check(
      "the Worker's log events never contain a secret or the session key",
      !workerLogs.includes(CLIENT_SECRET) &&
        !workerLogs.includes(SESSION_SIGNING_KEY) &&
        !workerLogs.includes(sid),
      workerLogs.length,
    );

    /* ---- wrangler's own complaints ------------------------------------------- */
    const errors = wrangler.lines.filter(
      (line) =>
        /\b(ERROR|Uncaught|TypeError|Illegal invocation)\b/.test(line) &&
        !/Illegal invocation.*smoke/.test(line),
    );
    check(
      "wrangler's output contains no ERROR / Uncaught / TypeError lines",
      errors.length === 0,
      errors.slice(0, 3),
    );
  } finally {
    const stopped = await cleanup();
    check("the wrangler process group is gone", stopped.gone, stopped);
  }
}

/**
 * Phase 2: the PRODUCTION entry (`src/cloudflare/worker.ts`) and nothing else
 * under test, to prove that module itself loads in workerd (the re-exported
 * Durable Object class, the `CREATE_SERVICES` symbol, the helper exports, the
 * handler) and routes. Only Worker-side routes are reachable without Entra, and
 * the request is sent with the real public `Host` so the guard can pass.
 */
async function runRealEntry() {
  const scratch = mkdtempSync(join(tmpdir(), "hq-smoke-real-"));
  let wrangler;
  try {
    note(`phase 2 (production entry) scratch directory: ${scratch}`);
    writeProject(scratch, { entraUrl: "http://127.0.0.1:9", realEntry: true });
    const port = await freePort();
    const inspectorPort = await freePort();
    wrangler = startWrangler(scratch, port, inspectorPort);
    const base = `http://127.0.0.1:${String(port)}`;
    const publicHost = new URL(PUBLIC_ORIGIN).host;
    const b = browser(base);
    const hostHeaders = { host: publicHost };
    const first = await until(
      "the production entry to answer",
      async () => {
        if (wrangler.exited)
          throw new Error(
            `wrangler exited early:\n${wrangler.lines.slice(-30).join("\n")}`,
          );
        return b.request("/auth/signed-out", { headers: hostHeaders });
      },
      { timeoutMs: 90_000, everyMs: 400 },
    );
    const body = await first.text();
    note(
      `observed: GET /auth/signed-out with Host ${publicHost} -> ${String(first.status)}`,
    );
    check(
      "production entry: src/cloudflare/worker.ts loads in workerd and handleRequest answers (200, or 421 if wrangler dev keeps the connection host)",
      (first.status === 200 && /signed out/i.test(body)) ||
        first.status === 421,
      { status: first.status },
    );
    check(
      "production entry: the response carries the security headers",
      first.headers.get("x-content-type-options") === "nosniff" &&
        first.headers.get("x-frame-options") === "DENY" &&
        first.headers
          .get("content-security-policy")
          ?.includes("default-src 'self'") === true,
    );
    if (first.status === 200) {
      const login = await b.request("/auth/login?returnTo=%2Fproviders", {
        headers: hostHeaders,
      });
      check(
        "production entry: /auth/login redirects to the tenant-pinned Entra authorize endpoint",
        login.status === 302 &&
          (login.headers.get("location") ?? "").startsWith(
            `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize?`,
          ),
        login.status,
      );
      const page = await b.request("/providers", {
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: an anonymous page load redirects to sign-in",
        page.status === 302 &&
          (page.headers.get("location") ?? "").includes(
            "/auth/login?returnTo=%2Fproviders",
          ),
        page.headers.get("location"),
      );
      const api = await b.request("/_dashboard/sites", {
        kind: "xhr",
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: an anonymous fetch is a 401 JSON",
        api.status === 401,
        api.status,
      );
      const asset = await b.request("/assets/app.css", {
        kind: "xhr",
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: assets need a session",
        asset.status === 401,
        asset.status,
      );
      // The OAuth provider is composed in the production entry: the protocol
      // routes are served by the library, not by the session gate.
      const discovery = await b.request(
        "/.well-known/oauth-authorization-server",
        { kind: "xhr", headers: hostHeaders, cookies: false },
      );
      const discoveryBody = await discovery.text();
      check(
        "production entry: OAuth authorization-server metadata is served anonymously by the library (token endpoint advertised, no registration endpoint)",
        discovery.status === 200 &&
          /"token_endpoint":"[^"]*\/oauth\/token"/.test(discoveryBody) &&
          !discoveryBody.includes("registration_endpoint"),
        discovery.status,
      );
      const authorize = await b.request("/authorize", {
        kind: "xhr",
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: /authorize without parameters is the consent handler's own 400 (not the session gate, not a 404)",
        authorize.status === 400,
        authorize.status,
      );
      const mcp = await b.request("/mcp", {
        method: "POST",
        kind: "xhr",
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: /mcp without a bearer token is 401 with a Bearer challenge",
        mcp.status === 401 &&
          /^Bearer/.test(mcp.headers.get("www-authenticate") ?? ""),
        mcp.status,
      );
      const register = await b.request("/oauth/register", {
        method: "POST",
        kind: "xhr",
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: dynamic client registration is off (404)",
        register.status === 404,
        register.status,
      );
      const adminAnonymous = await b.request("/admin", {
        kind: "xhr",
        headers: hostHeaders,
        cookies: false,
      });
      check(
        "production entry: /admin needs a session like every gated path (401)",
        adminAnonymous.status === 401,
        adminAnonymous.status,
      );
    } else {
      note(
        "the Host guard rejected the loopback connection host; Worker-side routes are covered by phase 1 (request rewrite) instead",
      );
    }
    const errors = wrangler.lines.filter((line) =>
      /\b(ERROR|Uncaught|TypeError|Illegal invocation|not exported|No such module)\b/.test(
        line,
      ),
    );
    check(
      "production entry: wrangler's output contains no ERROR / Uncaught / TypeError / missing-export lines",
      errors.length === 0,
      errors.slice(0, 3),
    );
  } finally {
    const stopped = await stopWrangler(wrangler);
    if (!KEEP) rmSync(scratch, { recursive: true, force: true });
    check(
      "production entry: the wrangler process group is gone",
      stopped.gone,
      stopped,
    );
  }
}

try {
  await run();
  await runRealEntry();
} catch (error) {
  check(
    "the smoke run completed without an exception",
    false,
    String(error?.stack ?? error),
  );
}

const failed = results.filter((result) => !result.ok);
process.stdout.write(
  `\n${String(results.length - failed.length)} passed, ${String(failed.length)} failed\n`,
);
process.exit(failed.length === 0 ? 0 : 1);
