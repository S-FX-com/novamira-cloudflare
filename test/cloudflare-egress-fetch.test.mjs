// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The egress `fetch` wrapper (DESIGN section 8): redirects, the streaming cap,
 * the concurrency budget, timeouts and the audit hook. No network: every base
 * fetch here is a fake.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CliError } from "../dist/errors.js";
import {
  PROVIDER_API_HOSTS,
  createEgressFetch,
  createProviderFetch,
  createSiteFetch,
  createTransferFetch,
} from "../dist/cloudflare/egress/index.js";

// A short budget: a test that leaves a body unread (a slot is held until its
// body ends, is cancelled or the timeout fires) must not hold the process.
const SITE = { purpose: "site", timeoutMs: 200 };
const SHORT = { timeoutMs: 200 };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A body that yields `count` chunks of `size` bytes and records its pulls. */
function chunkedBody(count, size, stats = {}) {
  let sent = 0;
  stats.pulled = 0;
  stats.cancelled = false;
  return new ReadableStream(
    {
      pull(controller) {
        stats.pulled += 1;
        if (sent >= count) controller.close();
        else {
          sent += 1;
          controller.enqueue(new Uint8Array(size).fill(65));
        }
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
}

/* -------------------------------------------------------------------------- */
/* Validation and forced manual redirects                                     */
/* -------------------------------------------------------------------------- */

test("the base fetch receives the validated href and redirect: manual, whatever the caller asked", async () => {
  const calls = [];
  const fetcher = createEgressFetch(async (url, init) => {
    calls.push({ url, init });
    return new Response("ok");
  }, SITE);
  await fetcher("HTTPS://Example.COM:443/a b?q=1", { redirect: "follow" });
  await fetcher(new URL("https://example.com/x"));
  await fetcher("https://example.com/y", {
    redirect: "manual",
    method: "POST",
  });
  assert.deepEqual(
    calls.map((call) => [call.url, call.init.redirect]),
    [
      ["https://example.com/a%20b?q=1", "manual"],
      ["https://example.com/x", "manual"],
      ["https://example.com/y", "manual"],
    ],
  );
  assert.equal(calls[2].init.method, "POST");
});

test("a refused URL never reaches the base fetch", async () => {
  let called = false;
  const fetcher = createEgressFetch(async () => {
    called = true;
    return new Response("x");
  }, SITE);
  for (const url of [
    "http://example.com/",
    "https://127.0.0.1/",
    "https://localhost/",
    "https://[::1]/",
    "https://user:pw@example.com/",
    "https://example.com:8443/",
  ])
    await assert.rejects(fetcher(url), { code: "usage_error" }, url);
  await assert.rejects(fetcher(new Request("https://example.com/")), {
    code: "usage_error",
  });
  assert.equal(called, false);
});

test("a redirect is never followed: without manual handling it is a failure", async () => {
  const requested = [];
  const fetcher = createEgressFetch(async (url) => {
    requested.push(url);
    return new Response(null, {
      status: 302,
      headers: { location: "https://127.0.0.1/admin" },
    });
  }, SITE);
  const error = await fetcher("https://example.com/a").then(
    () => undefined,
    (reason) => reason,
  );
  assert.ok(error instanceof CliError);
  assert.equal(error.code, "provider_error");
  assert.match(error.message, /redirect, which is never followed/);
  assert.deepEqual(requested, ["https://example.com/a"], "Location untouched");
});

test("a caller that asks for manual handling gets the 3xx, and its next hop is validated again", async () => {
  const requested = [];
  const fetcher = createEgressFetch(async (url) => {
    requested.push(url);
    return new Response(null, {
      status: 307,
      headers: { location: "https://169.254.169.254/latest/meta-data/" },
    });
  }, SITE);
  const response = await fetcher("https://example.com/a", {
    redirect: "manual",
  });
  assert.equal(response.status, 307);
  const location = response.headers.get("location");
  await response.body?.cancel();
  // The caller's own follow-up goes through the same wrapper and is refused.
  await assert.rejects(fetcher(location, { redirect: "manual" }), {
    reason: "ip_literal",
  });
  assert.deepEqual(requested, ["https://example.com/a"]);
});

test("a redirect to a private host through a pinned provider fetch is refused at the next hop", async () => {
  const requested = [];
  const fetcher = createProviderFetch(async (url) => {
    requested.push(url);
    return new Response(null, {
      status: 301,
      headers: { location: "https://internal.corp.local/x" },
    });
  }, "kinsta");
  const response = await fetcher("https://api.kinsta.com/v2/x", {
    redirect: "manual",
  });
  assert.equal(response.status, 301);
  await assert.rejects(fetcher(response.headers.get("location")), {
    reason: "forbidden_host",
  });
  assert.deepEqual(requested, ["https://api.kinsta.com/v2/x"]);
});

/* -------------------------------------------------------------------------- */
/* Responses survive the wrapper (the provider client's needs)                */
/* -------------------------------------------------------------------------- */

test("status, headers, url and body survive; Set-Cookie on a 3xx stays readable", async () => {
  const fetcher = createEgressFetch(async () => {
    const headers = new Headers({ location: "/next", "x-extra": "1" });
    headers.append("set-cookie", "cpsession=abc; Path=/");
    headers.append("set-cookie", "other=2; Path=/");
    const response = new Response("redirecting", { status: 303, headers });
    Object.defineProperty(response, "url", {
      value: "https://example.com/login",
    });
    return response;
  }, SITE);
  const response = await fetcher("https://example.com/login", {
    redirect: "manual",
  });
  assert.ok(response instanceof Response);
  assert.equal(response.status, 303);
  assert.equal(response.url, "https://example.com/login");
  assert.equal(response.headers.get("x-extra"), "1");
  assert.deepEqual(response.headers.getSetCookie(), [
    "cpsession=abc; Path=/",
    "other=2; Path=/",
  ]);
  assert.equal(await response.text(), "redirecting");
});

test("a multipart POST body reaches the base fetch intact", async () => {
  let seen;
  const fetcher = createEgressFetch(async (_url, init) => {
    seen = init;
    return new Response('{"ok":true}', {
      headers: { "content-type": "application/json" },
    });
  }, SITE);
  const form = new FormData();
  form.append("name", "value");
  form.append("file", new Blob([new Uint8Array([1, 2, 3])]), "a.zip");
  const response = await fetcher("https://example.com/upload", {
    method: "POST",
    body: form,
    headers: { authorization: "Bearer t" },
  });
  assert.equal(seen.method, "POST");
  assert.ok(seen.body instanceof FormData);
  assert.equal(seen.body.get("name"), "value");
  assert.equal((await seen.body.get("file").arrayBuffer()).byteLength, 3);
  assert.deepEqual(await response.json(), { ok: true });
});

test("a body-less test double passes straight through", async () => {
  const double = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => "hello",
    json: async () => ({}),
  };
  const fetcher = createEgressFetch(async () => double, SITE);
  assert.equal(await fetcher("https://example.com/"), double);
});

test("a 204 response keeps a null body", async () => {
  const fetcher = createEgressFetch(
    async () => new Response(null, { status: 204 }),
    SITE,
  );
  const response = await fetcher("https://example.com/");
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
});

test("an unused body is cancelled by the wrapper when it refuses the response", async () => {
  const stats = {};
  const fetcher = createEgressFetch(
    async () =>
      new Response(chunkedBody(3, 10, stats), {
        status: 302,
        headers: { location: "https://example.com/z" },
      }),
    SITE,
  );
  await assert.rejects(fetcher("https://example.com/"), {
    code: "provider_error",
  });
  assert.equal(stats.cancelled, true);
});

/* -------------------------------------------------------------------------- */
/* The byte cap is enforced while streaming                                   */
/* -------------------------------------------------------------------------- */

test("a body that passes the cap fails mid-stream and is cancelled, never buffered whole", async () => {
  const stats = {};
  const fetcher = createEgressFetch(
    async () => new Response(chunkedBody(10_000, 1024, stats)),
    { ...SITE, maxResponseBytes: 4096 },
  );
  const response = await fetcher("https://example.com/big");
  const error = await response.arrayBuffer().then(
    () => undefined,
    (reason) => reason,
  );
  assert.ok(error instanceof CliError);
  assert.match(error.message, /larger than the allowed size/);
  assert.equal(stats.cancelled, true, "the source was cancelled");
  // 4 KiB allowed, so at most the next chunk was pulled before the stop.
  assert.ok(stats.pulled <= 6, `pulled ${String(stats.pulled)} chunks`);
});

test("a body within the cap is delivered in full", async () => {
  const fetcher = createEgressFetch(
    async () => new Response(chunkedBody(4, 1024)),
    { ...SITE, maxResponseBytes: 4096 },
  );
  const response = await fetcher("https://example.com/ok");
  assert.equal((await response.arrayBuffer()).byteLength, 4096);
});

test("a declared Content-Length over the cap is refused before any byte is read", async () => {
  const stats = {};
  const fetcher = createEgressFetch(
    async () =>
      new Response(chunkedBody(5, 100, stats), {
        headers: { "content-length": "999999" },
      }),
    { ...SITE, maxResponseBytes: 1000 },
  );
  await assert.rejects(fetcher("https://example.com/"), {
    message: /larger than the allowed size/,
  });
  assert.equal(stats.cancelled, true);
  assert.equal(stats.pulled, 0);
});

/* -------------------------------------------------------------------------- */
/* Concurrency                                                                */
/* -------------------------------------------------------------------------- */

test("no more than the cap are ever in flight, and the queue is FIFO", async () => {
  let inFlight = 0;
  let max = 0;
  const started = [];
  const gates = new Map();
  const fetcher = createEgressFetch(
    async (url) => {
      inFlight += 1;
      max = Math.max(max, inFlight);
      started.push(url);
      const gate = deferred();
      gates.set(url, gate);
      await gate.promise;
      inFlight -= 1;
      return new Response(url);
    },
    { ...SITE, maxConcurrent: 2 },
  );
  const urls = [1, 2, 3, 4, 5].map((n) => `https://example.com/${String(n)}`);
  const results = urls.map((url) => fetcher(url).then((r) => r.text()));
  await tick(5);
  assert.deepEqual(started, urls.slice(0, 2));
  // Release in an arbitrary order; each release admits exactly the next waiter.
  gates.get(urls[1]).resolve();
  await tick(5);
  assert.deepEqual(started, urls.slice(0, 3));
  gates.get(urls[0]).resolve();
  await tick(5);
  assert.deepEqual(started, urls.slice(0, 4));
  for (const url of urls.slice(2)) {
    await tick(2);
    gates.get(url)?.resolve();
  }
  await tick(5);
  for (const url of urls) gates.get(url)?.resolve();
  assert.deepEqual(await Promise.all(results), urls);
  assert.equal(max, 2);
  assert.deepEqual(started, urls, "strict FIFO start order");
});

test("the default concurrency is six", async () => {
  let inFlight = 0;
  let max = 0;
  const gate = deferred();
  const fetcher = createEgressFetch(async () => {
    inFlight += 1;
    max = Math.max(max, inFlight);
    await gate.promise;
    inFlight -= 1;
    return new Response("x");
  }, SITE);
  // Every body is read: a slot is released when its body ends.
  const all = Array.from({ length: 10 }, () =>
    fetcher("https://example.com/").then((response) => response.text()),
  );
  await tick(5);
  assert.equal(inFlight, 6);
  gate.resolve();
  await Promise.all(all);
  assert.equal(max, 6);
});

test("a slot is held until the body ends, is cancelled, errors or times out", async () => {
  const slots = [];
  // Each body is an open stream we control.
  const controllers = [];
  const fetcher = createEgressFetch(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controllers.push(controller);
          },
        }),
      ),
    { ...SITE, maxConcurrent: 1, timeoutMs: 60 },
  );
  // 1: held, then released by reading to the end.
  const first = await fetcher("https://example.com/1");
  const second = fetcher("https://example.com/2").then((r) => {
    slots.push("second");
    return r;
  });
  await tick(10);
  assert.deepEqual(slots, [], "the slot is held while the body is open");
  controllers[0].enqueue(new Uint8Array([1]));
  controllers[0].close();
  await first.arrayBuffer();
  const secondResponse = await second;
  assert.deepEqual(slots, ["second"]);

  // 2: released by cancelling the unread body.
  const third = fetcher("https://example.com/3");
  await tick(5);
  await secondResponse.body.cancel();
  const thirdResponse = await third;

  // 3: an abandoned, never-read response is released by the timeout.
  const fourth = fetcher("https://example.com/4");
  await tick(5);
  assert.ok(thirdResponse);
  const fourthResponse = await fourth; // cannot start until the timeout frees it
  assert.ok(fourthResponse);
});

