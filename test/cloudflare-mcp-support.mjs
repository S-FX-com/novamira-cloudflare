// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Harness for the MCP OAuth authorization-server tests. Not a test file.
 *
 * It runs the REAL `@cloudflare/workers-oauth-provider` 1.4.0 under node: the
 * library imports `cloudflare:workers` (only to `instanceof`-check handler
 * classes), which node cannot resolve, so a synchronous resolve hook stubs that
 * one specifier. Everything else the library needs (WebCrypto, Request,
 * Response, a KV namespace) is provided by node or by `MemoryKv` below. The
 * Entra side is `test/helpers/mock-entra.mjs`; the Workspace Durable Object is a
 * real runtime-store world (grants index, principals, kill switch) plus the real
 * `createMcpHandler` behind the real signed-actor verification.
 *
 * This module must be imported BEFORE anything that imports
 * `dist/cloudflare/mcp/*` (they import the library), which is why the barrel is
 * loaded lazily by `loadMcp()`.
 */

import * as nodeModule from "node:module";

import {
  authEnv,
  cookieJarAfter,
  cookieString,
  createMockEntra,
} from "./helpers/mock-entra.mjs";
import { migratedDb } from "./cloudflare-runtime-harness.mjs";
import { makeHandler } from "./mcp-support.mjs";

globalThis.Cloudflare = {
  ...(globalThis.Cloudflare ?? {}),
  compatibilityFlags: { global_fetch_strictly_public: true },
};

const WORKERS_STUB =
  "data:text/javascript,export class WorkerEntrypoint {}; export class DurableObject {}";

if (
  typeof nodeModule.registerHooks === "function" &&
  process.env.NOVAMIRA_TEST_ASYNC_HOOKS !== "1"
) {
  // Node 22.15+: synchronous, in-thread hooks.
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return { url: WORKERS_STUB, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
} else {
  // Node 22.0 - 22.14 (the repo says ">=22"): the older, asynchronous loader hooks.
  const loader = `export async function resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: ${JSON.stringify(WORKERS_STUB)}, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }`;
  nodeModule.register(
    `data:text/javascript,${encodeURIComponent(loader)}`,
    import.meta.url,
  );
}

export const ORIGIN = "https://hq.s-fx.com";
export const RESOURCE = `${ORIGIN}/mcp`;
export const CLIENT_ID = "https://app.example.com/oauth/client.json";
export const REDIRECT_URI = "https://app.example.com/callback";
export const LOOPBACK_REDIRECT = "http://127.0.0.1/callback";

let libraryPromise;
let mcpPromise;

export function loadLibrary() {
  libraryPromise ??= import("@cloudflare/workers-oauth-provider");
  return libraryPromise;
}

export function loadMcp() {
  mcpPromise ??= (async () => {
    await loadLibrary();
    return import("../dist/cloudflare/mcp/index.js");
  })();
  return mcpPromise;
}

/* -------------------------------------------------------------------------- */
/* A KV namespace                                                              */
/* -------------------------------------------------------------------------- */

export class MemoryKv {
  entries = new Map();
  writes = 0;
  /** Keep expired entries: lets a test prove a check that the KV TTL would otherwise mask. */
  ignoreExpiry = false;

  async get(key, options) {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (
      !this.ignoreExpiry &&
      entry.expiresAt !== undefined &&
      entry.expiresAt <= Date.now() / 1000
    ) {
      this.entries.delete(key);
      return null;
    }
    const type =
      typeof options === "string" ? options : (options?.type ?? "text");
    return type === "json" ? JSON.parse(entry.value) : entry.value;
  }

  async put(key, value, options = {}) {
    this.writes += 1;
    let expiresAt;
    if (options.expirationTtl !== undefined) {
      expiresAt = Date.now() / 1000 + options.expirationTtl;
    }
    if (options.expiration !== undefined) expiresAt = options.expiration;
    this.entries.set(key, { value, expiresAt, metadata: options.metadata });
  }

  async delete(key) {
    this.entries.delete(key);
  }

  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const now = Date.now() / 1000;
    const keys = [...this.entries.entries()]
      .filter(
        ([name, entry]) =>
          name.startsWith(prefix) &&
          (entry.expiresAt === undefined || entry.expiresAt > now),
      )
      .map(([name]) => name)
      .sort();
    const start = cursor === undefined ? 0 : Number(cursor);
    const page = keys.slice(start, start + limit);
    const next = start + limit;
    return {
      keys: page.map((name) => ({
        name,
        metadata: this.entries.get(name).metadata,
      })),
      list_complete: next >= keys.length,
      cursor: next >= keys.length ? undefined : String(next),
    };
  }

  /** Every stored string (keys and values), for the "no secret in storage" checks. */
  dump() {
    return [...this.entries]
      .map(([key, entry]) => `${key}\n${entry.value}`)
      .join("\n");
  }
}

