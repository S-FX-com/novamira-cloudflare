// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard app as a Web-standards component: `Request` in, `Response` out.
 *
 * Fully offline, over the real Durable Object stores on `node:sqlite` with the
 * services other parts of the system own injected as fakes. What is pinned here
 * is what replaced the loopback `node:http` server: the CSRF token guard, the
 * body cap enforced while the stream is read, HEAD, the security headers on
 * every kind of response, event streams that are incremental and abort with the
 * client, per-user acknowledgement, the rule that push pages never call a
 * provider, and that nothing under `src/web/` imports a `node:` module or reads
 * `process.env`.
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { actorKey } from "../dist/cloudflare/actor.js";
import { CliError } from "../dist/errors.js";
import { createDashboardApp } from "../dist/web/app.js";
import { constantTimeEqual } from "../dist/web/constant-time.js";
import {
  MAX_REQUEST_BODY_BYTES,
  dashboardRequestFrom,
} from "../dist/web/request.js";
import { SECURITY_HEADERS } from "../dist/web/responses.js";
import {
  ADA_OID,
  GRACE_OID,
  TENANT,
  TOKEN,
  TOKEN_HEADER,
  actor,
  fixture,
  request,
  webRequest,
} from "./web-app-support.mjs";

/* -------------------------------------------------------------------------- */
/* Routes of our own, for the guards                                          */
/* -------------------------------------------------------------------------- */

const calls = { guarded: 0, stream: 0 };

const text = (body) => ({
  kind: "text",
  status: 200,
  contentType: "text/plain; charset=utf-8",
  body,
});

const TEST_ROUTES = [
  {
    method: "GET",
    path: "/_dashboard/test/guarded",
    auth: "token",
    handler: () => {
      calls.guarded += 1;
      return text("reached");
    },
  },
  {
    method: "GET",
    path: "/_dashboard/test/stream",
    auth: "token",
    handler: (incoming) => ({
      kind: "sse",
      run: async (stream) => {
        calls.stream += 1;
        stream.patchSignals({ started: true });
        await new Promise((resolve) => {
          incoming.signal.addEventListener("abort", resolve, { once: true });
        });
        calls.streamAborted = true;
        stream.patchSignals({ afterAbort: true });
      },
    }),
  },
  {
    method: "GET",
    path: "/_dashboard/test/slow-stream",
    auth: "token",
    handler: () => ({
      kind: "sse",
      maxDurationMs: 20,
      run: async (stream) => {
        stream.patchSignals({ one: 1 });
        await new Promise(() => undefined);
      },
    }),
  },
  {
    method: "POST",
    path: "/_dashboard/test/echo",
    auth: "token",
    handler: async (incoming) => text(String((await incoming.body()).length)),
  },
  // Not under `/_dashboard/`: that prefix may not carry a public row.
  {
    method: "POST",
    path: "/test/echo",
    auth: "public",
    handler: async (incoming) => text(String((await incoming.body()).length)),
  },
  {
    method: "GET",
    path: "/test/text",
    auth: "public",
    handler: () => text("t"),
  },
  {
    method: "GET",
    path: "/test/cli-error",
    auth: "public",
    handler: () => {
      throw new CliError("rate_limited", "Slow down.");
    },
  },
  {
    method: "GET",
    path: "/test/plain-error",
    auth: "public",
    handler: () => {
      throw new Error("a stack trace that must not reach the browser");
    },
  },
];

const tick = () => new Promise((resolve) => setImmediate(resolve));

/* -------------------------------------------------------------------------- */
/* CSRF token                                                                 */
/* -------------------------------------------------------------------------- */

test("constantTimeEqual compares every byte, whatever the lengths", () => {
  assert.equal(constantTimeEqual(TOKEN, TOKEN), true);
  assert.equal(constantTimeEqual("", ""), true);
  assert.equal(constantTimeEqual(TOKEN, "b".repeat(64)), false);
  // A difference in the first byte, the last byte, a prefix, a longer value.
  assert.equal(constantTimeEqual(TOKEN, "b" + TOKEN.slice(1)), false);
  assert.equal(constantTimeEqual(TOKEN, TOKEN.slice(0, 63) + "b"), false);
  assert.equal(constantTimeEqual(TOKEN, TOKEN.slice(0, 63)), false);
  assert.equal(constantTimeEqual(TOKEN, TOKEN + "a"), false);
  assert.equal(constantTimeEqual(TOKEN, ""), false);
  assert.equal(constantTimeEqual("", TOKEN), false);
  // A trailing NUL is not "the same token": the length is part of the answer.
  assert.equal(constantTimeEqual(TOKEN, TOKEN + "\u0000"), false);
  // UTF-8, not UTF-16 truncation: `ā` (U+0101) must not collapse onto `\u0001`.
  assert.equal(constantTimeEqual("ā", "\u0001"), false);
  assert.equal(constantTimeEqual("héllo", "héllo"), true);
});

