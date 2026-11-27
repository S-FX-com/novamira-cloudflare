// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/* global Request, Response, Headers, URL, crypto, process */

/**
 * TEMPLATE of the Worker entry `scripts/workerd-e2e.mjs` bundles under
 * `wrangler dev --local`. It is never part of `src/` and never deployed: the
 * script copies it into a scratch directory with `__SRC__` and `__TEST__`
 * replaced by absolute paths.
 *
 * It composes the PRODUCTION pieces (`createWorkerEntry`, the `Workspace` class,
 * `createWorkspaceServices`) and adds only what a test needs:
 *
 * - the Entra calls go to the mock IdP and any other host is refused;
 * - the OAuth library's client-metadata fetch for ONE test client id is answered
 *   from memory (the library uses the global `fetch`); everything else passes
 *   through untouched;
 * - the request URL and `Host` are rewritten to `PUBLIC_ORIGIN` (wrangler dev
 *   serves `http://127.0.0.1:<port>` and the Host guard compares exactly);
 * - the Durable Object subclass injects the fake provider (`fake-kinsta.mjs`)
 *   at the PLATFORM EDGE (`baseFetch`) and exposes `e2e*` RPC methods that read
 *   its SQLite database and drive the fake: they exist only in this subclass.
 *
 * Every named export is a class (workerd refuses anything else).
 */

import { createWorkerEntry } from "__SRC__/cloudflare/worker/entry.ts";
import {
  Workspace as BaseWorkspace,
  CREATE_SERVICES,
} from "__SRC__/cloudflare/workspace.ts";
import { createWorkspaceServices } from "__SRC__/cloudflare/services.ts";
import { WORKSPACE_ID } from "__SRC__/cloudflare/worker/workspace-id.ts";
import { runtimeLog, logToRuntime } from "__SRC__/cloudflare/worker/log.ts";
import { parseAuthConfig } from "__SRC__/cloudflare/auth/config.ts";
import { actorHeaders } from "__SRC__/cloudflare/auth/session.ts";
import { finalizeOAuthResponse } from "__SRC__/cloudflare/worker/responses.ts";
import { createFakeKinsta } from "__TEST__/helpers/fake-kinsta.mjs";

const ENTRA = "https://login.microsoftonline.com";
const CLIENT_ID_URL = "https://app.example.com/oauth/client.json";

const logs = [];
runtimeLog.sink = (event) => {
  logs.push(event);
  if (logs.length > 600) logs.shift();
};

/* ---- the global fetch: the OAuth library's metadata fetch, answered locally -- */
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (url === CLIENT_ID_URL) {
    return Promise.resolve(
      Response.json({
        client_id: CLIENT_ID_URL,
        client_name: "E2E MCP Client",
        redirect_uris: ["https://app.example.com/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    );
  }
  return realFetch(input, init);
};

/** TEST ONLY: send the Entra calls to the mock IdP; refuse every other host. */
function entraFetch(base) {
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== ENTRA) {
      return Promise.reject(
        new TypeError(`e2e: refusing to fetch ${url.host}`),
      );
    }
    return realFetch(new Request(base + url.pathname + url.search, request));
  };
}

/* ---- the fake provider: module scope, so it survives a Durable Object reset -- */
let kinsta;
function kinstaFor(env) {
  kinsta ??= createFakeKinsta({ secret: env.E2E_KINSTA_SECRET });
  return kinsta;
}

export class Workspace extends BaseWorkspace {
  [CREATE_SERVICES](deps) {
    this.e2eDeps = deps;
    return createWorkspaceServices(deps, {
      baseFetch: kinstaFor(this.env).fetch,
      engine: { tickMs: 100, graceMs: 500 },
    });
  }

  /* Everything below exists only in this test subclass. */
  e2eQuery(sql, bindings = []) {
    return this.e2eDeps.sql.exec(sql, ...bindings).toArray();
  }

  /** Every cell of every table as text: for the "no plaintext secret" scan. */
  e2eDump() {
    const sql = this.e2eDeps.sql;
    const parts = [];
    for (const { name } of sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      )
      .toArray()) {
      for (const row of sql.exec(`SELECT * FROM "${name}"`).toArray()) {
        const cells = [];
        for (const value of Object.values(row)) {
          if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
            const bytes = new Uint8Array(
              value instanceof ArrayBuffer ? value : value.buffer,
            );
            let text = "";
            for (const byte of bytes) text += String.fromCharCode(byte);
            cells.push(text);
          } else {
            cells.push(String(value));
          }
        }
        parts.push(`${name}: ${cells.join(" | ")}`);
      }
    }
    return parts.join("\n");
  }

  e2eKinsta() {
    const { state } = kinstaFor(this.env);
    return {
      requests: state.requests.map((r) => ({
        method: r.method,
        path: r.path,
        authorization: r.authorization,
      })),
      mutations: [...state.mutations],
      unexpected: [...state.unexpected],
    };
  }

  e2eHold(source) {
    const hold = kinstaFor(this.env).hold(new RegExp(source));
    return { held: hold.match.source };
  }

  e2eHoldReached() {
    return kinstaFor(this.env).state.holds.some((hold) => hold.reached);
  }

  e2eReleaseAll() {
    kinstaFor(this.env).releaseAll();
    return true;
  }

  e2ePollsBeforeDone(count) {
    kinstaFor(this.env).state.pollsBeforeDone = count;
    return count;
  }

  e2eAlarmAt() {
    return this.ctx.storage.getAlarm();
  }

  e2eLogs() {
    return logs;
  }

  /** Does the runtime accept an alarm 400 days out (the audit retention's wake time)? */
  async e2eFarAlarm() {
    const previous = await this.ctx.storage.getAlarm();
    const at = Date.now() + 400 * 24 * 60 * 60 * 1000;
    await this.ctx.storage.setAlarm(at);
    const read = await this.ctx.storage.getAlarm();
    if (previous === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(previous);
    return { accepted: read === at };
  }

  e2eInstanceId() {
    this.e2eInstance ??= crypto.randomUUID();
    return this.e2eInstance;
  }

  /** Force a fresh instance (what an eviction or a deploy does). */
  e2eAbort() {
    this.ctx.abort("e2e: simulated eviction");
  }
}

