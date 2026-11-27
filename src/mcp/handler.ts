// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The hosted MCP endpoint: stateless, dual-era JSON-RPC over HTTP POST
 * (DESIGN §9). `createMcpHandler(dependencies)` returns the `McpHandlerPort`
 * the Workspace Durable Object hosts behind `/mcp`, after it has verified the
 * Worker's signed actor.
 *
 * What it serves, from the one handler:
 *
 * - **2026-07-28 (modern).** Every request carries its own `_meta`
 *   (`protocolVersion`, `clientCapabilities`), the `MCP-Protocol-Version`,
 *   `Mcp-Method` and (for `tools/call`, `prompts/get`) `Mcp-Name` headers must
 *   mirror the body (else 400 `-32020`), an unsupported version is 400 `-32022`,
 *   an unknown method 404 `-32601`, a missing `_meta` field 400 `-32602`.
 *   `server/discover` answers versions, capabilities and `instructions`.
 *   Results carry `resultType: "complete"`; list results and `server/discover`
 *   carry `ttlMs` and `cacheScope: "public"` (the tool list is identical for
 *   every caller; a call without the tool's scope is refused, not hidden).
 * - **2025-03-26 .. 2025-11-25 (legacy).** `initialize` is answered **without
 *   minting a session id**; `notifications/initialized` and every other
 *   notification is `202` with no body; `ping` is `{}`; the following requests
 *   need no handshake and no session header. JSON-RPC errors travel as HTTP
 *   200 (a 4xx would send an old client off to the deprecated SSE transport).
 *   A client-sent JSON-RPC *response* is accepted (`202`) and ignored: this
 *   server never sends requests.
 * - **Never:** a session id (`Mcp-Session-Id` and `Last-Event-ID` are ignored,
 *   none is minted), a stream (every answer is `application/json`), `GET` or
 *   `DELETE` (`405` with `Allow: POST`), batches (below).
 *
 * Limits and validation: POST only, `Content-Type: application/json`, a body
 * cap (default 128 KiB, `413`), strict UTF-8 and JSON, strict JSON-RPC (no
 * unknown members, no `null` id), and an `Origin` allow-list (`403`). With a
 * `toolRateLimiter` each grant also has a call budget (reads and writes
 * separately; a retryable `rate_limited` tool error), spent only by a call that
 * already passed the scope and grant checks.
 *
 * **Scopes.** Every tool declares one required scope (`tools/index.ts` holds
 * the matrix). A `tools/call` whose grant lacks it is answered **before
 * anything else happens to it** (before the grant check, before argument
 * validation, before any provider or job call) with the spec's answer: HTTP
 * `403` and `WWW-Authenticate: Bearer error="insufficient_scope", scope="hq:read
 * <needed>", resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.
 * The challenge always names the baseline `hq:read` next to the missing scope,
 * so a client that re-authorizes for exactly the challenged set keeps read
 * access. The grant must also still be live in the Durable Object's grant
 * index (the admin kill switch is a strongly consistent cut-off for every
 * request, not KV-propagation bound): otherwise `401` `invalid_token`. For
 * `tools/call` that check runs right after the scope check; every other request
 * (`initialize`, `tools/list`, `prompts/*`, `server/discover`, `ping`) runs it
 * before it is answered.
 *
 * **Verified against the published specification (2026-11-27):** the
 * 2026-07-28 Streamable HTTP, versioning, discover, base-protocol (`_meta`,
 * `resultType`, error codes), caching, tools, prompts and authorization pages;
 * the 2025-11-25 transport and lifecycle pages; the 2025-03-26 transport page
 * and the 2025-06-18 changelog.
 * **Not verified (no access to the schema files or a conforming client):** the
 * exact JSON Schema of `DiscoverResult` and `UnsupportedProtocolVersionError`
 * beyond the examples on those pages; the intermediate 2025-06-18 text for
 * header-less requests (the 2025-11-25 page was used); how real clients react
 * to a 403 `insufficient_scope` on a `tools/call` (the spec says SHOULD step up;
 * conformance of Claude, ChatGPT, Cursor and VS Code was not tested).
 *
 * **Deliberate deviation: no batches.** The 2025-03-26 revision required
 * servers to accept JSON-RPC batches (arrays); 2025-06-18 removed them and
 * 2026-07-28 forbids them. This handler refuses every array with `400`
 * `-32600`. A batch can carry many tool calls with mixed scopes through one
 * HTTP exchange, and no known 2025-03-26 client sends one.
 *
 * The handler is a pure function of `(request, context, dependencies)`: the
 * registry is built once from the injected dependencies and nothing is kept
 * between requests.
 */

import type { Actor } from "../cloudflare/actor.js";
import type {
  McpHandlerPort,
  McpRequestContext,
} from "../cloudflare/workspace-port.js";
import { asCliError, CliError } from "../errors.js";
import {
  HEADER_METHOD,
  HEADER_NAME,
  HEADER_PROTOCOL_VERSION,
  LATEST_LEGACY_PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSIONS,
  META_PROTOCOL_VERSION,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSIONS,
  NAME_HEADER_SOURCE,
  RPC_ERROR,
  SUPPORTED_PROTOCOL_VERSIONS,
  classifyMessage,
  decodeNameHeader,
  detectEra,
  isRecord,
  readMeta,
  rpcError,
  statusForRpcError,
  type Era,
  type JsonRpcRequest,
  type RequestId,
  type RequestMeta,
  type RpcErrorBody,
} from "./protocol.js";
import {
  MCP_GUIDE,
  MCP_GUIDE_PROMPT_NAME,
  MCP_INSTRUCTIONS,
} from "./guidance.js";
import { BASELINE_SCOPE, normalizeHqScopes, type HqScope } from "./scopes.js";
import type { RateLimiter } from "./rate-limit.js";
import {
  listTools,
  toolError,
  toolResult,
  type McpToolDefinition,
  type McpToolDependencies,
} from "./tool-registry.js";
import { validateArguments } from "./tool-schema.js";
import { createToolRegistry } from "./tools/index.js";

export const MCP_ENDPOINT_PATH = "/mcp";
export const RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource/mcp";
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024;
/** How long a client may cache `server/discover` and the list results. */
export const LIST_TTL_MS = 5 * 60 * 1000;

export const MCP_SERVER_NAME = "novamira-hq";
export const MCP_SERVER_TITLE = "Novamira HQ";

export type McpToolCallOutcome =
  "ok" | "tool_error" | "denied_scope" | "denied_grant" | "rate_limited";

/** Secret-free observability events. No arguments, no results, no tokens. */
export type McpHandlerEvent =
  | {
      readonly type: "tool_call";
      readonly tool: string;
      readonly scope: HqScope;
      readonly outcome: McpToolCallOutcome;
      /** `CliError.code` of a `tool_error`. */
      readonly errorCode?: string;
      readonly clientId: string;
      readonly grantId: string;
      readonly tid: string;
      readonly oid: string;
    }
  | { readonly type: "internal_error"; readonly errorName: string };

export interface McpHandlerDependencies extends McpToolDependencies {
  /** Reported as `serverInfo.version`. */
  readonly version: string;
  /** The public origin (`https://hq.example.com`): the resource-metadata URL base. */
  readonly publicOrigin: string;
  /**
   * Extra exact origins accepted in `Origin` (the public origin always is). A
   * request with an `Origin` outside the set is `403`; a request without one
   * (every non-browser MCP client) is accepted.
   */
  readonly allowedOrigins?: readonly string[];
  /**
   * The strongly consistent grant check: the grant is in the Durable Object's
   * index and its principal has not been disabled since it was created.
   */
  readonly grants: {
    isGrantActive(actor: Actor): Promise<boolean>;
  };
  /**
   * Run a tool with `actor` as the current actor of the request, so a store
   * that attributes writes to "whoever is acting" (the history journal's
   * channel, the audit log) sees the MCP principal. Defaults to a plain call.
   */
  readonly runAs?: <T>(actor: Actor, run: () => Promise<T>) => Promise<T>;
  readonly onEvent?: (event: McpHandlerEvent) => void;
  /**
   * Per-grant limit on tool calls (`createRateLimiter` with the rules of
   * `DEFAULT_TOOL_LIMITS`: `tool_read` for read-only tools, `tool_write` for
   * everything else, keyed by grant id). A call over the limit is answered as a
   * retryable `rate_limited` tool error. Without one, calls are unlimited.
   */
  readonly toolRateLimiter?: RateLimiter;
  /** Request body cap in bytes. */
  readonly maxBodyBytes?: number;
}

/* -------------------------------------------------------------------------- */
/* Responses                                                                   */
/* -------------------------------------------------------------------------- */

function baseHeaders(extra?: Readonly<Record<string, string>>): Headers {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  for (const [name, value] of Object.entries(extra ?? {})) {
    headers.set(name, value);
  }
  return headers;
}

function jsonResponse(
  status: number,
  body: unknown,
  extra?: Readonly<Record<string, string>>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: baseHeaders(extra),
  });
}

