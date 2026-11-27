// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { MCP_GUIDE, MCP_INSTRUCTIONS } from "../dist/mcp/guidance.js";
import {
  MODERN,
  ORIGIN,
  actorWith,
  legacyRequest,
  makeHandler,
  modernMeta,
  modernRequest,
  send,
  toolPayload,
} from "./mcp-support.mjs";

const RPC = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  unsupportedVersion: -32022,
};

/* ------------------------------ transport ------------------------------ */

test("only POST is accepted: GET, DELETE, PUT, HEAD and OPTIONS are 405 with Allow: POST", async () => {
  const { handler } = makeHandler();
  for (const method of ["GET", "DELETE", "PUT", "PATCH", "HEAD", "OPTIONS"]) {
    const answer = await send(
      handler,
      new Request(`${ORIGIN}/mcp`, { method }),
    );
    assert.equal(answer.status, 405, method);
    assert.equal(answer.response.headers.get("allow"), "POST", method);
  }
});

test("no session id is ever minted, echoed or required, and no stream is opened", async () => {
  const { handler } = makeHandler();
  const answer = await send(
    handler,
    legacyRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "c", version: "1" },
        },
      },
      { "mcp-session-id": "client-invented", "last-event-id": "7" },
    ),
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.response.headers.get("mcp-session-id"), null);
  assert.match(
    answer.response.headers.get("content-type"),
    /^application\/json/u,
  );
  assert.equal(answer.response.headers.get("cache-control"), "no-store");
  const followUp = await send(
    handler,
    modernRequest("tools/list", {}, { headers: { "mcp-session-id": "x" } }),
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.response.headers.get("mcp-session-id"), null);
});

test("Origin must be allow-listed when present; a missing Origin passes", async () => {
  const { handler } = makeHandler({
    dependencies: { allowedOrigins: ["http://localhost:6274"] },
  });
  const request = (origin) =>
    modernRequest(
      "tools/list",
      {},
      origin === undefined ? {} : { headers: { origin } },
    );
  assert.equal((await send(handler, request(undefined))).status, 200);
  assert.equal((await send(handler, request(ORIGIN))).status, 200);
  assert.equal(
    (await send(handler, request("http://localhost:6274"))).status,
    200,
  );
  for (const bad of [
    "https://evil.example.com",
    "null",
    "http://hq.example.com",
    `${ORIGIN}/`,
  ]) {
    const answer = await send(handler, request(bad));
    assert.equal(answer.status, 403, bad);
    assert.equal(answer.json.error.code, RPC.invalidRequest);
    assert.equal(answer.json.id, null);
  }
});

test("the request must be application/json and must accept it", async () => {
  const { handler } = makeHandler();
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  for (const type of [
    undefined,
    "text/plain",
    "application/x-www-form-urlencoded",
    "application/jsonx",
  ]) {
    const answer = await send(
      handler,
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: type === undefined ? {} : { "content-type": type },
        body,
      }),
    );
    assert.equal(answer.status, 415, String(type));
  }
  const charset = await send(
    handler,
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=utf-8" },
      body,
    }),
  );
  assert.equal(charset.status, 200);
  const refuses = await send(
    handler,
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body,
    }),
  );
  assert.equal(refuses.status, 406);
});

test("an oversized body is 413, declared or streamed", async () => {
  const { handler } = makeHandler({ dependencies: { maxBodyBytes: 256 } });
  const big = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "ping",
    params: { pad: "x".repeat(1024) },
  });
  const declared = await send(
    handler,
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(big.length),
      },
      body: big,
    }),
  );
  assert.equal(declared.status, 413);
  const lying = await send(
    handler,
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "999999",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    }),
  );
  assert.equal(
    lying.status,
    413,
    "a declared length over the cap is refused before reading",
  );
  const stream = new ReadableStream({
    start(controller) {
      const chunk = new TextEncoder().encode("x".repeat(100));
      for (let index = 0; index < 10; index += 1) controller.enqueue(chunk);
      controller.close();
    },
  });
  const streamed = await send(
    handler,
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    }),
  );
  assert.equal(streamed.status, 413);
  const ok = await send(
    handler,
    legacyRequest({ jsonrpc: "2.0", id: 1, method: "ping" }),
  );
  assert.equal(ok.status, 200);
});