function stubOf(env) {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(WORKSPACE_ID));
}

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

const RPC = new Set([
  "e2eQuery",
  "e2eDump",
  "e2eKinsta",
  "e2eHold",
  "e2eHoldReached",
  "e2eReleaseAll",
  "e2ePollsBeforeDone",
  "e2eAlarmAt",
  "e2eLogs",
  "e2eFarAlarm",
  "e2eInstanceId",
  "e2eAbort",
]);

async function control(request, env, url) {
  switch (url.pathname) {
    case "/__e2e/ping":
      return new Response("pong");
    case "/__e2e/logs":
      return json(logs);
    case "/__e2e/worker-env":
      return json({
        processEnvKeys: Object.keys(process.env),
        secretType: typeof env.ENTRA_CLIENT_SECRET,
      });
    case "/__e2e/cookies": {
      // The OAuth finalizer must keep every Set-Cookie of the response it wraps.
      const headers = new Headers({ "content-type": "text/plain" });
      headers.append("set-cookie", "a=1; Path=/; Secure");
      headers.append("set-cookie", "b=2; Path=/; Secure");
      headers.append("set-cookie", "c=3; Path=/; Secure");
      headers.set("content-security-policy", "frame-ancestors 'none'");
      const wrapped = finalizeOAuthResponse(new Response("x", { headers }));
      return json({
        cookies: wrapped.headers.getSetCookie(),
        csp: wrapped.headers.get("content-security-policy"),
        frame: wrapped.headers.get("x-frame-options"),
      });
    }
    case "/__e2e/rpc": {
      const { method, args = [] } = await request.json();
      if (!RPC.has(method)) return json({ error: "unknown" }, 404);
      const stub = stubOf(env);
      return json({ result: (await stub[method](...args)) ?? null });
    }
    case "/__e2e/forge": {
      // A correctly signed actor straight at the Durable Object (boot-failure probe).
      const config = parseAuthConfig(env);
      const headers = await actorHeaders(
        { channel: "session", sid: url.searchParams.get("sid") },
        Date.now(),
        config.sessionKey,
      );
      const response = await stubOf(env).fetch(
        new Request(`${env.PUBLIC_ORIGIN}/providers`, { headers }),
      );
      return json({ status: response.status, body: await response.text() });
    }
    default:
      return null;
  }
}

let entry;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__e2e/")) {
      const answer = await control(request, env, url);
      if (answer !== null) return answer;
    }
    entry ??= createWorkerEntry({
      workspace: stubOf,
      assets: (e) => e.ASSETS,
      log: logToRuntime,
      fetch: entraFetch(env.E2E_ENTRA_URL),
    });
    // TEST ONLY: present the public origin (or a hostile Host on request).
    const asHost = request.headers.get("x-e2e-host");
    const base = asHost ? `https://${asHost}` : env.PUBLIC_ORIGIN;
    const headers = new Headers(request.headers);
    headers.delete("x-e2e-host");
    headers.set("host", new URL(base).host);
    return entry.fetch(
      new Request(`${base}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
        redirect: "manual",
      }),
      env,
      ctx,
    );
  },
};