function accepted(): Response {
  return new Response(null, {
    status: 202,
    headers: new Headers({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    }),
  });
}

function rpcFailure(
  era: Era | "unknown",
  id: RequestId | null,
  code: number,
  message: string,
  data?: unknown,
  status?: number,
): Response {
  return jsonResponse(
    status ?? statusForRpcError(era, code),
    rpcError(id, code, message, data),
  );
}

/** A transport-level refusal: a JSON-RPC error object with no `id`, as the spec allows. */
function httpFailure(
  status: number,
  message: string,
  extra?: Readonly<Record<string, string>>,
): Response {
  const body: RpcErrorBody = rpcError(null, RPC_ERROR.invalidRequest, message);
  return jsonResponse(status, body, extra);
}

function success(
  era: Era,
  id: RequestId,
  result: Readonly<Record<string, unknown>>,
  serverInfo: unknown,
): Response {
  if (era === "legacy") {
    return jsonResponse(200, { jsonrpc: "2.0", id, result });
  }
  const existingMeta = isRecord(result._meta) ? result._meta : {};
  return jsonResponse(200, {
    jsonrpc: "2.0",
    id,
    result: {
      resultType: "complete",
      ...result,
      _meta: { ...existingMeta, [META_SERVER_INFO]: serverInfo },
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Origin, body                                                                */
/* -------------------------------------------------------------------------- */

function normalizeOrigin(value: string): string {
  return value.trim().toLowerCase();
}

type BodyRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly response: Response };

async function readBody(request: Request, maxBytes: number): Promise<BodyRead> {
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    /^\d+$/u.test(declared) &&
    Number(declared) > maxBytes
  ) {
    await request.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      response: httpFailure(413, "The request body is too large."),
    };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          response: httpFailure(413, "The request body is too large."),
        };
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      ),
    };
  } catch {
    return {
      ok: false,
      response: rpcFailure(
        "unknown",
        null,
        RPC_ERROR.parse,
        "Parse error: the body is not valid UTF-8.",
      ),
    };
  }
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) {
    return false;
  }
  const mediaType = value.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

