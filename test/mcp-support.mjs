// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// Shared fixtures for the MCP handler and tool contract tests. Not a test.

import { createMcpHandler } from "../dist/mcp/handler.js";
import { HQ_SCOPES } from "../dist/mcp/scopes.js";

export const ORIGIN = "https://hq.example.com";
export const OID = "11111111-1111-4111-8111-111111111111";
export const TID = "22222222-2222-4222-8222-222222222222";
export const MODERN = "2026-07-28";

export function actorWith(scopes = HQ_SCOPES) {
  return {
    channel: "mcp",
    oid: OID,
    tid: TID,
    upn: "ada@s-fx.com",
    name: "Ada",
    clientId: "https://client.example.com/oauth/client.json",
    grantId: "grant-0123456789",
    scopes: [...scopes],
  };
}

export const savedRoute = {
  name: "Publish",
  hostingProfile: "production",
  siteId: "site-1",
  siteLabel: "Site",
  sourceEnvId: "env-source",
  sourceEnvName: "Source",
  targetEnvId: "env-target",
  targetEnvName: "Target",
  pushDb: true,
  pushFiles: true,
  searchReplace: true,
};

export function fakeClient(calls, overrides = {}) {
  return {
    provider: "kinsta",
    validate: async () => ({
      provider: "kinsta",
      status: "valid",
      companyId: "company-1",
      credential: "stored:abcdef",
    }),
    read: async (value) => {
      calls.push({ read: value });
      if (value.kind === "backups") return { backups: [{ id: 42 }] };
      return [
        { name: "envs.push", supported: true },
        { name: "backups.list", supported: true },
        { name: "backups.create", supported: true },
        { name: "backups.restore", supported: true },
        { name: "provider.internal-operation", supported: true },
      ];
    },
    listSites: async (value) => {
      calls.push({ listSites: value });
      return [
        { id: "site-1", name: "site", displayName: "Site", status: "live" },
      ];
    },
    getSite: async (siteId) => ({
      id: siteId,
      name: "site",
      displayName: "Site",
      status: "live",
    }),
    listEnvironments: async (siteId) => {
      calls.push({ listEnvironments: siteId });
      return [
        {
          id: "env-source",
          name: "source",
          displayName: "Source",
          isBlocked: false,
          isPremium: false,
        },
        {
          id: "env-target",
          name: "target",
          displayName: "Target",
          isBlocked: false,
          isPremium: false,
        },
      ];
    },
    operationStatus: async (operationId) => ({
      provider: "kinsta",
      operationId,
      status: 200,
      done: true,
      failed: false,
      raw: { state: "completed" },
    }),
    action: async (value) => {
      calls.push({ action: value });
      return {
        provider: "kinsta",
        action: "backups.create",
        status: 200,
        operationId: "op-1",
        raw: null,
      };
    },
    ...overrides,
  };
}

export function fakeOps(calls, overrides = {}) {
  const record =
    (name, result) =>
    async (...args) => {
      calls.push({ ops: name, args });
      return typeof result === "function" ? result(...args) : result;
    };
  return {
    planPush: record("planPush", {
      confirmationId: "push-confirmation-secret-0123456789abcdefghijklmno",
      expiresAt: Date.UTC(2026, 10, 27, 12, 5, 0),
      plan: { kind: "push", target: "Target" },
    }),
    applyPush: record("applyPush", {
      jobId: "job-push-1",
      status: "queued",
      created: true,
    }),
    planRestore: record("planRestore", {
      confirmationId: "restore-confirmation-secret-0123456789abcdefghijk",
      expiresAt: Date.UTC(2026, 10, 27, 12, 5, 0),
      plan: { kind: "restore", backupId: "42" },
    }),
    applyRestore: record("applyRestore", {
      jobId: "job-restore-1",
      status: "queued",
      created: true,
    }),
    startSetup: record("startSetup", {
      jobId: "job-setup-1",
      status: "queued",
      created: false,
    }),
    getJob: record("getJob", (actor, jobId) =>
      jobId === "missing"
        ? undefined
        : {
            id: jobId,
            kind: "push",
            status: "running",
            profile: "production",
            targetEnvId: "env-target",
            message: "Working",
            startedBy: "ada@s-fx.com",
            createdAt: 1,
            startedAt: 2,
            finishedAt: null,
            result: null,
            error: null,
            events: [],
          },
    ),
    listJobs: record("listJobs", []),
    resolveNeedsVerification: async () => {
      throw new Error("not exposed over MCP");
    },
    latestJobForTarget: async () => undefined,
    ...overrides,
  };
}

/** A handler over fakes. `calls` records every provider and ops call. */
export function makeHandler(options = {}) {
  const calls = [];
  const events = [];
  const client = fakeClient(calls, options.client);
  const dependencies = {
    version: "1.2.3",
    publicOrigin: ORIGIN,
    history: {
      list: async (profile) => {
        calls.push({ history: profile });
        return [];
      },
    },
    store: {
      listHostingProfiles: async () => [
        {
          name: "production",
          profile: {
            provider: "kinsta",
            credential: { type: "stored", id: "cred-secret-0001" },
            companyId: "company-1",
          },
        },
      ],
      listPushes: async () => [savedRoute],
    },
    hosting: {
      clientFromProfile: async (profile) => {
        calls.push({ clientFromProfile: profile });
        return client;
      },
    },
    ops: fakeOps(calls, options.ops),
    grants: {
      isGrantActive: async (actor) => {
        calls.push({ isGrantActive: actor.grantId });
        return options.grantActive ?? true;
      },
    },
    onEvent: (event) => events.push(event),
    ...options.dependencies,
  };
  return {
    handler: createMcpHandler(dependencies),
    calls,
    events,
    dependencies,
  };
}

export function context(actor = actorWith()) {
  return { actor, signal: new AbortController().signal };
}

export function modernMeta(extra = {}) {
  return {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
    ...extra,
  };
}

/** A well-formed 2026-07-28 request: body `_meta` plus the mirrored headers. */
export function modernRequest(method, params = {}, options = {}) {
  const body = {
    jsonrpc: "2.0",
    id: options.id ?? 1,
    method,
    params: { ...params, _meta: options.meta ?? modernMeta() },
  };
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MODERN,
    "mcp-method": method,
    ...(typeof params.name === "string" &&
    /^(tools\/call|prompts\/get)$/u.test(method)
      ? { "mcp-name": params.name }
      : {}),
    ...options.headers,
  };
  for (const name of options.dropHeaders ?? []) delete headers[name];
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers,
    body: options.rawBody ?? JSON.stringify(options.body ?? body),
  });
}

/** A legacy (2025) request: no `_meta`, optional protocol header. */
export function legacyRequest(message, headers = {}) {
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });
}

export async function send(handler, request, actor) {
  const response = await handler.handle(request, context(actor));
  const text = await response.text();
  let json;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { response, status: response.status, text, json };
}

/** The tool result text of a successful or failed `tools/call` answer. */
export function toolPayload(answer) {
  const text = answer.json?.result?.content?.[0]?.text;
  return typeof text === "string" ? JSON.parse(text) : undefined;
}