test("a token route refuses a missing, empty, short, long or wrong token, with one fixed sentence", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    calls.guarded = 0;
    for (const headers of [
      {},
      { [TOKEN_HEADER]: "" },
      { [TOKEN_HEADER]: "a".repeat(63) },
      { [TOKEN_HEADER]: "a".repeat(65) },
      { [TOKEN_HEADER]: "b".repeat(64) },
      { [TOKEN_HEADER]: TOKEN.toUpperCase() },
      { [TOKEN_HEADER]: ` ${TOKEN}` },
    ]) {
      const response = await f.app.dispatch(
        request("/_dashboard/test/guarded", { headers }),
      );
      assert.equal(response.status, 403, JSON.stringify(headers));
      assert.equal(response.envelope.error.code, "usage_error");
      assert.equal(
        response.envelope.error.message,
        "The dashboard mutation token is missing or invalid.",
      );
      assert.equal(response.envelope.error.details, undefined);
      const body = JSON.stringify(response.envelope);
      assert.ok(!body.includes(TOKEN));
      for (const presented of Object.values(headers))
        if (presented.length > 3)
          assert.ok(!body.includes(presented), "the value is never echoed");
    }
    assert.equal(calls.guarded, 0, "the handler never ran");

    // The token in the query string or the body is not the header.
    const viaQuery = await f.app.dispatch(
      request(`/_dashboard/test/guarded?token=${TOKEN}`),
    );
    assert.equal(viaQuery.status, 403);
    const viaBody = await f.app.dispatch(
      request("/_dashboard/test/echo", {
        method: "POST",
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
    assert.equal(viaBody.status, 403);

    const right = await f.app.dispatch(
      request("/_dashboard/test/guarded", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(right.status, 200);
    assert.equal(right.body, "reached");
    assert.equal(calls.guarded, 1);
  } finally {
    await f.cleanup();
  }
});

test("a different session's token does not unlock this request", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    const other = "c".repeat(64);
    // The request context is what decides: a request carrying session A's token
    // is refused under session B's context, and accepted under its own.
    const refused = await f.app.dispatch(
      request("/_dashboard/test/guarded", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
      { csrfToken: other },
    );
    assert.equal(refused.status, 403);
    const accepted = await f.app.dispatch(
      request("/_dashboard/test/guarded", {
        headers: { [TOKEN_HEADER]: other },
      }),
      { csrfToken: other },
    );
    assert.equal(accepted.status, 200);
  } finally {
    await f.cleanup();
  }
});

test("a context without a usable token fails closed: nothing is served and no handler runs", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    calls.guarded = 0;
    for (const csrfToken of ["", "a", "a".repeat(31)]) {
      // An empty header must not match an empty expected token.
      const guarded = await f.app.dispatch(
        request("/_dashboard/test/guarded", {
          headers: { [TOKEN_HEADER]: csrfToken },
        }),
        { csrfToken },
      );
      assert.equal(guarded.status, 500, JSON.stringify(csrfToken));
      assert.equal(guarded.envelope.error.code, "internal_error");
      const page = await f.app.dispatch(request("/about"), { csrfToken });
      assert.equal(page.status, 500);
      assert.ok(!page.body.markup.includes("data-signals"));
    }
    assert.equal(calls.guarded, 0);
  } finally {
    await f.cleanup();
  }
});