/* -------------------------------------------------------------------------- */
/* Global fetch stub (client metadata documents; everything else is refused)   */
/* -------------------------------------------------------------------------- */

export function clientMetadata(overrides = {}) {
  return {
    client_id: CLIENT_ID,
    client_name: "Test MCP Client",
    redirect_uris: [REDIRECT_URI, LOOPBACK_REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    ...overrides,
  };
}

/**
 * Replace `globalThis.fetch` for one test. `routes` maps a URL to a document
 * (object), a Response, or a function. Anything else is refused and recorded:
 * a test must assert `unexpected` is empty (hermetic: no real network).
 */
export function stubGlobalFetch(t, routes) {
  const original = globalThis.fetch;
  const log = { requests: [], unexpected: [] };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    log.requests.push(request.url);
    const route = routes[request.url];
    if (route === undefined) {
      log.unexpected.push(request.url);
      throw new TypeError(`stubGlobalFetch: unexpected request ${request.url}`);
    }
    const value = typeof route === "function" ? await route(request) : route;
    if (value instanceof Response) return value;
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return log;
}

/* -------------------------------------------------------------------------- */
/* PKCE                                                                        */
/* -------------------------------------------------------------------------- */

export async function pkce() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = Buffer.from(bytes).toString("base64url");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: Buffer.from(digest).toString("base64url") };
}

/* -------------------------------------------------------------------------- */
/* The harness                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * @param {object} t the node test context (for cleanup)
 * @param {object} [options]
 * @param {object} [options.env] overrides for the auth environment
 * @param {object} [options.mcpEnv] MCP_ALLOWED_ORIGINS / MCP_TRUSTED_CLIENT_HOSTS
 * @param {object} [options.rateLimiter] a limiter to install in the front
 * @param {boolean} [options.clientMetadata=true] serve the CIMD document
 * @param {Function} [options.entraTransform] (response, request) => response, applied to token-endpoint answers
 * @param {object} [options.clientDocument] overrides for the served CIMD document
 * @param {Function} [options.clientFetch] replaces the CIMD route (request) => document | Response
 */