/* --------------------------- JSON-RPC validity -------------------------- */

test("malformed JSON and invalid UTF-8 are parse errors; batches are refused", async () => {
  const { handler } = makeHandler();
  for (const raw of ["", "{", "not json", '{"jsonrpc":"2.0",']) {
    const answer = await send(handler, legacyRequest(raw));
    assert.equal(answer.status, 400, JSON.stringify(raw));
    assert.equal(answer.json.error.code, RPC.parse);
    assert.equal(answer.json.id, null);
  }
  const badUtf8 = await send(
    handler,
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]),
    }),
  );
  assert.equal(badUtf8.status, 400);
  assert.equal(badUtf8.json.error.code, RPC.parse);

  const batch = await send(
    handler,
    legacyRequest([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]),
  );
  assert.equal(batch.status, 400);
  assert.equal(batch.json.error.code, RPC.invalidRequest);
  assert.match(batch.json.error.message, /batch/iu);
  const empty = await send(handler, legacyRequest([]));
  assert.equal(empty.status, 400);
});

test("strict JSON-RPC: version, method, id and unknown members are validated", async () => {
  const { handler } = makeHandler();
  const cases = [
    [42, RPC.invalidRequest],
    ["text", RPC.invalidRequest],
    [null, RPC.invalidRequest],
    [{ id: 1, method: "ping" }, RPC.invalidRequest],
    [{ jsonrpc: "1.0", id: 1, method: "ping" }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: 1 }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: 1, method: 7 }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: 1, method: "" }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: 1, method: "tools list" }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: null, method: "ping" }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: 1.5, method: "ping" }, RPC.invalidRequest],
    [{ jsonrpc: "2.0", id: {}, method: "ping" }, RPC.invalidRequest],
    [
      { jsonrpc: "2.0", id: 1, method: "ping", extra: true },
      RPC.invalidRequest,
    ],
    [{ jsonrpc: "2.0", id: 1, method: "ping", params: [] }, RPC.invalidParams],
    [{ jsonrpc: "2.0", id: 1, method: "ping", params: "x" }, RPC.invalidParams],
  ];
  for (const [message, code] of cases) {
    const answer = await send(handler, legacyRequest(JSON.stringify(message)));
    assert.equal(answer.status, 400, JSON.stringify(message));
    assert.equal(answer.json.error.code, code, JSON.stringify(message));
  }
  // String and integer ids are echoed back untouched.
  for (const id of ["abc", 0, 99]) {
    const answer = await send(
      handler,
      legacyRequest({ jsonrpc: "2.0", id, method: "ping" }),
    );
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { jsonrpc: "2.0", id, result: {} });
  }
});

test("notifications are accepted with 202 and no body, in both eras", async () => {
  const { handler } = makeHandler();
  for (const message of [
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    },
    { jsonrpc: "2.0", method: "notifications/whatever-unknown" },
  ]) {
    const legacy = await send(handler, legacyRequest(message));
    assert.equal(legacy.status, 202);
    assert.equal(legacy.text, "");
    const modern = await send(
      handler,
      legacyRequest(message, { "mcp-protocol-version": MODERN }),
    );
    assert.equal(modern.status, 202);
  }
});

test("a client-sent JSON-RPC response is ignored (202) for legacy clients and refused for modern ones", async () => {
  const { handler } = makeHandler();
  const reply = { jsonrpc: "2.0", id: 5, result: {} };
  assert.equal((await send(handler, legacyRequest(reply))).status, 202);
  assert.equal(
    (
      await send(
        handler,
        legacyRequest(reply, { "mcp-protocol-version": "2025-11-25" }),
      )
    ).status,
    202,
  );
  const modern = await send(
    handler,
    legacyRequest(reply, { "mcp-protocol-version": MODERN }),
  );
  assert.equal(modern.status, 400);
  assert.equal(modern.json.error.code, RPC.invalidRequest);
});