/** Lenient `Accept`: only an explicit refusal of JSON is an error. */
function acceptsJson(value: string | null): boolean {
  if (value === null || value.trim() === "") {
    return true;
  }
  return value.split(",").some((part) => {
    const mediaType = part.split(";")[0]?.trim().toLowerCase();
    return (
      mediaType === "application/json" ||
      mediaType === "application/*" ||
      mediaType === "*/*"
    );
  });
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                     */
/* -------------------------------------------------------------------------- */

export function createMcpHandler(
  dependencies: McpHandlerDependencies,
): McpHandlerPort {
  const origin = normalizeOrigin(dependencies.publicOrigin);
  const allowedOrigins = new Set<string>([
    origin,
    ...(dependencies.allowedOrigins ?? []).map(normalizeOrigin),
  ]);
  const maxBodyBytes = dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const resourceMetadataUrl = `${origin}${RESOURCE_METADATA_PATH}`;
  const registry = createToolRegistry(dependencies);
  const tools = new Map<string, McpToolDefinition>(
    registry.map((tool) => [tool.name, tool]),
  );
  const toolEntries = listTools(registry);
  const serverInfo = {
    name: MCP_SERVER_NAME,
    title: MCP_SERVER_TITLE,
    version: dependencies.version,
  };
  const capabilities = {
    tools: { listChanged: false },
    prompts: { listChanged: false },
  };
  const promptEntry = {
    name: MCP_GUIDE_PROMPT_NAME,
    title: "Novamira HQ hosting guide",
    description:
      "How to use the Novamira HQ hosting tools safely: scopes, inventory, plan and apply, jobs.",
  };

  const emit = (event: McpHandlerEvent): void => {
    try {
      dependencies.onEvent?.(event);
    } catch {
      // Observability must never change an answer.
    }
  };

  const challenge = (
    error: "insufficient_scope" | "invalid_token",
    description: string,
    scope?: string,
  ): string =>
    `Bearer error="${error}"${scope === undefined ? "" : `, scope="${scope}"`}, resource_metadata="${resourceMetadataUrl}", error_description="${description}"`;

  const insufficientScope = (tool: McpToolDefinition): Response => {
    const needed = normalizeHqScopes([BASELINE_SCOPE, tool.scope]).join(" ");
    const description = `This tool needs the OAuth scope ${tool.scope}.`;
    return jsonResponse(
      403,
      {
        error: "insufficient_scope",
        error_description: description,
        scope: needed,
      },
      {
        "WWW-Authenticate": challenge(
          "insufficient_scope",
          description,
          needed,
        ),
      },
    );
  };

  const invalidToken = (): Response => {
    const description =
      "The authorization for this connection is no longer valid.";
    return jsonResponse(
      401,
      { error: "invalid_token", error_description: description },
      { "WWW-Authenticate": challenge("invalid_token", description) },
    );
  };

  /* ---- era validation ---------------------------------------------------- */

  function validateModern(
    request: JsonRpcRequest,
    meta: RequestMeta,
    headers: Headers,
  ): Response | undefined {
    const fail = (code: number, message: string, data?: unknown): Response =>
      rpcFailure("modern", request.id, code, message, data);

    const requested = meta.protocolVersion;
    if (requested === undefined) {
      return fail(
        RPC_ERROR.invalidParams,
        `Invalid params: _meta["${META_PROTOCOL_VERSION}"] is required.`,
      );
    }
    if (!(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
      return fail(
        RPC_ERROR.unsupportedProtocolVersion,
        "Unsupported protocol version",
        {
          supported: SUPPORTED_PROTOCOL_VERSIONS,
          requested: requested.slice(0, 64),
        },
      );
    }
    if (meta.clientCapabilities === undefined) {
      return fail(
        RPC_ERROR.invalidParams,
        'Invalid params: _meta["io.modelcontextprotocol/clientCapabilities"] is required.',
      );
    }
    const headerVersion = headers.get(HEADER_PROTOCOL_VERSION);
    if (headerVersion === null) {
      return fail(
        RPC_ERROR.headerMismatch,
        "Header mismatch: the MCP-Protocol-Version header is required.",
      );
    }
    if (headerVersion !== requested) {
      return fail(
        RPC_ERROR.headerMismatch,
        "Header mismatch: MCP-Protocol-Version does not match the request body.",
      );
    }
    const methodHeader = headers.get(HEADER_METHOD);
    if (methodHeader === null) {
      return fail(
        RPC_ERROR.headerMismatch,
        "Header mismatch: the Mcp-Method header is required.",
      );
    }
    if (methodHeader !== request.method) {
      return fail(
        RPC_ERROR.headerMismatch,
        "Header mismatch: Mcp-Method does not match the request body.",
      );
    }
    const source = NAME_HEADER_SOURCE[request.method];
    if (source !== undefined) {
      const raw = headers.get(HEADER_NAME);
      if (raw === null) {
        return fail(
          RPC_ERROR.headerMismatch,
          "Header mismatch: the Mcp-Name header is required.",
        );
      }
      const decoded = decodeNameHeader(raw);
      if (!decoded.ok) {
        return fail(
          RPC_ERROR.headerMismatch,
          "Header mismatch: the Mcp-Name header contains invalid characters.",
        );
      }
      const bodyValue = request.params?.[source];
      if (typeof bodyValue !== "string" || decoded.value !== bodyValue) {
        return fail(
          RPC_ERROR.headerMismatch,
          "Header mismatch: Mcp-Name does not match the request body.",
        );
      }
    }
    return undefined;
  }

  function validateLegacy(
    request: JsonRpcRequest,
    headers: Headers,
  ): Response | undefined {
    const headerVersion = headers.get(HEADER_PROTOCOL_VERSION);
    if (
      headerVersion !== null &&
      !(LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)
    ) {
      // A 2025 revision requires 400 for an unsupported version header.
      return rpcFailure(
        "legacy",
        request.id,
        RPC_ERROR.unsupportedProtocolVersion,
        "Unsupported protocol version",
        {
          supported: SUPPORTED_PROTOCOL_VERSIONS,
          requested: headerVersion.slice(0, 64),
        },
        400,
      );
    }
    return undefined;
  }

  /* ---- methods ----------------------------------------------------------- */

  function initialize(era: Era, request: JsonRpcRequest): Response {
    const requested = request.params?.protocolVersion;
    if (typeof requested !== "string" || requested === "") {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        "Invalid initialize params: protocolVersion is required.",
      );
    }
    for (const field of ["capabilities", "clientInfo"] as const) {
      const value = request.params?.[field];
      if (value !== undefined && !isRecord(value)) {
        return rpcFailure(
          era,
          request.id,
          RPC_ERROR.invalidParams,
          `Invalid initialize params: ${field} must be an object.`,
        );
      }
    }
    const protocolVersion = (
      LEGACY_PROTOCOL_VERSIONS as readonly string[]
    ).includes(requested)
      ? requested
      : LATEST_LEGACY_PROTOCOL_VERSION;
    // No Mcp-Session-Id: the server is stateless by design.
    return success(
      "legacy",
      request.id,
      {
        protocolVersion,
        capabilities,
        serverInfo,
        instructions: MCP_INSTRUCTIONS,
      },
      serverInfo,
    );
  }

  function listResult(
    era: Era,
    request: JsonRpcRequest,
    key: "tools" | "prompts",
    entries: readonly unknown[],
  ): Response {
    const cursor = request.params?.cursor;
    if (cursor !== undefined) {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        "Invalid cursor: this list is not paginated.",
      );
    }
    return success(
      era,
      request.id,
      {
        [key]: entries,
        ...(era === "modern"
          ? { ttlMs: LIST_TTL_MS, cacheScope: "public" }
          : {}),
      },
      serverInfo,
    );
  }

  async function callTool(
    era: Era,
    request: JsonRpcRequest,
    context: McpRequestContext,
  ): Promise<Response> {
    const params = request.params;
    const name = params?.name;
    if (typeof name !== "string" || name === "") {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        "Invalid tools/call params: name must be a string.",
      );
    }
    const argumentsValue = params?.arguments;
    if (argumentsValue !== undefined && !isRecord(argumentsValue)) {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        "Tool arguments must be an object.",
      );
    }
    if (
      params?.inputResponses !== undefined ||
      params?.requestState !== undefined
    ) {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        "Multi round-trip requests are not supported by this server.",
      );
    }
    const tool = tools.get(name);
    if (tool === undefined) {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        `Unknown tool: ${name.slice(0, 64)}.`,
      );
    }

    const { actor } = context;
    const base = {
      type: "tool_call" as const,
      tool: tool.name,
      scope: tool.scope,
      clientId: actor.clientId ?? "",
      grantId: actor.grantId ?? "",
      tid: actor.tid,
      oid: actor.oid,
    };

    // 1. Scope, before anything else: no grant lookup, no validation, no I/O.
    if (!(actor.scopes ?? []).includes(tool.scope)) {
      emit({ ...base, outcome: "denied_scope" });
      return insufficientScope(tool);
    }
    // 2. The grant must still be live (kill switch).
    if (!(await dependencies.grants.isGrantActive(actor))) {
      emit({ ...base, outcome: "denied_grant" });
      return invalidToken();
    }
    // 3. The per-grant call budget.
    const budget = dependencies.toolRateLimiter?.check(
      tool.annotations.readOnlyHint ? "tool_read" : "tool_write",
      actor.grantId ?? "",
    );
    if (budget !== undefined && !budget.allowed) {
      emit({ ...base, outcome: "rate_limited" });
      return success(
        era,
        request.id,
        {
          ...toolError(
            new CliError(
              "rate_limited",
              `Too many tool calls. Wait ${String(budget.retryAfterSeconds)} seconds before calling again.`,
              { retryable: true },
            ),
          ),
        },
        serverInfo,
      );
    }
    // 4. Strict argument validation, then the tool.
    try {
      const args = validateArguments(tool.inputSchema, argumentsValue);
      const toolContext = { actor, signal: context.signal };
      const run = (): Promise<unknown> => tool.run(args, toolContext);
      const value = await (dependencies.runAs === undefined
        ? run()
        : dependencies.runAs(actor, run));
      const result = toolResult(value);
      emit({
        ...base,
        outcome: result.isError === true ? "tool_error" : "ok",
        ...(result.isError === true ? { errorCode: "usage_error" } : {}),
      });
      return success(era, request.id, { ...result }, serverInfo);
    } catch (error) {
      const cliError = asCliError(error);
      emit({ ...base, outcome: "tool_error", errorCode: cliError.code });
      return success(era, request.id, { ...toolError(cliError) }, serverInfo);
    }
  }

  function getPrompt(era: Era, request: JsonRpcRequest): Response {
    const name = request.params?.name;
    if (name !== MCP_GUIDE_PROMPT_NAME) {
      return rpcFailure(
        era,
        request.id,
        RPC_ERROR.invalidParams,
        "Unknown prompt.",
      );
    }
    return success(
      era,
      request.id,
      {
        description: promptEntry.description,
        messages: [
          { role: "user", content: { type: "text", text: MCP_GUIDE } },
        ],
      },
      serverInfo,
    );
  }

  async function dispatch(
    era: Era,
    request: JsonRpcRequest,
    context: McpRequestContext,
  ): Promise<Response> {
    switch (request.method) {
      case "initialize":
        return era === "legacy"
          ? initialize(era, request)
          : rpcFailure(
              era,
              request.id,
              RPC_ERROR.methodNotFound,
              "Method not found",
            );
      case "ping":
        return success(era, request.id, {}, serverInfo);
      case "server/discover":
        return success(
          era,
          request.id,
          {
            supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
            capabilities: { tools: {}, prompts: {} },
            instructions: MCP_INSTRUCTIONS,
            ttlMs: LIST_TTL_MS,
            cacheScope: "public",
          },
          serverInfo,
        );
      case "tools/list":
        return listResult(era, request, "tools", toolEntries);
      case "tools/call":
        return callTool(era, request, context);
      case "prompts/list":
        return listResult(era, request, "prompts", [promptEntry]);
      case "prompts/get":
        return getPrompt(era, request);
      default:
        return rpcFailure(
          era,
          request.id,
          RPC_ERROR.methodNotFound,
          "Method not found",
        );
    }
  }

  async function handle(
    request: Request,
    context: McpRequestContext,
  ): Promise<Response> {
    if (request.method !== "POST") {
      return httpFailure(405, "Method not allowed: use POST.", {
        Allow: "POST",
      });
    }
    const originHeader = request.headers.get("origin");
    if (
      originHeader !== null &&
      !allowedOrigins.has(normalizeOrigin(originHeader))
    ) {
      return httpFailure(403, "The Origin of this request is not allowed.");
    }
    const { actor } = context;
    if (
      actor.channel !== "mcp" ||
      actor.scopes === undefined ||
      actor.clientId === undefined ||
      actor.grantId === undefined
    ) {
      return invalidToken();
    }
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return httpFailure(415, "The request must be application/json.");
    }
    if (!acceptsJson(request.headers.get("accept"))) {
      return httpFailure(406, "The client must accept application/json.");
    }

    const body = await readBody(request, maxBodyBytes);
    if (!body.ok) {
      return body.response;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(body.text);
    } catch {
      return rpcFailure("unknown", null, RPC_ERROR.parse, "Parse error");
    }
    if (Array.isArray(decoded)) {
      return rpcFailure(
        "unknown",
        null,
        RPC_ERROR.invalidRequest,
        "JSON-RPC batches are not supported: send one message per request.",
      );
    }

    const message = classifyMessage(decoded);
    const headerVersion = request.headers.get(HEADER_PROTOCOL_VERSION);
    switch (message.kind) {
      case "invalid":
        return rpcFailure("unknown", message.id, message.code, message.message);
      case "notification":
        return accepted();
      case "response":
        // Legacy clients may answer a server request we never made: ignore.
        // The modern revision forbids a client from sending one.
        return headerVersion !== null &&
          (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(
            headerVersion,
          )
          ? rpcFailure(
              "modern",
              null,
              RPC_ERROR.invalidRequest,
              "Clients must not send JSON-RPC responses.",
            )
          : accepted();
      case "request": {
        const jsonRpc = message.request;
        const meta = readMeta(jsonRpc.params);
        const era = detectEra(jsonRpc.method, meta, headerVersion);
        const refusal =
          era === "modern"
            ? validateModern(jsonRpc, meta, request.headers)
            : validateLegacy(jsonRpc, request.headers);
        if (refusal !== undefined) {
          return refusal;
        }
        // Every request of a dead grant is refused, not only tool calls:
        // `tools/call` runs the same check itself, after its scope check.
        if (
          jsonRpc.method !== "tools/call" &&
          !(await dependencies.grants.isGrantActive(context.actor))
        ) {
          return invalidToken();
        }
        return dispatch(era, jsonRpc, context);
      }
    }
  }

  return {
    async handle(request, context) {
      try {
        return await handle(request, context);
      } catch (error) {
        emit({
          type: "internal_error",
          errorName: error instanceof Error ? error.name : "unknown",
        });
        return rpcFailure(
          "unknown",
          null,
          RPC_ERROR.internal,
          "Internal error",
          undefined,
          500,
        );
      }
    },
  };
}