test("an abandoned, unread response cannot wedge the queue", async () => {
  const fetcher = createEgressFetch(
    async () =>
      new Response(
        new ReadableStream({
          start() {
            // Never produces and never closes.
          },
        }),
      ),
    { ...SITE, maxConcurrent: 1, timeoutMs: 40 },
  );
  await fetcher("https://example.com/abandoned"); // never read, never cancelled
  const started = Date.now();
  const next = await fetcher("https://example.com/next");
  assert.ok(next, "the queued request ran once the timeout freed the slot");
  assert.ok(Date.now() - started < 1000);
});

test("a waiter whose signal aborts leaves the queue without disturbing the others", async () => {
  const gate = deferred();
  const started = [];
  const fetcher = createEgressFetch(
    async (url) => {
      started.push(url);
      if (url.endsWith("/hold")) await gate.promise;
      return new Response(url);
    },
    { ...SITE, maxConcurrent: 1 },
  );
  const holder = fetcher("https://example.com/hold");
  const controller = new AbortController();
  const aborted = fetcher("https://example.com/aborted", {
    signal: controller.signal,
  });
  const survivor = fetcher("https://example.com/survivor").then((r) =>
    r.text(),
  );
  await tick(5);
  controller.abort();
  await assert.rejects(aborted, {
    code: "network_error",
    message: /cancelled/,
  });
  gate.resolve();
  await (await holder).text(); // reading the body frees the slot
  assert.equal(await survivor, "https://example.com/survivor");
  assert.deepEqual(started, [
    "https://example.com/hold",
    "https://example.com/survivor",
  ]);
});

