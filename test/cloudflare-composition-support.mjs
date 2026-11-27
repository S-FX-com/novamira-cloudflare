// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The REAL service layer (`createWorkspaceServices`) booted over `node:sqlite`,
 * with the platform edge faked: the egress guard, HTTP client, Kinsta adapter,
 * stores, job engine, dashboard app and MCP handler are the production code.
 * Not a test file.
 *
 * It drives the Workspace core the way the Worker does: every request carries
 * the signed actor headers (`actorHeaders`) and, under `/_dashboard/`, the
 * session's CSRF token. The clock is manual; the engine's sleeping is real but
 * short (`tickMs: 5`).
 */

import {
  actorHeaders,
  csrfTokenFor,
  newSessionId,
} from "../dist/cloudflare/auth/index.js";
import { parseAuthConfig } from "../dist/cloudflare/auth/config.js";
import { createWorkspaceServices } from "../dist/cloudflare/services.js";
import { bootWorkspace } from "../dist/cloudflare/workspace-core.js";
import { createFakeKinsta } from "./helpers/fake-kinsta.mjs";
import {
  PUBLIC_ORIGIN,
  fakeStorage,
  workspaceEnv,
} from "./cloudflare-worker-support.mjs";
import { createClock, createRandom, TENANT_ID } from "./helpers/mock-entra.mjs";

export { PUBLIC_ORIGIN };

export const TID = TENANT_ID;
export const ALICE = {
  tid: TID,
  oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  upn: "alice@s-fx.com",
  name: "Alice",
};
export const BOB = {
  tid: TID,
  oid: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
  upn: "bob@s-fx.com",
  name: "Bob",
};
export const keyOf = (identity) => `${identity.tid}:${identity.oid}`;
export const SECRET = "kinsta-fake-api-key-not-a-real-secret";

/** Every response header and body is read through this so a stream always ends. */
export async function readAll(response) {
  return {
    status: response.status,
    headers: response.headers,
    text: await response.text(),
  };
}