/* ------------------------------- modern era ---------------------------- */

test("modern: results carry resultType, serverInfo and cache hints; the tool list is public and deterministic", async () => {
  const { handler } = makeHandler();
  const first = await send(handler, modernRequest("tools/list"));
  const second = await send(
    handler,
    modernRequest("tools/list", {}, { id: 2 }),
  );
  assert.equal(first.status, 200);
  assert.equal(first.json.id, 1);
  const result = first.json.result;
  assert.equal(result.resultType, "complete");
  assert.equal(result.cacheScope, "public");
  assert.ok(Number.isInteger(result.ttlMs) && result.ttlMs >= 0);
  assert.deepEqual(result._meta["io.modelcontextprotocol/serverInfo"], {
    name: "novamira-hq",
    title: "Novamira HQ",
    version: "1.2.3",
  });
  assert.ok(result.tools.length >= 20);
  assert.deepEqual(
    second.json.result.tools.map((tool) => tool.name),
    result.tools.map((tool) => tool.name),
  );
  for (const tool of result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.match(tool.annotations.title, /\S/u);
    assert.match(tool._meta["ai.novamira/requiredScope"], /^hq:/u);
  }
});

test("modern: server/discover answers versions, capabilities and instructions", async () => {
  const { handler } = makeHandler();
  const answer = await send(handler, modernRequest("server/discover"));
  assert.equal(answer.status, 200);
  const result = answer.json.result;
  assert.equal(result.resultType, "complete");
  assert.ok(result.supportedVersions.includes(MODERN));
  assert.ok(result.supportedVersions.includes("2025-11-25"));
  assert.deepEqual(Object.keys(result.capabilities).sort(), [
    "prompts",
    "tools",
  ]);
  assert.equal(result.instructions, MCP_INSTRUCTIONS);
  assert.equal(result.cacheScope, "public");
  assert.ok(result.ttlMs > 0);
  // discover is modern-only: a request without _meta is a malformed modern request.
  const bare = await send(
    handler,
    legacyRequest({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
  );
  assert.equal(bare.status, 400);
  assert.equal(bare.json.error.code, RPC.invalidParams);
});

test("modern: header and body must agree (-32020, HTTP 400)", async () => {
  const { handler } = makeHandler();
  const mismatches = [
    ["missing MCP-Protocol-Version", { dropHeaders: ["mcp-protocol-version"] }],
    [
      "wrong MCP-Protocol-Version",
      { headers: { "mcp-protocol-version": "2025-11-25" } },
    ],
    ["missing Mcp-Method", { dropHeaders: ["mcp-method"] }],
    ["wrong Mcp-Method", { headers: { "mcp-method": "tools/call" } }],
    ["method header case", { headers: { "mcp-method": "TOOLS/LIST" } }],
  ];
  for (const [label, options] of mismatches) {
    const answer = await send(
      handler,
      modernRequest("tools/list", {}, options),
    );
    assert.equal(answer.status, 400, label);
    assert.equal(answer.json.error.code, RPC.headerMismatch, label);
  }
  const name = { name: "hosting_profiles_list", arguments: {} };
  for (const [label, options] of [
    ["missing Mcp-Name", { dropHeaders: ["mcp-name"] }],
    ["wrong Mcp-Name", { headers: { "mcp-name": "hosting_site_get" } }],
    [
      "invalid characters",
      { headers: { "mcp-name": "hosting_profiles_list\u0001" } },
    ],
    ["bad base64 sentinel", { headers: { "mcp-name": "=?base64?***?=" } }],
  ]) {
    const answer = await send(
      handler,
      modernRequest("tools/call", name, options),
    );
    assert.equal(answer.status, 400, label);
    assert.equal(answer.json.error.code, RPC.headerMismatch, label);
  }
  // The base64 sentinel decodes before it is compared.
  const encoded = `=?base64?${Buffer.from("hosting_profiles_list").toString("base64")}?=`;
  const ok = await send(
    handler,
    modernRequest("tools/call", name, { headers: { "mcp-name": encoded } }),
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.json.result.resultType, "complete");
});

test("modern: unsupported version is -32022 with the supported list; missing _meta fields are -32602", async () => {
  const { handler } = makeHandler();
  const unsupported = await send(
    handler,
    modernRequest(
      "tools/list",
      {},
      {
        meta: modernMeta({
          "io.modelcontextprotocol/protocolVersion": "2099-01-01",
        }),
        headers: { "mcp-protocol-version": "2099-01-01" },
      },
    ),
  );
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.error.code, RPC.unsupportedVersion);
  assert.deepEqual(unsupported.json.error.data.requested, "2099-01-01");
  assert.ok(unsupported.json.error.data.supported.includes(MODERN));

  const noCapabilities = await send(
    handler,
    modernRequest(
      "tools/list",
      {},
      {
        meta: { "io.modelcontextprotocol/protocolVersion": MODERN },
      },
    ),
  );
  assert.equal(noCapabilities.status, 400);
  assert.equal(noCapabilities.json.error.code, RPC.invalidParams);

  // The header says modern but the body carries no _meta at all.
  const noMeta = await send(
    handler,
    legacyRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" },
    ),
  );
  assert.equal(noMeta.status, 400);
  assert.equal(noMeta.json.error.code, RPC.invalidParams);
  assert.equal(noMeta.json.id, 3);
});