test("a request whose signal is already aborted never starts", async () => {
  let called = false;
  const fetcher = createEgressFetch(async () => {
    called = true;
    return new Response("x");
  }, SITE);
  await assert.rejects(
    fetcher("https://example.com/", { signal: AbortSignal.abort() }),
    { code: "network_error" },
  );
  assert.equal(called, false);
});

/* -------------------------------------------------------------------------- */
/* Timeouts, cancellation and the real cause                                  */
/* -------------------------------------------------------------------------- */

test("a per-request timeout aborts the base fetch and frees the slot", async () => {
  let aborted = false;
  let calls = 0;
  const fetcher = createEgressFetch(
    (_url, init) => {
      calls += 1;
      if (calls > 1) return Promise.resolve(new Response("second"));
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    },
    { ...SITE, timeoutMs: 20, maxConcurrent: 1 },
  );
  const error = await fetcher("https://example.com/slow").then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "timeout");
  assert.equal(error.retryable, true);
  assert.equal(aborted, true);
  // The single slot is free again.
  assert.equal(
    await (await fetcher("https://example.com/next")).text(),
    "second",
  );
});

test("a base fetch that ignores its signal still cannot outlive the timeout", async () => {
  let calls = 0;
  const closed = [];
  const fetcher = createEgressFetch(
    () => {
      calls += 1;
      if (calls > 1) return Promise.resolve(new Response("second"));
      // Ignores the signal, answers late with a body that must be closed.
      return new Promise((resolve) =>
        setTimeout(
          () =>
            resolve(
              new Response(
                new ReadableStream({
                  cancel() {
                    closed.push("late body cancelled");
                  },
                }),
              ),
            ),
          60,
        ),
      );
    },
    { ...SITE, timeoutMs: 15, maxConcurrent: 1 },
  );
  const error = await fetcher("https://example.com/ignores").then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "timeout");
  assert.equal(
    await (await fetcher("https://example.com/next")).text(),
    "second",
  );
  await tick(80);
  assert.deepEqual(closed, ["late body cancelled"]);
});