export async function composedWorld(options = {}) {
  const clock = options.clock ?? createClock();
  const random = createRandom(options.seed ?? 5);
  const storage = fakeStorage(clock, options.sql);
  const kinsta = options.kinsta ?? createFakeKinsta({ secret: SECRET });
  const env = workspaceEnv(options.env);
  const config = parseAuthConfig(env);
  const logs = [];
  const kept = [];
  let composition;
  const boot = async (ownerToken) =>
    bootWorkspace({
      storage,
      env,
      now: clock.now,
      random,
      log: (event) => logs.push(event),
      ownerToken,
      waitUntil: (work) => kept.push(work),
      createServices: (deps) => {
        composition = createWorkspaceServices(deps, {
          baseFetch: options.baseFetch ?? kinsta.fetch,
          engine: { tickMs: 5, graceMs: 50, ...options.engine },
          ...options.services,
        });
        return composition;
      },
    });
  let workspace = await boot("owner-1");
  const sessions = new Map();

  const world = {
    clock,
    config,
    env,
    storage,
    sql: storage.sql,
    kinsta,
    logs,
    kept,
    get workspace() {
      return workspace;
    },
    get composition() {
      return composition;
    },
    get stores() {
      return workspace.stores;
    },
    /** Boot a second instance over the same database (an eviction). */
    async restart(ownerToken = "owner-2") {
      workspace = await boot(ownerToken);
      return workspace;
    },
    rows: (query, ...bindings) =>
      storage.sql.exec(query, ...bindings).toArray(),

    /** Create (or reuse) a session for an identity through the RPC the Worker uses. */
    async signIn(identity = ALICE) {
      const key = keyOf(identity);
      if (sessions.has(key)) return sessions.get(key);
      const sid = newSessionId();
      const created = await workspace.createSession({
        sid,
        identity: { ...identity, loginHint: "hint", roles: [] },
        silent: false,
      });
      if (!created.ok) throw new Error(`sign-in refused: ${created.reason}`);
      const session = {
        sid,
        csrf: await csrfTokenFor(sid, config.sessionKey),
        identity,
      };
      sessions.set(key, session);
      return session;
    },

    /** A dashboard request as the Worker would forward it. */
    async dashboard(path, init = {}) {
      const session = await world.signIn(init.as ?? ALICE);
      const headers = await actorHeaders(
        { channel: "session", sid: session.sid },
        clock.now(),
        config.sessionKey,
      );
      const body =
        init.signals === undefined ? init.body : JSON.stringify(init.signals);
      const request = new Request(`${PUBLIC_ORIGIN}${path}`, {
        method: init.method ?? (body === undefined ? "GET" : "POST"),
        headers: {
          ...headers,
          ...(path.startsWith("/_dashboard/")
            ? { "x-novamira-dashboard-token": init.csrf ?? session.csrf }
            : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(init.headers ?? {}),
        },
        ...(body === undefined ? {} : { body }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
      return workspace.fetch(request);
    },

    /** Accept the first-run warning for an identity. */
    async acknowledge(identity = ALICE) {
      const response = await world.dashboard("/_dashboard/app/acknowledge", {
        as: identity,
        signals: {},
      });
      await response.text();
      return response.status;
    },

    /** Register a grant and send one JSON-RPC message to /mcp as that grant. */
    async grant(
      identity = ALICE,
      grantId = "grant-1",
      scopes = ["hq:read"],
      extra = {},
    ) {
      const result = await workspace.registerGrant({
        identity,
        grantId,
        clientId: "client-1",
        scopes,
        createdAt: clock.now(),
        ...extra,
      });
      if (!result.ok) throw new Error(`grant refused: ${result.reason}`);
      return { identity, grantId, scopes, clientId: "client-1" };
    },
    async mcp(grant, message, init = {}) {
      const headers = await actorHeaders(
        {
          channel: "mcp",
          oid: grant.identity.oid,
          tid: grant.identity.tid,
          clientId: grant.clientId,
          grantId: grant.grantId,
          scopes: grant.scopes,
        },
        clock.now(),
        config.sessionKey,
      );
      return workspace.fetch(
        new Request(`${PUBLIC_ORIGIN}/mcp`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(init.headers ?? {}),
          },
          body: JSON.stringify(message),
        }),
      );
    },
    /** A modern-era tools/call. */
    async callTool(grant, name, args = {}, id = 1) {
      const response = await world.mcp(
        grant,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        },
        {
          headers: {
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": name,
          },
        },
      );
      return response;
    },

    /** Run one alarm and let background work settle. */
    async alarm() {
      await workspace.alarm();
      await Promise.allSettled(kept.splice(0));
    },

    /** Save a Kinsta provider account through the dashboard. */
    async saveProvider(profile = "kinsta-main", secret = SECRET) {
      const response = await world.dashboard("/_dashboard/providers/save", {
        signals: {
          providerForm: {
            profile,
            provider: "kinsta",
            credentialValue: secret,
            companyId: "company-1",
          },
        },
      });
      return readAll(response);
    },
  };
  return world;
}

/** Every confirmation id (43 base64url characters) an SSE body carries. */
export function confirmationIds(text) {
  return [...text.matchAll(/confirmation=([A-Za-z0-9_-]{43})/gu)].map(
    (match) => match[1],
  );
}

/** Every text value of every table, as one string: a plaintext scan. */
export function dumpDatabase(world) {
  const tables = world
    .rows("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map((row) => row.name);
  const parts = [];
  for (const table of tables) {
    for (const row of world.rows(`SELECT * FROM "${table}"`)) {
      parts.push(
        JSON.stringify(row, (_key, value) =>
          value instanceof Uint8Array || value instanceof ArrayBuffer
            ? Buffer.from(value).toString("latin1")
            : typeof value === "bigint"
              ? String(value)
              : value,
        ),
      );
    }
  }
  return parts.join("\n");
}