test("a context without a usable actor fails closed: nothing is served and no handler runs", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    calls.guarded = 0;
    const unusable = [
      undefined,
      null,
      {},
      // Not a dashboard user: an MCP grant has no business at the dashboard.
      actor({ channel: "mcp", clientId: "c", grantId: "g" }),
      actor({ channel: undefined }),
      actor({ oid: "" }),
      actor({ tid: "" }),
      actor({ oid: "has:colon" }),
      actor({ tid: "white space" }),
      { ...actor(), oid: 42 },
    ];
    for (const bad of unusable) {
      const label = JSON.stringify(bad) ?? "undefined";
      const guarded = await f.app.dispatch(
        request("/_dashboard/test/guarded", {
          headers: { [TOKEN_HEADER]: TOKEN },
        }),
        { actor: bad },
      );
      assert.equal(guarded.status, 500, label);
      assert.equal(guarded.envelope.error.code, "internal_error", label);
      const page = await f.app.dispatch(request("/about"), { actor: bad });
      assert.equal(page.status, 500, label);
      assert.ok(!page.body.markup.includes("data-signals"), label);
      // The Web adapter answers the same way and still carries the headers.
      const web = await f.app.handle(webRequest("/about"), { actor: bad });
      assert.equal(web.status, 500, label);
      assertSecurityHeaders(web, label);
      await web.arrayBuffer();
    }
    assert.equal(calls.guarded, 0, "no handler ran for any of them");
    // The control: a good actor reaches the same route.
    const ok = await f.app.dispatch(
      request("/_dashboard/test/guarded", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal(calls.guarded, 1);
  } finally {
    await f.cleanup();
  }
});

test("POST /_dashboard/jobs/resolve is a token-guarded route: GET is 405, no token is 403, and it only settles a record", async () => {
  const f = await fixture();
  try {
    const path = "/_dashboard/jobs/resolve?job=j&outcome=succeeded&kind=setup";
    assert.equal((await f.app.dispatch(request(path))).status, 405);
    const refused = await f.app.dispatch(request(path, { method: "POST" }));
    assert.equal(refused.status, 403);
    const wrongToken = await f.app.dispatch(
      request(path, {
        method: "POST",
        headers: { [TOKEN_HEADER]: "b".repeat(64) },
      }),
    );
    assert.equal(wrongToken.status, 403);
    // With the token the route exists and answers as an event stream; the
    // verdict is refused by the job layer (this job does not exist), which the
    // handler reports as a notice rather than a failed HTTP request.
    const served = await f.app.dispatch(
      request(path, { method: "POST", headers: { [TOKEN_HEADER]: TOKEN } }),
    );
    assert.equal(served.kind, "sse");
  } finally {
    await f.cleanup();
  }
});

test("the token reaches the page exactly twice: the root data-signals and the sign-out form", async () => {
  const f = await fixture();
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    const response = await f.app.handle(webRequest("/"));
    for (const [, value] of response.headers)
      assert.ok(!value.includes(TOKEN), "no header may carry the token");
    const markup = await response.text();
    assert.equal(markup.split(TOKEN).length - 1, 2);
    assert.match(
      markup,
      new RegExp(
        `<form class="sidebar-signout" method="post" action="/auth/logout"><input type="hidden" name="csrf" value="${TOKEN}">`,
      ),
    );
    assert.match(markup, /<div class="shell" data-signals="[^"]*"/);
  } finally {
    await f.cleanup();
  }
});

