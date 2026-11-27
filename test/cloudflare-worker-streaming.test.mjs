// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SSE through the Worker: the stream is passed through unbuffered, a client
 * that goes away cancels the producer, and the request's abort signal reaches
 * the application. (How workerd and the edge behave is a smoke / post-deploy
 * check; this pins what the pipeline itself does.)
 */

import assert from "node:assert/strict";
import test from "node:test";

import { SECURITY_HEADERS } from "../dist/cloudflare/http/guards.js";
import { createWorld, sleep } from "./cloudflare-worker-support.mjs";

const encoder = new TextEncoder();

/** A source that emits one chunk at once and the next only when told to. */
function gatedStream() {
  const state = { cancelled: false, cancelReason: undefined, emitted: [] };
  let controller;
  const stream = new ReadableStream({
    start(c) {
      controller = c;
    },
    cancel(reason) {
      state.cancelled = true;
      state.cancelReason = reason;
    },
  });
  state.push = (text) => {
    state.emitted.push(text);
    controller.enqueue(encoder.encode(text));
  };
  state.close = () => controller.close();
  return { stream, state };
}

test("an SSE response streams through incrementally, not after the producer finishes", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const { stream, state } = gatedStream();
  world.app.dashboard = () =>
    new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      },
    });

  const response = await world.pipeline(
    world.xhr("/_dashboard/pushes/status", {
      cookies,
      headers: { accept: "text/event-stream", "datastar-request": "true" },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(
    response.headers.get("content-security-policy"),
    SECURITY_HEADERS["Content-Security-Policy"],
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  state.push("event: first\n\n");
  const first = await reader.read();
  assert.equal(decoder.decode(first.value), "event: first\n\n");
  assert.deepEqual(
    state.emitted,
    ["event: first\n\n"],
    "the producer is still running",
  );

  // Nothing further is buffered behind the scenes: the next read waits for the
  // producer, and gets exactly what it emits next.
  const pending = reader.read();
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await sleep(20);
  assert.equal(settled, false, "no chunk invented or flushed early");
  state.push("event: second\n\n");
  assert.equal(decoder.decode((await pending).value), "event: second\n\n");

  state.close();
  assert.equal((await reader.read()).done, true);
});

test("a client that disconnects cancels the producer through every wrapping layer", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const { stream, state } = gatedStream();
  world.app.dashboard = () =>
    new Response(stream, { headers: { "content-type": "text/event-stream" } });
  const response = await world.pipeline(
    world.xhr("/_dashboard/pushes/status", { cookies }),
  );
  const reader = response.body.getReader();
  state.push("event: tick\n\n");
  await reader.read();
  await reader.cancel("client went away");
  await sleep(5);
  assert.equal(state.cancelled, true, "the producer's cancel() ran");
});

test("the request's abort signal reaches the dashboard application", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  let seen;
  world.app.dashboard = (_request, context) => {
    seen = context.signal;
    return new Response("ok");
  };
  const controller = new AbortController();
  const response = await world.pipeline(
    world.xhr("/_dashboard/sites", { cookies, signal: controller.signal }),
  );
  assert.equal(response.status, 200);
  assert.ok(seen instanceof AbortSignal);
  assert.equal(seen.aborted, false);
  controller.abort();
  assert.equal(
    seen.aborted,
    true,
    "aborting the client request aborts the handler's signal",
  );
  await response.text();
});

test("HEAD and no-body statuses pass through without a body", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  for (const status of [204, 205, 304]) {
    world.app.dashboard = () => new Response(null, { status });
    const response = await world.pipeline(world.nav("/providers", { cookies }));
    assert.equal(response.status, status);
    assert.equal(response.body, null);
  }
  world.app.dashboard = (request) =>
    new Response(request.method === "HEAD" ? null : "body", {
      headers: { "content-length": "4" },
    });
  const head = await world.pipeline(
    world.nav("/providers", { cookies, method: "HEAD" }),
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});