test("unknown methods are -32601 (404 modern, 200 legacy); unknown tools are -32602", async () => {
  const { handler } = makeHandler();
  for (const method of [
    "resources/list",
    "completion/complete",
    "logging/setLevel",
    "tasks/get",
    "nonsense",
  ]) {
    const modern = await send(handler, modernRequest(method));
    assert.equal(modern.status, 404, method);
    assert.equal(modern.json.error.code, RPC.methodNotFound, method);
    const legacy = await send(
      handler,
      legacyRequest({ jsonrpc: "2.0", id: 1, method }),
    );
    assert.equal(legacy.status, 200, method);
    assert.equal(legacy.json.error.code, RPC.methodNotFound, method);
  }
  // initialize does not exist in the modern era.
  const initialize = await send(
    handler,
    modernRequest("initialize", { protocolVersion: "2025-11-25" }),
  );
  assert.equal(initialize.status, 404);

  const unknownModern = await send(
    handler,
    modernRequest("tools/call", {
      name: "wordpress_post_create",
      arguments: {},
    }),
  );
  assert.equal(unknownModern.status, 400);
  assert.equal(unknownModern.json.error.code, RPC.invalidParams);
  const unknownLegacy = await send(
    handler,
    legacyRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "wordpress_post_create" },
    }),
  );
  assert.equal(unknownLegacy.status, 200);
  assert.equal(unknownLegacy.json.error.code, RPC.invalidParams);
  const noName = await send(
    handler,
    modernRequest(
      "tools/call",
      { arguments: {} },
      { headers: { "mcp-name": "x" } },
    ),
  );
  assert.equal(noName.json.error.code, RPC.headerMismatch);
});

test("tools/call params are validated: name, arguments, multi round-trip fields", async () => {
  const { handler } = makeHandler();
  const call = (params, options) =>
    send(handler, modernRequest("tools/call", params, options));
  assert.equal(
    (await call({ name: "hosting_profiles_list", arguments: [] })).json.error
      .code,
    RPC.invalidParams,
  );
  assert.equal(
    (await call({ name: "hosting_profiles_list", arguments: "x" })).json.error
      .code,
    RPC.invalidParams,
  );
  assert.equal(
    (await call({ name: "hosting_profiles_list", requestState: "abc" })).json
      .error.code,
    RPC.invalidParams,
  );
  assert.equal(
    (await call({ name: "hosting_profiles_list", inputResponses: {} })).json
      .error.code,
    RPC.invalidParams,
  );
});

/* ------------------------------- legacy era ---------------------------- */