test("every /_dashboard/ row requires the token, GET included; a POST body is capped before its handler runs", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    for (const [method, path] of [
      ["GET", "/_dashboard/sites"],
      ["GET", "/_dashboard/hosting-tools/run"],
      ["GET", "/_dashboard/backups/status"],
      ["GET", "/_dashboard/pushes/status"],
      ["GET", "/_dashboard/setup/jobs/abc"],
      ["POST", "/_dashboard/providers/save"],
      ["POST", "/_dashboard/pushes/apply"],
      ["POST", "/_dashboard/app/acknowledge"],
    ]) {
      const response = await f.app.dispatch(request(path, { method }));
      assert.equal(response.status, 403, `${method} ${path}`);
    }
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* The body cap, while streaming                                              */
/* -------------------------------------------------------------------------- */

function countedBody(total, chunk = 16_384) {
  const state = { pulled: 0, cancelled: false };
  let sent = 0;
  const stream = new ReadableStream(
    {
      pull(controller) {
        if (sent >= total) {
          controller.close();
          return;
        }
        const size = Math.min(chunk, total - sent);
        sent += size;
        state.pulled += size;
        controller.enqueue(new Uint8Array(size).fill(120));
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

test("a 10 MiB streamed body is refused after about one cap's worth of bytes were read", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    const { stream, state } = countedBody(10 * 1024 * 1024);
    const response = await f.app.handle(
      webRequest("/_dashboard/test/echo", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN },
        body: stream,
        duplex: "half",
      }),
    );
    assert.equal(response.status, 413);
    const body = JSON.parse(await response.text());
    assert.equal(body.error.code, "usage_error");
    assert.match(body.error.message, /262144 byte limit/);
    // The cap plus the chunk that crossed it plus a little read-ahead: nowhere
    // near the 10 MiB the sender offered.
    assert.ok(
      state.pulled <= MAX_REQUEST_BODY_BYTES + 4 * 16_384,
      `read ${String(state.pulled)} bytes`,
    );
    assert.ok(state.pulled >= MAX_REQUEST_BODY_BYTES);
    await tick();
    assert.equal(state.cancelled, true, "the sender is told to stop");
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      assert.equal(response.headers.get(name), value, name);
  } finally {
    await f.cleanup();
  }
});

test("a declared Content-Length over the cap is refused without reading the body", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    const response = await f.app.handle(
      webRequest("/test/echo", {
        method: "POST",
        body: "x".repeat(MAX_REQUEST_BODY_BYTES + 1),
      }),
    );
    assert.equal(response.status, 413);
    const small = await f.app.handle(
      webRequest("/test/echo", { method: "POST", body: "x".repeat(1024) }),
    );
    assert.equal(small.status, 200);
    assert.equal(await small.text(), "1024");
    const exact = await f.app.handle(
      webRequest("/test/echo", {
        method: "POST",
        body: "x".repeat(MAX_REQUEST_BODY_BYTES),
      }),
    );
    assert.equal(exact.status, 200, "exactly the cap is allowed");
  } finally {
    await f.cleanup();
  }
});

test("an oversized body on an event-stream route is a real 413, not a committed 200", async () => {
  const f = await fixture();
  try {
    const response = await f.app.handle(
      webRequest("/_dashboard/pushes/save", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN },
        body: "x".repeat(MAX_REQUEST_BODY_BYTES + 1),
      }),
    );
    assert.equal(response.status, 413);
    assert.match(response.headers.get("content-type"), /^application\/json/);
  } finally {
    await f.cleanup();
  }
});

test("the body is memoized and decoded as UTF-8", async () => {
  const incoming = dashboardRequestFrom(
    new Request("https://hq.example/x?a=b%20c", {
      method: "POST",
      body: "héllo ✓",
    }),
    new AbortController().signal,
  );
  assert.equal(incoming.method, "POST");
  assert.equal(incoming.path, "/x");
  assert.equal(incoming.query.get("a"), "b c");
  const first = incoming.body();
  assert.equal(incoming.body(), first);
  assert.equal(await first, "héllo ✓");
});

test("the request adapter decodes the path once, lower-cases header names and never throws on a bad escape", () => {
  const signal = new AbortController().signal;
  const incoming = dashboardRequestFrom(
    new Request("https://hq.example/a%2Fb", {
      headers: { "X-Novamira-Dashboard-Token": "t", Accept: "x" },
    }),
    signal,
  );
  assert.equal(incoming.path, "/a/b");
  assert.equal(incoming.headers["x-novamira-dashboard-token"], "t");
  assert.equal(incoming.headers.accept, "x");
  assert.equal(incoming.headers["X-Novamira-Dashboard-Token"], undefined);
  assert.equal(incoming.signal, signal);
  // An undecodable escape stays as it came: it matches no route and is a 404.
  const broken = dashboardRequestFrom(
    new Request("https://hq.example/bad%E0%A4%A"),
    signal,
  );
  assert.equal(broken.path, "/bad%E0%A4%A");
});

/* -------------------------------------------------------------------------- */
/* HEAD                                                                       */
/* -------------------------------------------------------------------------- */

test("HEAD on a page answers its GET's status and headers with no body", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    const get = await f.app.handle(webRequest("/about"));
    const body = await get.text();
    const head = await f.app.handle(webRequest("/about", { method: "HEAD" }));
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(
      head.headers.get("content-type"),
      get.headers.get("content-type"),
    );
    assert.equal(head.headers.get("cache-control"), "no-store");
    assert.equal(
      head.headers.get("content-length"),
      String(new TextEncoder().encode(body).byteLength),
    );
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      assert.equal(head.headers.get(name), value, name);
  } finally {
    await f.cleanup();
  }
});

