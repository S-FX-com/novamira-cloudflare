// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared fixtures for the Worker pipeline and Workspace tests. Not a test file
 * (`node --test test/*.test.mjs` does not pick it up).
 *
 * `createWorld()` wires the REAL pipeline to the REAL Workspace core (real
 * stores over `node:sqlite`, real migrations 1 to 3, the real key ring) through a
 * fake namespace stub that structured-clones every RPC argument and result like
 * the platform does, with the mock Entra as the identity provider, a manual clock,
 * a recording alarm slot and a recording fake dashboard/MCP application.
 */

import { readFile } from "node:fs/promises";

import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { createJwksCache } from "../dist/cloudflare/auth/jwt.js";
import { parseAuthConfig } from "../dist/cloudflare/auth/config.js";
import { createPipeline } from "../dist/cloudflare/worker/pipeline.js";
import { bootWorkspace } from "../dist/cloudflare/workspace-core.js";
import {
  PUBLIC_ORIGIN,
  authEnv,
  cookieJarAfter,
  cookieString,
  createClock,
  createMockEntra,
  createRandom,
} from "./helpers/mock-entra.mjs";

export { PUBLIC_ORIGIN };

/** 32 distinct bytes, base64: a valid MASTER_KEY_V1. */
export const MASTER_KEY_V1 = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 11 + 5) % 256),
).toString("base64");

export const SESSION_COOKIE = "__Host-hq_session";

export function workspaceEnv(overrides = {}) {
  return authEnv({ MASTER_KEY_V1, ...overrides });
}

/** A storage slot with a recording alarm, over a fresh `node:sqlite` database. */
export function fakeStorage(clock, sql = createNodeSqliteStore()) {
  const slot = { at: null, sets: [], gets: 0, failSet: false, failGet: false };
  return {
    sql,
    slot,
    getAlarm() {
      slot.gets += 1;
      if (slot.failGet) return Promise.reject(new Error("storage read failed"));
      return Promise.resolve(slot.at);
    },
    setAlarm(at) {
      if (slot.failSet)
        return Promise.reject(new Error("storage write failed"));
      slot.sets.push({ at, wallClock: clock.now() });
      slot.at = at;
      return Promise.resolve();
    },
  };
}

/** The recording fake of the dashboard application, the MCP handler and the engine. */
export function fakeApp() {
  const app = {
    dashboardCalls: [],
    mcpCalls: [],
    /** Replace to change what the dashboard answers. */
    dashboard: (_request, _context) =>
      new Response("<html>dashboard</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    mcp: () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }),
    engine: {
      runs: 0,
      orphanCalls: 0,
      next: null,
      runAlarm: () => Promise.resolve(),
      nextWakeAt() {
        return this.next;
      },
      interruptOrphans() {
        this.orphanCalls += 1;
      },
      /** What `cancelJobsFor` saw: the key and whether the principal was already disabled. */
      cancelCalls: [],
      cancelResult: [],
      operations: { fake: true },
    },
    serviceDeps: undefined,
  };
  app.createServices = (deps) => {
    app.serviceDeps = deps;
    return {
      dashboard: {
        async handle(request, context) {
          app.dashboardCalls.push({
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers),
            context,
          });
          return app.dashboard(request, context);
        },
      },
      mcp: {
        async handle(request, context) {
          app.mcpCalls.push({
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers),
            context,
          });
          return app.mcp(request, context);
        },
      },
      engine: {
        runAlarm: async () => {
          app.engine.runs += 1;
          await app.engine.runAlarmImpl?.();
        },
        nextWakeAt: () => {
          if (app.engine.nextWakeThrows) throw new Error("engine failure");
          return app.engine.next;
        },
        interruptOrphans: () => {
          app.engine.orphanCalls += 1;
        },
        cancelJobsFor: (principalKey) => {
          const principal =
            app.serviceDeps?.runtime.principals.get(principalKey);
          app.engine.cancelCalls.push({
            principalKey,
            disabledAlready: principal?.disabledAt != null,
          });
          return [...app.engine.cancelResult];
        },
        operations: app.engine.operations,
      },
    };
  };
  return app;
}

/** A stub that behaves like a Durable Object RPC stub: arguments and results are cloned. */
export function fakeStub(handle, options = {}) {
  const calls = [];
  const rpc =
    (name) =>
    async (...args) => {
      calls.push({ name, args: structuredClone(args) });
      if (options.rpcFailure === name) throw new Error("rpc failed");
      return structuredClone(await handle[name](...structuredClone(args)));
    };
  return {
    calls,
    createSession: rpc("createSession"),
    destroySession: rpc("destroySession"),
    resolveAdminSession: rpc("resolveAdminSession"),
    registerGrant: rpc("registerGrant"),
    removeGrant: rpc("removeGrant"),
    isGrantActive: rpc("isGrantActive"),
    killPrincipal: rpc("killPrincipal"),
    enablePrincipal: rpc("enablePrincipal"),
    fetch: (request) => {
      calls.push({ name: "fetch", url: request.url });
      if (options.fetchFailure) return Promise.reject(options.fetchFailure);
      return handle.fetch(request);
    },
  };
}

const STATIC_DIR = new URL("../src/web/static/", import.meta.url);