export async function createHarness(t, options = {}) {
  const library = await loadLibrary();
  const mcp = await loadMcp();
  const auth = await import("../dist/cloudflare/auth/index.js");
  const { actorKey } = await import("../dist/cloudflare/actor.js");
  const { verifyActorHeaders } = auth;
  const { createRuntimeStores } =
    await import("../dist/cloudflare/do/stores/runtime-stores.js");
  const { createMcpHandler } = await import("../dist/mcp/handler.js");

  const now = () => Date.now();
  const mock = await createMockEntra({ now });
  const authConfig = auth.parseAuthConfig(authEnv(options.env));
  const mcpConfig = mcp.parseMcpOAuthConfig(
    options.mcpEnv ?? {},
    authConfig.origin,
  );
  const jwks = auth.createJwksCache({
    tenantId: authConfig.tenantId,
    fetch: mock.fetch,
    now,
  });
  const events = [];
  const kv = new MemoryKv();
  const env = { OAUTH_KV: kv };

  // The Workspace Durable Object: real grant index, principals and kill switch.
  const sql = migratedDb();
  const stores = createRuntimeStores(sql, { now });
  const seen = []; // every request the DO accepted: headers and actor
  const rpcCalls = [];
  const tools = makeHandler();
  const handler = createMcpHandler({
    ...tools.dependencies,
    publicOrigin: ORIGIN,
    allowedOrigins: mcpConfig.allowedOrigins,
    grants: {
      isGrantActive: (actor) =>
        workspace.isGrantActive({
          grantId: actor.grantId,
          principalKey: actorKey({ tid: actor.tid, oid: actor.oid }),
        }),
    },
  });
  const workspace = {
    async registerGrant(input) {
      rpcCalls.push({ method: "registerGrant", input });
      if (workspace.failRegister) throw new Error("durable object unavailable");
      const result = stores.grants.add({
        identity: input.identity,
        grantId: input.grantId,
        clientId: input.clientId,
        scopes: input.scopes,
        createdAt: input.createdAt,
        ...(input.expiresAt === undefined
          ? {}
          : { expiresAt: input.expiresAt }),
      });
      return result.ok ? { ok: true } : { ok: false, reason: result.reason };
    },
    async removeGrant(grantId) {
      rpcCalls.push({ method: "removeGrant", grantId });
      stores.grants.remove(grantId);
    },
    async isGrantActive(input) {
      rpcCalls.push({ method: "isGrantActive", input });
      if (workspace.failIsActive) throw new Error("durable object unavailable");
      const grant = stores.grants.get(input.grantId);
      return (
        grant !== undefined &&
        stores.principals.isActive(input.principalKey, grant.createdAt)
      );
    },
    async killPrincipal(input) {
      rpcCalls.push({ method: "killPrincipal", input });
      const report = stores.maintenance.killPrincipal(input.principalKey, {
        by: input.by,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      return {
        principalKey: input.principalKey,
        sessionsRevoked: report.sessionsRevoked,
        confirmationsDeleted: report.confirmationsDeleted,
        queuedJobsFailed: report.queuedJobsFailed.length,
        grantIds: report.grantIds,
      };
    },
    async enablePrincipal(input) {
      stores.principals.enable(input.principalKey);
    },
    async fetch(request) {
      const verified = await verifyActorHeaders(
        request.headers,
        authConfig.sessionKey,
        now(),
      );
      if (!verified.ok) return new Response("unauthorized", { status: 401 });
      seen.push({
        headers: new Headers(request.headers),
        actor: verified.actor,
        url: request.url,
      });
      return handler.handle(request, {
        actor: verified.actor,
        signal: new AbortController().signal,
      });
    },
    failRegister: false,
    failIsActive: false,
  };

  const deps = {
    auth: authConfig,
    mcp: mcpConfig,
    jwks,
    fetch:
      options.entraTransform === undefined
        ? mock.fetch
        : async (input, init) => {
            const request = new Request(input, init);
            const response = await mock.fetch(request.clone());
            return options.entraTransform(response, request);
          },
    workspace: () => workspace,
    onEvent: (event) => events.push(event),
    fallback: () => new Response("dashboard", { status: 200 }),
  };
  const providerOptions = mcp.createMcpOAuthOptions(deps);
  const provider = new library.OAuthProvider(providerOptions);
  const oauthHelpers = (e) => library.getOAuthApi(providerOptions, e);
  const front = mcp.createMcpOAuthFront(provider, {
    mcp: mcpConfig,
    workspace: () => workspace,
    oauth: oauthHelpers,
    onEvent: (event) => events.push(event),
    // Generous by default so multi-flow tests are not throttled; the limits
    // themselves are tested in cloudflare-mcp-front.test.mjs.
    rateLimiter:
      options.rateLimiter ??
      mcp.createRateLimiter({
        rules: Object.fromEntries(
          ["authorize", "token", "callback"].map((route) => [
            route,
            { windowMs: 60_000, perKey: 1_000_000, global: 1_000_000 },
          ]),
        ),
      }),
  });

  const pending = [];
  async function fetchFront(request) {
    const ctx = {
      waitUntil: (promise) => pending.push(promise),
      passThroughOnException() {},
    };
    const response = await front(request, env, ctx);
    await settle();
    return response;
  }
  async function settle() {
    while (pending.length > 0) await pending.shift();
  }

  const fetchLog =
    options.clientMetadata === false
      ? stubGlobalFetch(t, {})
      : stubGlobalFetch(t, {
          [CLIENT_ID]:
            options.clientFetch ??
            (() => clientMetadata(options.clientDocument ?? {})),
        });

  const harness = {
    library,
    mcp,
    auth,
    mock,
    authConfig,
    mcpConfig,
    kv,
    env,
    events,
    fetchLog,
    workspace,
    stores,
    seen,
    rpcCalls,
    providerOptions,
    provider,
    deps,
    oauthHelpers: () => oauthHelpers(env),
    fetch: fetchFront,
    settle,
    actorKeyFor: (account = mock.state.account) =>
      actorKey({ tid: authConfig.tenantId, oid: account.oid }),
  };
  return harness;
}

/* -------------------------------------------------------------------------- */
/* A browser and an OAuth client                                               */
/* -------------------------------------------------------------------------- */

export function createBrowser(harness) {
  let jar = new Map();
  const browser = {
    get cookies() {
      return jar;
    },
    set cookies(value) {
      jar = value;
    },
    async request(url, init = {}) {
      const headers = new Headers(init.headers);
      const cookie = cookieString(jar);
      if (cookie !== "" && !headers.has("cookie"))
        headers.set("cookie", cookie);
      const response = await harness.fetch(
        new Request(url, { ...init, headers, redirect: "manual" }),
      );
      jar = cookieJarAfter(response, jar);
      return response;
    },
    get(url, init) {
      return browser.request(url, init);
    },
    post(url, form, init = {}) {
      return browser.request(url, {
        method: "POST",
        ...init,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          ...(init.headers ?? {}),
        },
        body:
          form instanceof URLSearchParams
            ? form.toString()
            : new URLSearchParams(form).toString(),
      });
    },
  };
  return browser;
}

export function authorizeUrl({
  scope = "hq:read",
  state = "client-state-123",
  challenge,
  redirectUri = REDIRECT_URI,
  clientId = CLIENT_ID,
  resource = RESOURCE,
  method = "S256",
  extra = {},
} = {}) {
  const url = new URL(`${ORIGIN}/authorize`);
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: method,
    resource,
    ...(scope === null ? {} : { scope }),
    ...extra,
  };
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

export function consentHandle(html) {
  const match = /name="handle" value="([^"]+)"/u.exec(html);
  return match === null ? null : match[1];
}