test("the timeout also covers the body", async () => {
  const fetcher = createEgressFetch(
    async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init.signal.addEventListener("abort", () => {
              controller.error(new DOMException("aborted", "AbortError"));
            });
          },
        }),
      ),
    { ...SITE, timeoutMs: 20 },
  );
  const response = await fetcher("https://example.com/");
  const error = await response.text().then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "timeout");
});

test("the caller's signal cancels the request", async () => {
  const controller = new AbortController();
  const fetcher = createEgressFetch(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
    SITE,
  );
  const pending = fetcher("https://example.com/", {
    signal: controller.signal,
  });
  await tick(5);
  controller.abort();
  const error = await pending.then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "network_error");
  assert.match(error.message, /cancelled/);
  assert.equal(error.retryable, false);
});

test("the real cause of a transport failure survives in the chain", async () => {
  const fault = new TypeError("Illegal invocation: wrong receiver");
  const fetcher = createEgressFetch(async () => {
    throw fault;
  }, SITE);
  const error = await fetcher("https://example.com/").then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "network_error");
  assert.equal(error.cause, fault);
});

/* -------------------------------------------------------------------------- */
/* Audit                                                                      */
/* -------------------------------------------------------------------------- */

test("the audit hook sees host, port and outcome only, never path, query, headers or body", async () => {
  const events = [];
  const fetcher = createEgressFetch(
    async (url) =>
      url.includes("bad")
        ? new Response("no", { status: 500 })
        : new Response("fine"),
    {
      purpose: "provider-api",
      timeoutMs: 200,
      audit: (event) => events.push(event),
    },
  );
  await (
    await fetcher("https://api.example.com/secret/path?token=SECRETQUERY", {
      method: "POST",
      headers: { authorization: "Bearer SECRETHEADER" },
      body: "SECRETBODY",
    })
  ).text();
  await (
    await fetcher("https://api.example.com/bad/path?x=SECRETQUERY")
  ).text();
  await assert.rejects(fetcher("https://127.0.0.1/secret?token=SECRETQUERY"));
  await assert.rejects(
    fetcher("https://user:SECRETPASS@api.example.com/secret?x=1"),
  );
  assert.deepEqual(events, [
    {
      purpose: "provider-api",
      host: "api.example.com",
      port: 443,
      outcome: "ok",
      status: 200,
    },
    {
      purpose: "provider-api",
      host: "api.example.com",
      port: 443,
      outcome: "ok",
      status: 500,
    },
    {
      purpose: "provider-api",
      host: "127.0.0.1",
      port: 443,
      outcome: "blocked",
      reason: "ip_literal",
    },
    {
      purpose: "provider-api",
      host: "",
      port: 0,
      outcome: "blocked",
      reason: "userinfo",
    },
  ]);
  const text = JSON.stringify(events);
  for (const secret of [
    "SECRET",
    "secret",
    "path",
    "token",
    "authorization",
    "Bearer",
  ])
    assert.ok(!text.includes(secret), secret);
  for (const event of events)
    assert.deepEqual(
      Object.keys(event).filter(
        (key) =>
          !["purpose", "host", "port", "outcome", "status", "reason"].includes(
            key,
          ),
      ),
      [],
    );
  // Userinfo is refused before any host is reported.
  assert.equal(events[3].host, "");
});