/** A fake `ASSETS` binding serving `src/web/static/**` (and a stand-in notices file). */
export function fakeAssets() {
  const state = { calls: [], missing: new Set(), status: new Map() };
  return {
    state,
    async fetch(request) {
      const url = new URL(request.url);
      state.calls.push(`${request.method} ${url.pathname}`);
      const path = decodeURIComponent(url.pathname.replace(/^\/assets\//u, ""));
      if (state.missing.has(path)) return new Response("nope", { status: 404 });
      const forced = state.status.get(path);
      if (forced !== undefined) return new Response("x", { status: forced });
      if (path === "third-party-notices.txt") {
        return new Response("generated notices\n", { status: 200 });
      }
      try {
        return new Response(await readFile(new URL(path, STATIC_DIR)), {
          status: 200,
        });
      } catch {
        return new Response("nope", { status: 404 });
      }
    },
  };
}

export const NAV = {
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
  "sec-fetch-site": "none",
  accept: "text/html,application/xhtml+xml",
};

export const XHR = {
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
  "sec-fetch-site": "same-origin",
  accept: "*/*",
};

export function sessionCookieOf(cookies) {
  return cookies.get(SESSION_COOKIE);
}

/** The session id the cookie value carries (`sid.mac`). */
export function sidOfCookie(value) {
  return value.split(".")[0];
}

/**
 * Wire the real pipeline to the real Workspace core.
 *
 * @param {object} [options]
 * @param {object} [options.env] extra/overriding environment values
 * @param {boolean} [options.noServices] use the default (503) services
 */
export async function createWorld(options = {}) {
  const clock = options.clock ?? createClock();
  const random = createRandom(options.seed ?? 11);
  const mock = await createMockEntra({ now: clock.now });
  const env = workspaceEnv(options.env);
  const config = parseAuthConfig(env);
  const storage = fakeStorage(clock, options.sql);
  const app = fakeApp();
  const logs = [];
  const log = (event) => logs.push(event);
  options.configure?.({ app, storage, clock });
  const workspace = await bootWorkspace({
    storage,
    env,
    now: clock.now,
    random,
    log,
    ownerToken: options.ownerToken ?? "test-owner-1",
    ...(options.noServices ? {} : { createServices: app.createServices }),
    ...(options.migrations ? { migrations: options.migrations } : {}),
  });
  const stub = fakeStub(workspace, options.stub);
  const assets = fakeAssets();
  const jwks = createJwksCache({
    tenantId: config.tenantId,
    fetch: mock.fetch,
    now: clock.now,
  });
  const pipeline = createPipeline({
    config,
    jwks,
    workspace: () => stub,
    assets,
    fetch: mock.fetch,
    now: clock.now,
    random,
    log,
    ...(options.protocol ? { protocol: options.protocol } : {}),
  });

  const world = {
    clock,
    random,
    mock,
    env,
    config,
    storage,
    sql: storage.sql,
    app,
    logs,
    workspace,
    stub,
    assets,
    pipeline,

    /** A top-level navigation. */
    nav(path, init = {}) {
      const { cookies, headers, ...rest } = init;
      return new Request(`${PUBLIC_ORIGIN}${path}`, {
        ...rest,
        headers: {
          ...NAV,
          ...(cookies && cookies.size > 0
            ? { cookie: cookieString(cookies) }
            : {}),
          ...headers,
        },
      });
    },

    /** A same-origin fetch / Datastar request. */
    xhr(path, init = {}) {
      const { cookies, headers, ...rest } = init;
      return new Request(`${PUBLIC_ORIGIN}${path}`, {
        ...rest,
        headers: {
          ...XHR,
          ...(cookies && cookies.size > 0
            ? { cookie: cookieString(cookies) }
            : {}),
          ...headers,
        },
      });
    },

    /** Run begin -> Entra authorize -> callback through the real pipeline. */
    async signIn({
      account,
      returnTo,
      silent = false,
      loginHint,
      cookies = new Map(),
    } = {}) {
      const query = new URLSearchParams();
      if (silent) query.set("silent", "1");
      if (returnTo) query.set("returnTo", returnTo);
      if (loginHint) query.set("login_hint", loginHint);
      const suffix = query.size > 0 ? `?${query.toString()}` : "";
      const begin = await pipeline(
        world.nav(`/auth/login${suffix}`, { cookies }),
      );
      const afterBegin = cookieJarAfter(begin, cookies);
      const location = begin.headers.get("location");
      const callbackUrl = mock.authorize(location, account ? { account } : {});
      const callback = await pipeline(
        new Request(callbackUrl, {
          headers: {
            ...NAV,
            "sec-fetch-site": "cross-site",
            cookie: cookieString(afterBegin),
          },
        }),
      );
      return {
        begin,
        callback,
        cookies: cookieJarAfter(callback, afterBegin),
      };
    },

    async signedInCookies(options2 = {}) {
      const result = await world.signIn(options2);
      if (!result.cookies.has(SESSION_COOKIE)) {
        throw new Error(
          `sign-in did not install a session (callback status ${String(result.callback.status)})`,
        );
      }
      return result.cookies;
    },
  };
  return world;
}

/** Collect an entire response body as text (consumes it). */
export async function bodyText(response) {
  return response.text();
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