test("legacy: initialize negotiates a version, carries instructions and needs no handshake", async () => {
  const { handler } = makeHandler();
  const initialize = (protocolVersion) =>
    send(
      handler,
      legacyRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "c", version: "1" },
        },
      }),
    );
  for (const [requested, answered] of [
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2025-03-26", "2025-03-26"],
    ["1999-01-01", "2025-11-25"],
    [MODERN, "2025-11-25"],
  ]) {
    const answer = await initialize(requested);
    assert.equal(answer.status, 200, requested);
    assert.equal(answer.json.result.protocolVersion, answered, requested);
    assert.equal(answer.json.result.instructions, MCP_INSTRUCTIONS);
    assert.deepEqual(answer.json.result.serverInfo.name, "novamira-hq");
    assert.equal(answer.json.result.resultType, undefined);
    assert.ok("tools" in answer.json.result.capabilities);
  }
  const invalid = await send(
    handler,
    legacyRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { capabilities: {} },
    }),
  );
  assert.equal(invalid.status, 200);
  assert.equal(invalid.json.error.code, RPC.invalidParams);

  // No initialize, no session: tools/list and tools/call just work.
  const list = await send(
    handler,
    legacyRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { "mcp-protocol-version": "2025-06-18" },
    ),
  );
  assert.equal(list.status, 200);
  assert.equal(list.json.result.resultType, undefined);
  assert.equal(list.json.result.ttlMs, undefined);
  assert.ok(list.json.result.tools.length > 0);
  const called = await send(
    handler,
    legacyRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "hosting_profiles_list", arguments: {} },
    }),
  );
  assert.equal(called.status, 200);
  assert.equal(called.json.result.isError, undefined);
  assert.deepEqual(toolPayload(called), [
    { name: "production", provider: "kinsta", companyId: "company-1" },
  ]);
});

test("legacy: an unsupported MCP-Protocol-Version header is 400 with the supported list", async () => {
  const { handler } = makeHandler();
  const answer = await send(
    handler,
    legacyRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { "mcp-protocol-version": "2024-11-05" },
    ),
  );
  assert.equal(answer.status, 400);
  assert.equal(answer.json.error.code, RPC.unsupportedVersion);
  assert.ok(answer.json.error.data.supported.includes("2025-03-26"));
});

/* --------------------------- guidance and prompts ---------------------- */

test("the long guide is exposed as a prompt in both eras", async () => {
  const { handler } = makeHandler();
  const listed = await send(handler, modernRequest("prompts/list"));
  assert.equal(listed.json.result.prompts[0].name, "novamira_hq_guide");
  assert.equal(listed.json.result.cacheScope, "public");
  const got = await send(
    handler,
    modernRequest("prompts/get", { name: "novamira_hq_guide" }),
  );
  assert.equal(got.json.result.messages[0].content.text, MCP_GUIDE);
  const legacy = await send(
    handler,
    legacyRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "novamira_hq_guide" },
    }),
  );
  assert.equal(legacy.json.result.messages[0].role, "user");
  const unknown = await send(
    handler,
    legacyRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "other" },
    }),
  );
  assert.equal(unknown.json.error.code, RPC.invalidParams);
  const paged = await send(
    handler,
    modernRequest("tools/list", { cursor: "abc" }),
  );
  assert.equal(paged.status, 400);
});

/* ------------------------------ authorization -------------------------- */

test("an actor that is not an MCP grant is refused before anything else (401)", async () => {
  const { handler, calls } = makeHandler();
  for (const actor of [
    { ...actorWith(), channel: "dashboard" },
    { ...actorWith(), scopes: undefined },
    { ...actorWith(), grantId: undefined },
  ]) {
    const answer = await send(handler, modernRequest("tools/list"), actor);
    assert.equal(answer.status, 401);
    assert.match(
      answer.response.headers.get("www-authenticate"),
      /error="invalid_token"/u,
    );
  }
  assert.deepEqual(calls, []);
});