test("an audit sink that throws cannot break or change a request", async () => {
  const fetcher = createEgressFetch(async () => new Response("fine"), {
    ...SITE,
    audit: () => {
      throw new Error("sink down");
    },
  });
  assert.equal(await (await fetcher("https://example.com/")).text(), "fine");
  await assert.rejects(fetcher("https://127.0.0.1/"), { code: "usage_error" });
});

test("failures are audited as failed with a reason", async () => {
  const events = [];
  const fetcher = createEgressFetch(
    async (url) => {
      if (url.endsWith("/boom")) throw new Error("boom");
      return new Response(null, { status: 302, headers: { location: "/x" } });
    },
    { ...SITE, audit: (event) => events.push(event) },
  );
  await assert.rejects(fetcher("https://example.com/boom"));
  await assert.rejects(fetcher("https://example.com/redirect"));
  assert.deepEqual(
    events.map((e) => [e.outcome, e.reason, e.status]),
    [
      ["failed", "network", undefined],
      ["failed", "redirect", 302],
    ],
  );
});

/* -------------------------------------------------------------------------- */
/* Provider and transfer policies                                             */
/* -------------------------------------------------------------------------- */

test("SaaS provider fetches are pinned to their hard-coded host on 443", async () => {
  const requested = [];
  const base = async (url) => {
    requested.push(url);
    return new Response("{}");
  };
  for (const [kind, hosts] of Object.entries(PROVIDER_API_HOSTS)) {
    const fetcher = createProviderFetch(base, kind, SHORT);
    await fetcher(`https://${hosts[0]}/v1/x`);
    await assert.rejects(
      fetcher("https://example.com/"),
      {
        reason: "host_not_allowed",
      },
      kind,
    );
    await assert.rejects(
      fetcher(`https://${hosts[0]}:8443/`),
      { reason: "port" },
      kind,
    );
    await assert.rejects(
      fetcher(`http://${hosts[0]}/`),
      { reason: "scheme" },
      kind,
    );
    // A look-alike of the pinned host is not the pinned host.
    await assert.rejects(
      fetcher(`https://${hosts[0]}.evil.com/`),
      {
        reason: "host_not_allowed",
      },
      kind,
    );
  }
  assert.equal(requested.length, Object.keys(PROVIDER_API_HOSTS).length);
});

