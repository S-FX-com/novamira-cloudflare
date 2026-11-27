// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The transport-free half of the MCP wire protocol: JSON-RPC envelope
 * validation, protocol versions, the per-request `_meta` fields, the
 * `Mcp-Method` / `Mcp-Name` header rules and the JSON-RPC error vocabulary.
 *
 * Nothing here touches a `Request`, a tool or the network, and nothing here
 * holds state. `src/mcp/handler.ts` composes it with the tool registry.
 *
 * Spec facts this file encodes, each read from the published revision on
 * 2026-11-27 (see the module doc of `handler.ts` for what could not be
 * verified):
 *
 * - 2026-07-28 Streamable HTTP: every request carries `_meta` with
 *   `io.modelcontextprotocol/protocolVersion` and `.../clientCapabilities`
 *   (required) and `.../clientInfo` (optional); `MCP-Protocol-Version` must equal
 *   the body's version; `Mcp-Method` mirrors `method` on every request and
 *   `Mcp-Name` mirrors `params.name` (`tools/call`, `prompts/get`) or
 *   `params.uri` (`resources/read`); a mismatch is HTTP 400 with JSON-RPC
 *   `-32020`; an unsupported version is 400 with `-32022` and
 *   `data: { supported, requested }`; an unknown method is 404 with `-32601`; a
 *   request missing a required `_meta` field is 400 with `-32602`.
 * - Values that are not plain visible ASCII are carried as `=?base64?<b64>?=`.
 * - Earlier revisions (2025-03-26 .. 2025-11-25) open with `initialize`, send
 *   `notifications/initialized` and (2025-06-18 onwards) a
 *   `MCP-Protocol-Version` header; a missing header means 2025-03-26.
 */

export const MODERN_PROTOCOL_VERSIONS = ["2026-07-28"] as const;
export const LEGACY_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
/** Newest first: the order `UnsupportedProtocolVersion` reports them in. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  ...MODERN_PROTOCOL_VERSIONS,
  ...LEGACY_PROTOCOL_VERSIONS,
];
/** What a request without `MCP-Protocol-Version` is treated as. */
export const DEFAULT_LEGACY_PROTOCOL_VERSION = "2025-03-26";
/** What `initialize` answers when the client asked for something we do not speak. */
export const LATEST_LEGACY_PROTOCOL_VERSION = LEGACY_PROTOCOL_VERSIONS[0];

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const META_CLIENT_CAPABILITIES =
  "io.modelcontextprotocol/clientCapabilities";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export const HEADER_PROTOCOL_VERSION = "mcp-protocol-version";
export const HEADER_METHOD = "mcp-method";
export const HEADER_NAME = "mcp-name";

export const RPC_ERROR = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  missingRequiredClientCapability: -32021,
  unsupportedProtocolVersion: -32022,
});

export type RequestId = string | number;
export type Era = "modern" | "legacy";

export interface JsonRpcRequest {
  readonly id: RequestId;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>> | undefined;
}

export interface JsonRpcNotification {
  readonly method: string;
}

export type ClassifiedMessage =
  | { readonly kind: "request"; readonly request: JsonRpcRequest }
  | {
      readonly kind: "notification";
      readonly notification: JsonRpcNotification;
    }
  | { readonly kind: "response" }
  | {
      readonly kind: "invalid";
      /** `-32600` for a bad envelope, `-32602` for a bad `params`. */
      readonly code: number;
      readonly message: string;
      /** The id to echo, when one could be read safely. */
      readonly id: RequestId | null;
    };