test("a grant that is no longer live is 401 invalid_token, for any tool, with no provider call", async () => {
  const { handler, calls, events } = makeHandler({ grantActive: false });
  const answer = await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    }),
  );
  assert.equal(answer.status, 401);
  const challenge = answer.response.headers.get("www-authenticate");
  assert.match(challenge, /^Bearer error="invalid_token"/u);
  assert.match(
    challenge,
    /resource_metadata="https:\/\/hq\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/u,
  );
  assert.equal(answer.json.error, "invalid_token");
  assert.deepEqual(calls, [{ isGrantActive: "grant-0123456789" }]);
  assert.equal(events.at(-1).outcome, "denied_grant");
});

test("a dead grant is refused for every request, not only tool calls", async () => {
  const { handler, calls } = makeHandler({ grantActive: false });
  const requests = [
    modernRequest("tools/list"),
    modernRequest("prompts/list"),
    modernRequest("prompts/get", { name: "novamira_hq_guide" }),
    modernRequest("server/discover"),
    modernRequest("ping"),
    legacyRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    }),
    legacyRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  ];
  for (const request of requests) {
    const answer = await send(handler, request);
    assert.equal(answer.status, 401);
    assert.equal(answer.json.error, "invalid_token");
  }
  assert.equal(calls.length, requests.length);
  // A notification needs no answer and reveals nothing, so it is not checked.
  const notification = await send(
    handler,
    legacyRequest({ jsonrpc: "2.0", method: "notifications/initialized" }),
  );
  assert.equal(notification.status, 202);
});

test("a tool call without its scope is 403 insufficient_scope naming the baseline and the missing scope", async () => {
  const { handler, calls, events } = makeHandler();
  const answer = await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_environment_push_apply",
      arguments: { confirmationId: "x" },
    }),
    actorWith(["hq:read"]),
  );
  assert.equal(answer.status, 403);
  assert.equal(
    answer.response.headers.get("www-authenticate"),
    'Bearer error="insufficient_scope", scope="hq:read hq:push", resource_metadata="https://hq.example.com/.well-known/oauth-protected-resource/mcp", error_description="This tool needs the OAuth scope hq:push."',
  );
  assert.equal(answer.json.error, "insufficient_scope");
  assert.equal(answer.json.scope, "hq:read hq:push");
  assert.deepEqual(calls, [], "no grant lookup, no ops call");
  assert.deepEqual(events.at(-1), {
    type: "tool_call",
    tool: "hosting_environment_push_apply",
    scope: "hq:push",
    outcome: "denied_scope",
    clientId: "https://client.example.com/oauth/client.json",
    grantId: "grant-0123456789",
    tid: "22222222-2222-4222-8222-222222222222",
    oid: "11111111-1111-4111-8111-111111111111",
  });
});

/* ------------------------------ failure handling ----------------------- */

test("an unexpected exception is an opaque 500 and never reaches the caller", async () => {
  const { handler, events } = makeHandler({
    dependencies: {
      grants: {
        isGrantActive: async () => {
          throw new Error("db password hunter2 leaked in message");
        },
      },
    },
  });
  const answer = await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    }),
  );
  assert.equal(answer.status, 500);
  assert.equal(answer.json.error.code, RPC.internal);
  assert.doesNotMatch(answer.text, /hunter2/u);
  assert.deepEqual(events.at(-1), {
    type: "internal_error",
    errorName: "Error",
  });
});

test("an unexpected tool exception becomes a generic tool error, with the secret redacted", async () => {
  const { handler } = makeHandler({
    dependencies: {
      store: {
        listHostingProfiles: async () => {
          throw new Error("boom token=hunter2-secret-value");
        },
        listPushes: async () => [],
      },
    },
  });
  const answer = await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    }),
  );
  assert.equal(answer.status, 200);
  assert.equal(answer.json.result.isError, true);
  assert.equal(toolPayload(answer).code, "internal_error");
  assert.doesNotMatch(answer.text, /hunter2/u);
});

test("the handler keeps no state between requests", async () => {
  const { handler } = makeHandler();
  const first = await send(handler, modernRequest("tools/list"));
  await send(
    handler,
    modernRequest("tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    }),
  );
  const again = await send(handler, modernRequest("tools/list"));
  assert.equal(first.text, again.text);
});