/**
 * Drive consent -> upstream -> callback and return the authorization code.
 * `tick` ticks (scopes ticked on the consent page) default to what was requested.
 */
export async function authorize(harness, browser, options = {}) {
  const verifierPair = options.pkce ?? (await pkce());
  const url = authorizeUrl({ ...options, challenge: verifierPair.challenge });
  const consent = await browser.get(url);
  const consentHtml = await consent.text();
  const result = { pkce: verifierPair, consent, consentHtml, url };
  if (consent.status !== 200) return result;
  const handle = consentHandle(consentHtml);
  const form = new URLSearchParams({
    handle,
    decision: options.decision ?? "approve",
  });
  for (const scope of options.tick ?? ["hq:read"]) form.append("scope", scope);
  const submitted = await browser.post(`${ORIGIN}/authorize`, form);
  result.submitted = submitted;
  const location = submitted.headers.get("location");
  result.location = location;
  if (
    submitted.status !== 302 ||
    location === null ||
    !location.startsWith("https://login.microsoftonline.com/")
  ) {
    return result;
  }
  const callbackUrl = harness.mock.authorize(
    location,
    options.account === undefined ? {} : { account: options.account },
  );
  result.callbackUrl = callbackUrl;
  const callback = await browser.get(callbackUrl);
  result.callback = callback;
  const redirect = callback.headers.get("location");
  result.redirect = redirect;
  if (callback.status === 302 && redirect !== null) {
    const target = new URL(redirect);
    result.code = target.searchParams.get("code");
    result.state = target.searchParams.get("state");
    result.iss = target.searchParams.get("iss");
    result.error = target.searchParams.get("error");
  }
  return result;
}

export async function exchangeCode(
  harness,
  { code, verifier, redirectUri = REDIRECT_URI, extra = {} },
) {
  const response = await harness.fetch(
    new Request(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        code_verifier: verifier,
        resource: RESOURCE,
        ...extra,
      }).toString(),
    }),
  );
  const text = await response.text();
  return {
    response,
    status: response.status,
    text,
    json: JSON.parse(text || "null"),
  };
}

export async function refreshToken(harness, token, extra = {}) {
  const response = await harness.fetch(
    new Request(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: CLIENT_ID,
        ...extra,
      }).toString(),
    }),
  );
  const text = await response.text();
  return {
    response,
    status: response.status,
    text,
    json: JSON.parse(text || "null"),
  };
}

export async function revokeToken(harness, token, hint) {
  const response = await harness.fetch(
    new Request(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token,
        client_id: CLIENT_ID,
        ...(hint === undefined ? {} : { token_type_hint: hint }),
      }).toString(),
    }),
  );
  return { response, status: response.status, text: await response.text() };
}

/** A JSON-RPC call to /mcp with a bearer token (modern era headers). */
export async function mcpCall(
  harness,
  accessToken,
  method,
  params = {},
  init = {},
) {
  const body = {
    jsonrpc: "2.0",
    id: init.id ?? 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    ...(accessToken === undefined
      ? {}
      : { authorization: `Bearer ${accessToken}` }),
    ...(init.headers ?? {}),
  };
  const response = await harness.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { response, status: response.status, text, json };
}

/** Run the whole flow and return tokens: the common arrangement of most tests. */
export async function signInAndExchange(harness, options = {}) {
  const browser = createBrowser(harness);
  const flow = await authorize(harness, browser, options);
  if (flow.code === undefined || flow.code === null) {
    throw new Error(
      `authorization did not produce a code: ${flow.callback?.status ?? flow.consent.status}`,
    );
  }
  const token = await exchangeCode(harness, {
    code: flow.code,
    verifier: flow.pkce.verifier,
  });
  return { browser, flow, token, tokens: token.json };
}