const MAX_METHOD_CHARS = 128;
const MAX_ID_CHARS = 256;
const METHOD_PATTERN = /^[A-Za-z0-9_./-]+$/u;
const REQUEST_KEYS: ReadonlySet<string> = new Set([
  "jsonrpc",
  "id",
  "method",
  "params",
]);
const RESPONSE_KEYS: ReadonlySet<string> = new Set([
  "jsonrpc",
  "id",
  "result",
  "error",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readId(value: unknown): RequestId | null | undefined {
  if (typeof value === "string") {
    return value.length <= MAX_ID_CHARS ? value : undefined;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : undefined;
  }
  return value === null ? null : undefined;
}

/**
 * Strict JSON-RPC 2.0 validation of one decoded message.
 *
 * Stricter than the JSON-RPC text on purpose: unknown top-level members are
 * refused, `id` must be a string or a safe integer and never `null` (MCP
 * forbids it), `params` must be an object, and a message that mixes request
 * and response members is invalid. Arrays (batches) never reach this function;
 * the handler refuses them first.
 */
export function classifyMessage(value: unknown): ClassifiedMessage {
  const invalid = (
    code: number,
    message: string,
    id: RequestId | null = null,
  ): ClassifiedMessage => ({ kind: "invalid", code, message, id });

  if (!isRecord(value)) {
    return invalid(RPC_ERROR.invalidRequest, "Invalid Request");
  }
  const idValue = "id" in value ? readId(value.id) : undefined;
  const echo: RequestId | null = idValue ?? null;
  if (value.jsonrpc !== "2.0") {
    return invalid(
      RPC_ERROR.invalidRequest,
      'Invalid Request: "jsonrpc" must be "2.0".',
      echo,
    );
  }

  const isResponse = "result" in value || "error" in value;
  if (isResponse) {
    if ("method" in value || !("id" in value)) {
      return invalid(RPC_ERROR.invalidRequest, "Invalid Request", echo);
    }
    for (const key of Object.keys(value)) {
      if (!RESPONSE_KEYS.has(key)) {
        return invalid(RPC_ERROR.invalidRequest, "Invalid Request", echo);
      }
    }
    return { kind: "response" };
  }

  for (const key of Object.keys(value)) {
    if (!REQUEST_KEYS.has(key)) {
      return invalid(
        RPC_ERROR.invalidRequest,
        "Invalid Request: unknown member.",
        echo,
      );
    }
  }
  const method = value.method;
  if (
    typeof method !== "string" ||
    method === "" ||
    method.length > MAX_METHOD_CHARS ||
    !METHOD_PATTERN.test(method)
  ) {
    return invalid(
      RPC_ERROR.invalidRequest,
      "Invalid Request: method must be a non-empty string.",
      echo,
    );
  }
  let params: Record<string, unknown> | undefined;
  if ("params" in value && value.params !== undefined) {
    if (!isRecord(value.params)) {
      return invalid(
        RPC_ERROR.invalidParams,
        "Invalid params: params must be an object.",
        echo,
      );
    }
    params = value.params;
  }

  if (!("id" in value)) {
    return { kind: "notification", notification: { method } };
  }
  if (idValue === undefined || idValue === null) {
    return invalid(
      RPC_ERROR.invalidRequest,
      "Invalid Request: id must be a string or an integer (never null).",
      null,
    );
  }
  return { kind: "request", request: { id: idValue, method, params } };
}

/* -------------------------------------------------------------------------- */
/* Per-request _meta                                                           */
/* -------------------------------------------------------------------------- */

export interface RequestMeta {
  /** `io.modelcontextprotocol/protocolVersion`, when present as a string. */
  readonly protocolVersion: string | undefined;
  /** `io.modelcontextprotocol/clientCapabilities`, when an object. */
  readonly clientCapabilities: Readonly<Record<string, unknown>> | undefined;
  readonly clientInfo: unknown;
}

export function readMeta(
  params: Readonly<Record<string, unknown>> | undefined,
): RequestMeta {
  const meta = params?._meta;
  if (!isRecord(meta)) {
    return {
      protocolVersion: undefined,
      clientCapabilities: undefined,
      clientInfo: undefined,
    };
  }
  const version = meta[META_PROTOCOL_VERSION];
  const capabilities = meta[META_CLIENT_CAPABILITIES];
  return {
    protocolVersion: typeof version === "string" ? version : undefined,
    clientCapabilities: isRecord(capabilities) ? capabilities : undefined,
    clientInfo: meta[META_CLIENT_INFO],
  };
}

/** Methods that exist only in the modern (per-request `_meta`) era. */
export const MODERN_ONLY_METHODS: ReadonlySet<string> = new Set([
  "server/discover",
]);

/**
 * Which era a request belongs to. A request is modern when its body carries the
 * per-request protocol version, when it calls a modern-only method, or when its
 * `MCP-Protocol-Version` header names a modern revision; everything else
 * (`initialize`, requests under a negotiated 2025 revision, header-less
 * requests) is legacy.
 */
export function detectEra(
  method: string,
  meta: RequestMeta,
  headerVersion: string | null,
): Era {
  if (meta.protocolVersion !== undefined) {
    return "modern";
  }
  if (MODERN_ONLY_METHODS.has(method)) {
    return "modern";
  }
  if (
    headerVersion !== null &&
    (MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)
  ) {
    return "modern";
  }
  return "legacy";
}

/* -------------------------------------------------------------------------- */
/* Request headers                                                             */
/* -------------------------------------------------------------------------- */

export type HeaderDecode =
  { readonly ok: true; readonly value: string } | { readonly ok: false };

const BASE64_SENTINEL = /^=\?base64\?(.*)\?=$/su;
const VISIBLE_ASCII = /^[\x20-\x7e\t]*$/u;
const STRICT_BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

/**
 * Decode a `Mcp-Name` header value: plain visible ASCII is taken as is, the
 * `=?base64?...?=` sentinel is decoded as strict base64 of UTF-8. Anything else
 * (control characters, non-ASCII bytes, a malformed sentinel) is invalid.
 */
export function decodeNameHeader(raw: string): HeaderDecode {
  if (!VISIBLE_ASCII.test(raw)) {
    return { ok: false };
  }
  const match = BASE64_SENTINEL.exec(raw);
  if (match === null) {
    return { ok: true, value: raw };
  }
  const encoded = match[1] ?? "";
  if (encoded === "" || !STRICT_BASE64.test(encoded)) {
    return { ok: false };
  }
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return {
      ok: true,
      value: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    return { ok: false };
  }
}

/** Methods whose `Mcp-Name` header must mirror a body field, and which field. */
export const NAME_HEADER_SOURCE: Readonly<Record<string, "name" | "uri">> =
  Object.freeze({
    "tools/call": "name",
    "prompts/get": "name",
    "resources/read": "uri",
  });

/* -------------------------------------------------------------------------- */
/* Error / result shapes                                                       */
/* -------------------------------------------------------------------------- */

export interface RpcErrorBody {
  readonly jsonrpc: "2.0";
  readonly id: RequestId | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export function rpcError(
  id: RequestId | null,
  code: number,
  message: string,
  data?: unknown,
): RpcErrorBody {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

/**
 * The HTTP status a JSON-RPC error travels under.
 *
 * Modern era (spec): malformed request, bad params, header mismatch, missing
 * capability and unsupported version are 400; an unknown method is 404; an
 * internal error is 500. Legacy era: an error about a well-formed JSON-RPC
 * request is a JSON-RPC answer, so HTTP 200. A 4xx there would make an older
 * client conclude the endpoint is not Streamable HTTP and fall back to the
 * deprecated SSE transport.
 */
export function statusForRpcError(era: Era | "unknown", code: number): number {
  if (era === "legacy") {
    return code === RPC_ERROR.parse || code === RPC_ERROR.invalidRequest
      ? 400
      : 200;
  }
  switch (code) {
    case RPC_ERROR.methodNotFound:
      return 404;
    case RPC_ERROR.internal:
      return 500;
    default:
      return 400;
  }
}