test("cPanel, WHM and Plesk fetches reach any public host on the panel ports only", async () => {
  for (const kind of ["cpanel", "whm", "plesk"]) {
    const fetcher = createProviderFetch(
      async () => new Response("{}"),
      kind,
      SHORT,
    );
    for (const url of [
      "https://panel.example.com:2083/",
      "https://panel.example.com:2087/",
      "https://panel.example.com:8443/",
      "https://panel.example.com/",
    ])
      assert.equal((await fetcher(url)).status, 200, `${kind} ${url}`);
    for (const [url, reason] of [
      ["https://panel.example.com:22/", "port"],
      ["https://panel.example.com:2082/", "port"],
      ["https://127.0.0.1:2083/", "ip_literal"],
      ["https://localhost:2087/", "forbidden_host"],
      ["http://panel.example.com:2083/", "scheme"],
    ])
      await assert.rejects(fetcher(url), { reason }, `${kind} ${url}`);
  }
});

test("transfer fetches have their own allowlists", async () => {
  const ok = async () => new Response("z");
  const archive = createTransferFetch(ok, "sandywp", SHORT);
  for (const url of [
    "https://license.dynamic.ooo/api/novamira/download",
    "https://nbg1.your-objectstorage.com/ooo-zips-free/novamira/versions/novamira-1.zip",
  ])
    assert.equal((await archive(url)).status, 200, url);
  await assert.rejects(archive("https://srv1-files.hstgr.io/x"), {
    reason: "host_not_allowed",
  });
  await assert.rejects(archive("https://example.com/"), {
    reason: "host_not_allowed",
  });

  const hostinger = createTransferFetch(ok, "hostinger", SHORT);
  assert.equal(
    (await hostinger("https://srv123-files.hstgr.io/x")).status,
    200,
  );
  assert.equal((await hostinger("https://license.dynamic.ooo/x")).status, 200);
  await assert.rejects(hostinger("https://hstgr.io.evil.com/"), {
    reason: "host_not_allowed",
  });

  // cPanel and WHM also read the member's own WordPress site.
  for (const kind of ["cpanel", "whm"]) {
    const site = createTransferFetch(ok, kind, SHORT);
    assert.equal(
      (await site("https://blog.example.org/.well-known/x")).status,
      200,
    );
    await assert.rejects(site("https://127.0.0.1/"), { reason: "ip_literal" });
    await assert.rejects(site("https://blog.example.org:8443/"), {
      reason: "port",
    });
  }
});

test("each created fetch has its own budget", async () => {
  const gate = deferred();
  let inFlight = 0;
  const base = async () => {
    inFlight += 1;
    await gate.promise;
    return new Response("x");
  };
  const a = createEgressFetch(base, { ...SITE, maxConcurrent: 1 });
  const b = createEgressFetch(base, { ...SITE, maxConcurrent: 1 });
  const pending = [a("https://example.com/1"), b("https://example.com/2")];
  await tick(5);
  assert.equal(inFlight, 2);
  gate.resolve();
  await Promise.all(pending);
});

test("the provisioning seam fetch reaches any public https host on 443 and nothing else", async () => {
  const requested = [];
  const fetcher = createSiteFetch(async (url) => {
    requested.push(url);
    return new Response("{}");
  }, SHORT);
  for (const url of [
    "https://blog.example.org/.well-known/oauth-protected-resource",
    "https://license.dynamic.ooo/api/novamira/download",
  ])
    await (await fetcher(url, { redirect: "manual" })).text();
  for (const [url, reason] of [
    ["http://blog.example.org/", "scheme"],
    ["https://127.0.0.1/", "ip_literal"],
    ["https://blog.example.org:8443/", "port"],
    ["https://blog.local/", "forbidden_host"],
  ])
    await assert.rejects(fetcher(url), { reason }, url);
  assert.equal(requested.length, 2);
});
