// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker entry (`createWorkerEntry`: guards, the OAuth provider, the admin
 * routes, the dashboard pipeline) over the REAL OAuth library, the REAL
 * Workspace core (real stores over `node:sqlite`, a fake dashboard and MCP
 * application behind it) and the mock Entra. Not a test file.
 *
 * `./cloudflare-mcp-support.mjs` is imported first: it registers the resolve
 * hook that stubs `cloudflare:workers` (the library imports it), and the entry
 * is loaded dynamically afterwards.
 */

import {
  CLIENT_ID,
  MemoryKv,
  ORIGIN,
  RESOURCE,
  authorize,
  clientMetadata,
  createBrowser,
  exchangeCode,
  mcpCall,
  stubGlobalFetch,
} from "./cloudflare-mcp-support.mjs";
import { createWorld } from "./cloudflare-worker-support.mjs";
import { cookieString } from "./helpers/mock-entra.mjs";

export {
  CLIENT_ID,
  ORIGIN,
  RESOURCE,
  authorize,
  createBrowser,
  exchangeCode,
  mcpCall,
};

const { createWorkerEntry } =
  await import("../dist/cloudflare/worker/entry.js");
export { createWorkerEntry };

export const ADMIN = {
  oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  upn: "alice@s-fx.com",
  name: "Alice Example",
  loginHint: "mock-login-hint-alice",
};
export const OTHER = {
  oid: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
  upn: "bob@s-fx.com",
  name: "Bob Example",
  loginHint: "mock-login-hint-bob",
};

/**
 * @param {object} t the node test context
 * @param {object} [options]
 * @param {object} [options.env] extra environment (`ADMIN_OIDS`, ...)
 * @param {boolean} [options.cimd=true] serve the client metadata document
 */
export async function entryWorld(t, options = {}) {
  const clock = { now: () => Date.now(), advance() {}, set() {} };
  const world = await createWorld({ clock, env: options.env });
  const kv = new MemoryKv();
  const logs = [];
  const fetchLog =
    options.cimd === false
      ? stubGlobalFetch(t, {})
      : stubGlobalFetch(t, { [CLIENT_ID]: () => clientMetadata() });
  const entry = createWorkerEntry({
    workspace: () => world.stub,
    assets: () => world.assets,
    fetch: world.mock.fetch,
    now: clock.now,
    log: (event) => logs.push(event),
  });
  const env = { ...world.env, OAUTH_KV: kv, ASSETS: world.assets };
  const pending = [];
  const ctx = {
    waitUntil: (promise) => pending.push(promise),
    passThroughOnException() {},
  };
  const entryWorldObject = {
    world,
    entry,
    env,
    kv,
    logs,
    fetchLog,
    mock: world.mock,
    ctx,
    async fetch(request) {
      const response = await entry.fetch(request, env, ctx);
      await Promise.allSettled(pending.splice(0));
      return response;
    },
    /** A top-level navigation request. */
    nav(path, init = {}) {
      return world.nav(path, init);
    },
    /** Sign a mock account in through the real pipeline and return its cookie header. */
    async cookieFor(account) {
      const cookies = await world.signedInCookies({ account });
      return { cookies, header: cookieString(cookies) };
    },
    /** The CSRF token of a signed-in cookie jar. */
    async csrfFor(cookies) {
      const { csrfTokenFor } = await import("../dist/cloudflare/auth/index.js");
      const value = cookies.get("__Host-hq_session");
      return csrfTokenFor(value.split(".")[0], world.config.sessionKey);
    },
  };
  return entryWorldObject;
}

/** A browser-style same-origin form post to an admin route. */
export function formPost(path, fields, { cookie, headers = {} } = {}) {
  const merged = {
    "content-type": "application/x-www-form-urlencoded",
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    accept: "application/json",
    ...(cookie === undefined ? {} : { cookie }),
    ...headers,
  };
  // An explicit `undefined` removes a default header.
  for (const [name, value] of Object.entries(merged)) {
    if (value === undefined) delete merged[name];
  }
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: merged,
    body: new URLSearchParams(fields).toString(),
  });
}