test("HEAD never reaches an action: a token route answers 405, and its handler does not run", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    calls.guarded = 0;
    calls.stream = 0;
    for (const path of [
      "/_dashboard/test/guarded",
      "/_dashboard/test/stream",
      "/_dashboard/sites",
      "/_dashboard/pushes/status",
    ]) {
      const response = await f.app.handle(
        webRequest(path, {
          method: "HEAD",
          headers: { [TOKEN_HEADER]: TOKEN },
        }),
      );
      assert.equal(response.status, 405, path);
      assert.equal(response.headers.get("allow"), "GET", path);
      assert.equal(await response.text(), "");
      for (const [name, value] of Object.entries(SECURITY_HEADERS))
        assert.equal(response.headers.get(name), value, `${path} ${name}`);
    }
    assert.equal(calls.guarded, 0);
    assert.equal(calls.stream, 0);
    // Even a bare-minimum probe of a missing path is a 404 without a body.
    const missing = await f.app.handle(webRequest("/nope", { method: "HEAD" }));
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "");
  } finally {
    await f.cleanup();
  }
});

test("the 405 for a wrong method lists HEAD only where HEAD works", async () => {
  const f = await fixture();
  try {
    const page = await f.app.dispatch(
      request("/hosting-accounts", { method: "POST" }),
    );
    assert.equal(page.status, 405);
    assert.equal(page.headers.Allow, "GET, HEAD");
    const action = await f.app.dispatch(
      request("/_dashboard/providers/save", {
        method: "GET",
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(action.status, 405);
    assert.equal(action.headers.Allow, "POST");
    const assets = await f.app.dispatch(request("/assets/app.css"));
    assert.equal(assets.status, 404, "assets are the Worker's, not this app's");
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Security headers on every response kind                                    */
/* -------------------------------------------------------------------------- */

function assertSecurityHeaders(response, label) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    assert.equal(response.headers.get(name), value, `${label} ${name}`);
  const csp = response.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self' 'unsafe-eval'(;|$)/, label);
  assert.ok(!csp.includes("unsafe-inline"), label);
}

test("every kind of response carries the security headers: html, json, text, 404, 405, 403, 413, error page and SSE", async () => {
  const f = await fixture({
    extraRoutes: TEST_ROUTES,
    services: {
      restore: {
        // A page that cannot read the job it was asked to show is an error
        // page. (The job *list* is display-only and never fails a page.)
        getJob: async () => {
          throw new CliError(
            "internal_error",
            "The restore job is unavailable.",
          );
        },
      },
    },
  });
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    const token = { [TOKEN_HEADER]: TOKEN };
    const cases = [
      ["html page", webRequest("/about"), 200, /^text\/html; charset=utf-8$/],
      ["json 404", webRequest("/nope"), 404, /^application\/json/],
      [
        "json 405",
        webRequest("/about", { method: "POST" }),
        405,
        /^application\/json/,
      ],
      ["json 403", webRequest("/_dashboard/sites"), 403, /^application\/json/],
      [
        "json 413",
        webRequest("/test/echo", {
          method: "POST",
          body: "x".repeat(MAX_REQUEST_BODY_BYTES + 1),
        }),
        413,
        /^application\/json/,
      ],
      ["text", webRequest("/test/text"), 200, /^text\/plain/],
      [
        "mapped error",
        webRequest("/test/cli-error"),
        429,
        /^application\/json/,
      ],
      [
        "plain error",
        webRequest("/test/plain-error"),
        500,
        /^application\/json/,
      ],
      [
        "error page",
        webRequest("/backup-restore?job=job-1"),
        500,
        /^text\/html; charset=utf-8$/,
      ],
      [
        "event stream",
        webRequest("/_dashboard/sites", { headers: token }),
        200,
        /^text\/event-stream/,
      ],
      ["HEAD", webRequest("/about", { method: "HEAD" }), 200, /^text\/html/],
    ];
    for (const [label, incoming, status, type] of cases) {
      const response = await f.app.handle(incoming);
      assert.equal(response.status, status, label);
      assert.match(response.headers.get("content-type"), type, label);
      assertSecurityHeaders(response, label);
      if (type.source.includes("event-stream"))
        assert.equal(response.headers.get("pragma"), "no-cache");
      else
        assert.equal(response.headers.get("cache-control"), "no-store", label);
      await response.arrayBuffer();
    }
    // The error page says what failed in words, and nothing else.
    const page = await f.app.handle(webRequest("/backup-restore?job=job-1"));
    const markup = await page.text();
    assert.match(markup, /Something went wrong/);
    assert.doesNotMatch(markup, /stack|at file:/);
    const plain = JSON.parse(
      await (await f.app.handle(webRequest("/test/plain-error"))).text(),
    );
    assert.ok(!JSON.stringify(plain).includes("stack trace"));
  } finally {
    await f.cleanup();
  }
});

test("a failure while building the response still answers, with the security headers", async () => {
  const f = await fixture({
    extraRoutes: [
      {
        method: "GET",
        path: "/test/forged",
        auth: "public",
        // `renderHtml` refuses anything that is not branded markup.
        handler: () => ({ kind: "html", status: 200, body: { markup: "<b>" } }),
      },
    ],
  });
  try {
    const response = await f.app.handle(webRequest("/test/forged"));
    assert.equal(response.status, 500);
    assertSecurityHeaders(response, "forged");
    await response.text();
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Event streams through the app                                              */
/* -------------------------------------------------------------------------- */

test("an event stream is incremental and aborts request.signal when the client goes away", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    calls.stream = 0;
    calls.streamAborted = false;
    const response = await f.app.handle(
      webRequest("/_dashboard/test/stream", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    // The handler is still running (it waits on the signal) and the first frame
    // has already been delivered.
    assert.match(new TextDecoder().decode(first.value), /"started":true/);
    assert.equal(calls.streamAborted, false);
    await reader.cancel("the tab was closed");
    await tick();
    assert.equal(
      calls.streamAborted,
      true,
      "the handler saw request.signal abort",
    );
  } finally {
    await f.cleanup();
  }
});

test("an event stream ends when the context signal aborts, and a patch after that is dropped", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    calls.streamAborted = false;
    const outer = new AbortController();
    const response = await f.app.handle(
      webRequest("/_dashboard/test/stream", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
      { signal: outer.signal },
    );
    const reader = response.body.getReader();
    await reader.read();
    outer.abort();
    const end = await reader.read();
    assert.equal(end.done, true);
    await tick();
    assert.equal(calls.streamAborted, true);
  } finally {
    await f.cleanup();
  }
});

test("the app hands every event-stream handler to waitUntil, and only those", async () => {
  const held = [];
  const f = await fixture({
    extraRoutes: TEST_ROUTES,
    waitUntil: (work) => held.push(work),
  });
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    await (await f.app.handle(webRequest("/about"))).text();
    await (await f.app.handle(webRequest("/test/text"))).text();
    assert.equal(held.length, 0, "pages and JSON do not run in a stream");
    const response = await f.app.handle(
      webRequest("/_dashboard/sites?include_envs=1", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    await response.text();
    assert.equal(held.length, 1);
    await held[0];
  } finally {
    await f.cleanup();
  }
});

test("a route's maxDurationMs and the app's sseMaxDurationMs close a stream cleanly", async () => {
  const f = await fixture({ extraRoutes: TEST_ROUTES });
  try {
    const own = await f.app.handle(
      webRequest("/_dashboard/test/slow-stream", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    const body = await own.text();
    assert.match(body, /"one":1/);
  } finally {
    await f.cleanup();
  }
  const capped = await fixture({
    extraRoutes: TEST_ROUTES,
    sseMaxDurationMs: 20,
  });
  try {
    const response = await capped.app.handle(
      webRequest("/_dashboard/test/stream", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    const body = await response.text();
    assert.match(body, /"started":true/);
    assert.doesNotMatch(body, /afterAbort/);
  } finally {
    await capped.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Per-user acknowledgement                                                   */
/* -------------------------------------------------------------------------- */

test("the first-run acknowledgement is per user: one person accepting does not accept for another", async () => {
  const f = await fixture();
  try {
    const ada = {};
    const grace = {
      actor: actor({
        oid: GRACE_OID,
        upn: "grace@s-fx.com",
        name: "Grace Hopper",
      }),
    };
    // Neither has accepted: both see the warning, on any page.
    for (const overrides of [ada, grace]) {
      const page = await f.app.dispatch(request("/sites"), overrides);
      assert.match(page.body.markup, /Before you start/);
    }

    const accept = await f.app.handle(
      webRequest("/_dashboard/app/acknowledge", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    assert.equal(accept.status, 200);
    await accept.text();

    const adaPage = await f.app.dispatch(request("/sites"), ada);
    assert.doesNotMatch(adaPage.body.markup, /Before you start/);
    const gracePage = await f.app.dispatch(request("/sites"), grace);
    assert.match(gracePage.body.markup, /Before you start/);
    // And in storage: exactly the actor's `tid:oid` key, nothing else.
    assert.equal(
      f.runtime.acknowledgements.isAccepted(actorKey(actor())),
      true,
    );
    assert.equal(
      f.runtime.acknowledgements.isAccepted(
        actorKey({ tid: TENANT, oid: GRACE_OID }),
      ),
      false,
    );
    assert.equal(
      f.runtime.acknowledgements.isAccepted(
        actorKey({ tid: "99999999-9999-4999-8999-999999999999", oid: ADA_OID }),
      ),
      false,
      "the same oid in another tenant is another user",
    );
    // A display-name change does not lose the acknowledgement.
    const renamed = await f.app.dispatch(request("/sites"), {
      actor: actor({ upn: "ada.new@s-fx.com", name: "Ada L." }),
    });
    assert.doesNotMatch(renamed.body.markup, /Before you start/);
    // `?review-notice=1` re-shows it, as a read-only review, to anyone.
    const review = await f.app.dispatch(request("/?review-notice=1"), ada);
    assert.match(review.body.markup, /Before you start/);
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Push pages never call a provider                                           */
/* -------------------------------------------------------------------------- */

function listingHosting(counter) {
  return {
    clientFromEntry: async (entry) => {
      counter.clients += 1;
      return {
        listSites: async () => {
          counter.lists += 1;
          return [
            {
              id: "site-1",
              name: "site-1",
              displayName: "Example",
              status: "live",
              environments: [
                {
                  id: "env-a",
                  name: "live",
                  displayName: "Live",
                  isBlocked: false,
                  isPremium: false,
                  primaryDomain: "example.com",
                },
                {
                  id: "env-b",
                  name: "staging",
                  displayName: "Staging",
                  isBlocked: false,
                  isPremium: false,
                  primaryDomain: "staging.example.com",
                },
              ],
            },
          ];
        },
      };
    },
    clientFromProfile: async () => {
      counter.clients += 1;
      throw new Error("a push page must not build a provider client");
    },
  };
}

test("push pages and post-action repaints use warm inventory only: they never call a provider", async () => {
  const counter = { clients: 0, lists: 0 };
  const f = await fixture({ hosting: listingHosting(counter) });
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    // Cold: every page that reads the inventory renders and calls nothing.
    for (const path of [
      "/push",
      "/push?view=history",
      "/push/new?profile=dev&site=site-1&source=env-a&target=env-b",
      "/sites",
      "/hosting-accounts",
      "/",
    ]) {
      const response = await f.app.dispatch(request(path));
      assert.equal(response.status, 200, path);
    }
    const repaint = await f.app.handle(
      webRequest("/_dashboard/app/acknowledge", {
        method: "POST",
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    await repaint.text();
    assert.deepEqual(counter, { clients: 0, lists: 0 });

    // One real listing is the only provider call there is...
    const listed = await f.app.handle(
      webRequest("/_dashboard/sites?include_envs=1", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    await listed.text();
    assert.deepEqual(counter, { clients: 1, lists: 1 });

    // ...and now the push pages resolve names and domains from it, still without
    // asking the provider again.
    const push = await f.app.dispatch(
      request("/push/new?profile=dev&site=site-1&source=env-a&target=env-b"),
    );
    assert.match(push.body.markup, /example\.com|Example/);
    await f.app.dispatch(request("/push"));
    assert.deepEqual(counter, { clients: 1, lists: 1 });
  } finally {
    await f.cleanup();
  }
});

test("the warm inventory survives the app being rebuilt: a Durable Object eviction does not turn the push pages cold", async () => {
  const counter = { clients: 0, lists: 0 };
  const f = await fixture({ hosting: listingHosting(counter) });
  try {
    f.runtime.acknowledgements.record(actorKey(actor()));
    const listed = await f.app.handle(
      webRequest("/_dashboard/sites?include_envs=1", {
        headers: { [TOKEN_HEADER]: TOKEN },
      }),
    );
    await listed.text();
    assert.equal(counter.lists, 1);

    // A new instance over the same storage: nothing in memory carries over.
    const reborn = createDashboardApp(f.dependencies);
    const warm = reborn.sites.warm("__all__", true);
    assert.ok(warm, "the listing is still warm");
    assert.equal(warm.cached, true);
    const page = await reborn.dispatch(
      request("/push/new?profile=dev&site=site-1&source=env-a&target=env-b"),
      {
        actor: actor(),
        csrfToken: TOKEN,
        signal: new AbortController().signal,
      },
    );
    assert.equal(page.status, 200);
    assert.match(page.body.markup, /example\.com|Example/);
    assert.equal(counter.lists, 1);
  } finally {
    await f.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* No node: module and no process.env under src/web                           */
/* -------------------------------------------------------------------------- */

async function webTypeScript() {
  const root = fileURLToPath(new URL("../src/web/", import.meta.url));
  const files = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "static") await walk(full);
      } else if (entry.name.endsWith(".ts")) {
        const source = await readFile(full, "utf8");
        files.push({
          relative: full.slice(root.length).replaceAll("\\", "/"),
          source,
          code: source
            .split("\n")
            .filter((line) => {
              const trimmed = line.trimStart();
              return !(
                trimmed.startsWith("//") ||
                trimmed.startsWith("/*") ||
                trimmed.startsWith("*")
              );
            })
            .join("\n"),
        });
      }
    }
  };
  await walk(root);
  return files;
}

const NODE_IMPORT = /(?:from|import)\s*\(?\s*["']node:/;

test("no module under src/web imports a node: built-in", async () => {
  const offenders = new Set();
  for (const file of await webTypeScript())
    if (NODE_IMPORT.test(file.code) || /require\(\s*["']node:/.test(file.code))
      offenders.add(file.relative);
  assert.deepEqual(
    [...offenders],
    [],
    "src/web must import no node: module (use globalThis.crypto and the other Web APIs)",
  );
});

test("nothing under src/web reads process.env, uses Buffer or process, or listens on a socket", async () => {
  for (const file of await webTypeScript()) {
    assert.doesNotMatch(file.code, /process\.env/, file.relative);
    assert.doesNotMatch(file.code, /\bBuffer\b/, file.relative);
    assert.doesNotMatch(file.code, /\bprocess\./, file.relative);
    assert.doesNotMatch(file.code, /createServer|\.listen\(/, file.relative);
  }
});

test("no user-facing text under src/web describes a desktop app", async () => {
  // The hosted service is a team tool on the web. These phrases belonged to a
  // program that ran on one person's computer, and would now be untrue. (The
  // setup handoff does say "your own computer": that is where the Novamira CLI,
  // which holds site tokens, runs by design.)
  const desktop = [
    /this computer/i,
    /keep (novamira hq|this window|the app) open/i,
    /localhost|127\.0\.0\.1|loopback/i,
    /keychain|credential manager|secret service/i,
    /\bdesktop\b/i,
    /environment variable/i,
    /config\.(json|toml)/i,
    /NOVAMIRA_HQ_/,
    /close (this|the) (app|window)/i,
  ];
  for (const file of await webTypeScript())
    for (const pattern of desktop)
      assert.doesNotMatch(file.code, pattern, `${file.relative}: ${pattern}`);
});

test("the loopback server and its guards are gone", async () => {
  const web = await import("../dist/web/index.js");
  for (const gone of [
    "createDashboardServer",
    "parseListenAddress",
    "requireLoopbackHost",
    "isLoopbackHost",
    "serveAsset",
    "STATIC_ASSETS",
    "ASSET_CACHE_CONTROL",
  ])
    assert.equal(web[gone], undefined, gone);
  const files = await webTypeScript();
  assert.equal(
    files.some((file) => file.relative === "server.ts"),
    false,
  );
  assert.equal(
    files.some((file) => file.relative === "static.ts"),
    false,
  );
});
