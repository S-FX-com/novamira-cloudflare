// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The SSE wrapper: the exact bytes on the wire, the narrowness of the interface
 * handlers see, and the stream's lifetime rules.
 *
 * No socket is involved. `streamSse` returns a Web `Response` whose body is a
 * `ReadableStream`; every case reads it the way the runtime does, and the frames
 * are asserted as text, line for line (the direct port of Go's `ssePatchBlock`
 * helper), so a change in the SDK's dataline suppression shows up here rather
 * than in a browser.
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { html, renderHtml } from "../dist/web/html.js";
import { connCellId, SSE_PATCH_FRAGMENTS } from "../dist/web/patches.js";
import { SECURITY_HEADERS } from "../dist/web/responses.js";
import { streamSse } from "../dist/web/sse.js";
import { renderProviderFlash } from "../dist/web/views/providers.js";
import {
  renderSetupWork,
  renderSetupWorkBody,
} from "../dist/web/views/setup.js";
import {
  renderSitesResult,
  renderSitesStatus,
} from "../dist/web/views/sites.js";
import {
  renderMain,
  renderNav,
  renderToast,
} from "../dist/web/views/layout.js";

/** Run a handler over a stream and read the whole body, as the runtime would. */
async function run(handler, options = {}) {
  const response = streamSse(handler, options);
  const text = await response.text();
  return {
    response,
    headers: response.headers,
    status: response.status,
    body: () => text,
  };
}

function blocks(body) {
  return body
    .split("\n\n")
    .filter((block) => block !== "")
    .map((block) => block.split("\n").filter((line) => line !== ""));
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("an outer patch emits no mode dataline and prepends the # itself", async () => {
  const stub = await run((stream) => {
    stream.patchElements(html`<main id="main">x</main>`, {
      selectorId: "main",
      mode: "outer",
    });
  });
  assert.deepEqual(blocks(stub.body()), [
    [
      "event: datastar-patch-elements",
      "data: selector #main",
      'data: elements <main id="main">x</main>',
    ],
  ]);
  assert.ok(!stub.body().includes("data: mode"));
});

test("an inner patch emits data: mode inner", async () => {
  const stub = await run((stream) => {
    stream.patchElements(html`<li>row</li>`, {
      selectorId: "main",
      mode: "inner",
    });
  });
  const [block] = blocks(stub.body());
  assert.ok(block.includes("data: mode inner"));
  assert.ok(block.includes("data: selector #main"));
});

test("blocks are separated by a blank line and split cleanly", async () => {
  const stub = await run((stream) => {
    stream.patchElements(html`<main id="main">a</main>`, {
      selectorId: "main",
      mode: "outer",
    });
    stream.patchElements(html`<nav id="nav">b</nav>`, {
      selectorId: "nav",
      mode: "outer",
    });
  });
  assert.equal(blocks(stub.body()).length, 2);
  assert.ok(stub.body().endsWith("\n\n"));
});

test("patchSignals emits one datastar-patch-signals block", async () => {
  const stub = await run((stream) => {
    stream.patchSignals({ x: 1, nested: { y: true } });
  });
  assert.deepEqual(blocks(stub.body()), [
    [
      "event: datastar-patch-signals",
      'data: signals {"x":1,"nested":{"y":true}}',
    ],
  ]);
});

test("a carriage return in element markup is removed before framing", async () => {
  const stub = await run((stream) => {
    stream.patchElements(html`<main id="main">a\rc<b</main>`, {
      selectorId: "main",
      mode: "outer",
    });
  });
  const body = stub.body();
  // The `\r` never reaches the wire, so the browser cannot read a field or
  // event line that the sender did not frame.
  assert.ok(!body.includes("\r"));
  assert.deepEqual(blocks(body), [
    [
      "event: datastar-patch-elements",
      "data: selector #main",
      'data: elements <main id="main">ac<b</main>',
    ],
  ]);
});

test("a carriage-return/line-feed pair becomes a single data-line split", async () => {
  const stub = await run((stream) => {
    stream.patchElements(html`<main id="main">a\r\n<b id="x"></main>`, {
      selectorId: "main",
      mode: "outer",
    });
  });
  assert.ok(!stub.body().includes("\r"));
  // A CRLF collapses to the LF split the SDK already performs, yielding one
  // continuation data line, never an attacker-selected field or event.
  assert.deepEqual(blocks(stub.body()), [
    [
      "event: datastar-patch-elements",
      "data: selector #main",
      'data: elements <main id="main">a',
      'data: elements <b id="x"></main>',
    ],
  ]);
});

test("a line feed still splits element markup into data lines", async () => {
  const stub = await run((stream) => {
    stream.patchElements(html`<main id="main">a\n<b id="x"></main>`, {
      selectorId: "main",
      mode: "outer",
    });
  });
  assert.deepEqual(blocks(stub.body()), [
    [
      "event: datastar-patch-elements",
      "data: selector #main",
      'data: elements <main id="main">a',
      'data: elements <b id="x"></main>',
    ],
  ]);
});

test("a carriage return in signaled JSON is normalized before framing", async () => {
  const stub = await run((stream) => {
    stream.patchSignals({ message: "a\rb" });
  });
  const body = stub.body();
  // `JSON.stringify` already escapes a control character as its two-character
  // `\r` literal, so no raw carriage return reaches the SDK from this path at
  // all; the assertion pins that invariant.
  assert.ok(!body.includes("\r"));
  assert.deepEqual(blocks(body), [
    ["event: datastar-patch-signals", 'data: signals {"message":"a\\rb"}'],
  ]);
});

/** A running job, for the two `setup-work` renderers. */
const SETUP_JOB = {
  id: "a1b2c3",
  status: "running",
  profile: "dev",
  envId: "env-1",
  startedAt: 1_700_000_000_000,
  finishedAt: null,
  events: [
    { at: 1_700_000_000_000, level: "info", message: "Setup job started." },
  ],
  result: null,
  error: null,
};

const SETUP_VIEW = {
  profile: "dev",
  envId: "env-1",
  siteLabel: "",
  envName: "",
  jobId: SETUP_JOB.id,
  job: SETUP_JOB,
};

test("every catalogued outer fragment has a root element carrying its id", () => {
  // One entry per catalogued fragment, keyed by `id/mode`: 6b-3's `setup-work`
  // is in the catalog twice, with a different renderer per mode, because the
  // page-level route replaces the element and the stream replaces only its
  // body. A row added without its renderer fails here, which is the point: the
  // catalog and the DOM cannot drift apart.
  const rendered = new Map([
    ["main/outer", renderHtml(renderMain("providers", html`<p>x</p>`))],
    ["nav/outer", renderHtml(renderNav("providers"))],
    ["toast/outer", renderHtml(renderToast({ level: "ok", message: "done" }))],
    [
      "provider-flash/outer",
      renderHtml(renderProviderFlash({ level: "danger", message: "no" }, "")),
    ],
    ["sites-status/inner", renderHtml(renderSitesStatus(1_700_000_000_000))],
    [
      "sites-result/outer",
      renderHtml(
        renderSitesResult({
          groups: [],
          notice: { level: "neutral", message: "" },
        }),
      ),
    ],
    ["setup-work/outer", renderHtml(renderSetupWork(SETUP_VIEW))],
    ["setup-work/inner", renderHtml(renderSetupWorkBody(SETUP_VIEW))],
  ]);
  assert.ok(SSE_PATCH_FRAGMENTS.length > 0);
  // The pages that owned these fragments are gone, and so are the fragments.
  for (const removed of ["diagnostics-output", "updates-card"])
    assert.ok(
      !SSE_PATCH_FRAGMENTS.some((fragment) => fragment.selectorId === removed),
      removed,
    );
  for (const fragment of SSE_PATCH_FRAGMENTS) {
    assert.match(fragment.selectorId, /^[a-z][a-z0-9-]*$/);
    const markup = rendered.get(`${fragment.selectorId}/${fragment.mode}`);
    assert.ok(markup, `${fragment.selectorId}/${fragment.mode} has a renderer`);
    if (fragment.mode === "outer")
      assert.match(
        markup,
        new RegExp(`^<[a-z]+[^>]*\\sid="${fragment.selectorId}"`),
        fragment.selectorId,
      );
    else
      assert.ok(
        !markup.includes(`id="${fragment.selectorId}"`),
        `${fragment.selectorId} inner fragment must not carry its own wrapper`,
      );
  }
});

test("connCellId is selector-safe, injective and hex", () => {
  const id = connCellId("prod.us:blue/slash");
  assert.match(id, /^conn-[0-9a-f]+$/);
  for (const character of [".", ":", "/"])
    assert.ok(!id.includes(character), character);
  assert.match(connCellId("prôd-ü"), /^conn-[0-9a-f]+$/);
  assert.notEqual(connCellId("a-b"), connCellId("ab"));
  assert.notEqual(connCellId("prod"), connCellId("prod2"));
});

test("the stream is a 200 event stream carrying every security header", async () => {
  const stub = await run((stream) => {
    stream.patchSignals({ x: 1 });
  });
  assert.equal(stub.status, 200);
  assert.equal(stub.headers.get("content-type"), "text/event-stream");
  assert.equal(stub.headers.get("cache-control"), "no-cache");
  assert.equal(stub.headers.get("pragma"), "no-cache");
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    assert.equal(stub.headers.get(name), value, name);
  // The CSP keeps `unsafe-eval` for Datastar and never grows `unsafe-inline`.
  assert.match(
    stub.headers.get("content-security-policy"),
    /script-src 'self' 'unsafe-eval'(;|$)/,
  );
  assert.ok(!stub.headers.get("content-security-policy").includes("inline"));
});

test("a stream is incremental: a patch is readable while the handler is still running", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const response = streamSse(async (stream) => {
    stream.patchSignals({ first: true });
    await gate;
    stream.patchSignals({ second: true });
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.equal(first.done, false);
  // The handler is parked on the gate and the first frame is already here.
  assert.match(decoder.decode(first.value), /signals \{"first":true\}/);
  release();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += decoder.decode(value);
  }
  assert.match(rest, /signals \{"second":true\}/);
});

test("close ends the stream, a second close is a no-op, and later patches are dropped", async () => {
  let aborted = 0;
  const stub = await run(
    (stream) => {
      stream.patchSignals({ before: 1 });
      stream.close();
      stream.close();
      // After the end every method is a no-op rather than a throw.
      stream.patchSignals({ after: 1 });
      stream.patchElements(html`<b id="toast">x</b>`, {
        selectorId: "toast",
        mode: "outer",
      });
    },
    {
      onAbort: () => {
        aborted += 1;
      },
    },
  );
  assert.deepEqual(blocks(stub.body()), [
    ["event: datastar-patch-signals", 'data: signals {"before":1}'],
  ]);
  assert.equal(aborted, 0, "a deliberate close is not an abort");
});

test("without close the stream ends when the handler resolves", async () => {
  const stub = await run(async (stream) => {
    await Promise.resolve();
    stream.patchSignals({ x: 1 });
  });
  assert.equal(blocks(stub.body()).length, 1);
});

test("a throwing handler closes the stream and reports the error once", async () => {
  const errors = [];
  const stub = await run(
    () => {
      throw new Error("handler exploded");
    },
    { onError: (error) => errors.push(error) },
  );
  assert.equal(stub.body(), "");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /handler exploded/);

  // Asynchronously, after having written something: what was written stays.
  const later = [];
  const partial = await run(
    async (stream) => {
      stream.patchSignals({ x: 1 });
      await tick();
      throw new Error("late failure");
    },
    { onError: (error) => later.push(error) },
  );
  assert.equal(blocks(partial.body()).length, 1);
  assert.equal(later.length, 1);
});

test("aborting the signal ends the stream; patches after it are dropped", async () => {
  const controller = new AbortController();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const response = streamSse(
    async (stream) => {
      stream.patchSignals({ one: 1 });
      await gate;
      // The client is gone by now: this must neither throw nor be written.
      stream.patchSignals({ two: 2 });
    },
    { signal: controller.signal },
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.match(decoder.decode(first.value), /"one":1/);
  controller.abort();
  const end = await reader.read();
  assert.equal(end.done, true, "the body closes when the signal aborts");
  release();
  await tick();
});

test("a signal that is already aborted yields an empty, closed stream", async () => {
  const controller = new AbortController();
  controller.abort();
  const stub = await run(
    (stream) => {
      stream.patchSignals({ never: true });
    },
    { signal: controller.signal },
  );
  assert.equal(stub.body(), "");
});

test("a client that cancels the body triggers onAbort exactly once and stops the handler's writes", async () => {
  let aborts = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const writes = [];
  const response = streamSse(
    async (stream) => {
      stream.patchSignals({ one: 1 });
      await gate;
      writes.push("after-cancel");
      stream.patchSignals({ two: 2 });
      stream.patchElements(html`<b id="toast">x</b>`, {
        selectorId: "toast",
        mode: "outer",
      });
    },
    {
      onAbort: () => {
        aborts += 1;
      },
    },
  );
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel("client went away");
  assert.equal(aborts, 1);
  release();
  await tick();
  // The handler ran to its end without throwing, and nothing was enqueued.
  assert.deepEqual(writes, ["after-cancel"]);
  assert.equal(aborts, 1);
});

test("maxDurationMs closes the stream cleanly and fires onAbort", async () => {
  let aborts = 0;
  const stub = await run(
    async (stream) => {
      stream.patchSignals({ one: 1 });
      // Never resolves on its own: only the time budget ends this stream.
      await new Promise(() => undefined);
    },
    {
      maxDurationMs: 25,
      onAbort: () => {
        aborts += 1;
      },
    },
  );
  assert.deepEqual(blocks(stub.body()), [
    ["event: datastar-patch-signals", 'data: signals {"one":1}'],
  ]);
  assert.equal(aborts, 1);
});

test("waitUntil receives the running handler, which finishes its work after the client is gone", async () => {
  const held = [];
  const events = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const response = streamSse(
    async (stream) => {
      stream.patchSignals({ one: 1 });
      await gate;
      // The tab was closed by now, but the work still completes.
      events.push("work finished");
    },
    { waitUntil: (work) => held.push(work) },
  );
  assert.equal(held.length, 1, "handed over once, as soon as it started");
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel("tab closed");
  assert.deepEqual(events, []);
  let settled = false;
  void held[0].then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false, "the held work is still pending");
  release();
  await held[0];
  assert.deepEqual(events, ["work finished"]);
});

test("the held work never rejects, even when the handler throws", async () => {
  const held = [];
  const errors = [];
  await run(
    () => {
      throw new Error("handler exploded");
    },
    {
      waitUntil: (work) => held.push(work),
      onError: (error) => errors.push(error),
    },
  );
  await held[0];
  assert.equal(errors.length, 1);
});

test("SseStream exposes exactly three methods", async () => {
  let seen;
  await run((stream) => {
    seen = stream;
  });
  assert.deepEqual(Object.keys(seen).sort(), [
    "close",
    "patchElements",
    "patchSignals",
  ]);
  for (const forbidden of [
    "executeScript",
    "removeElements",
    "removeSignals",
    "send",
  ])
    assert.equal(seen[forbidden], undefined, forbidden);
});

test("no module outside src/web/sse.ts imports the Datastar SDK, and it is the Web build", async () => {
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const offenders = [];
  let sseSource = "";
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "static") await walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const source = await readFile(full, "utf8");
      // Only real imports count; the package is named in several header
      // comments, which is the point of documenting where it may be reached.
      if (
        !/(?:from|import)\s*\(?\s*"@starfederation\/datastar-sdk/.test(source)
      )
        continue;
      if (full.endsWith(join("web", "sse.ts"))) {
        sseSource = source;
        continue;
      }
      offenders.push(full);
    }
  };
  await walk(root);
  assert.deepEqual(offenders, []);
  // The one importer takes the Web-standards generator, never the Node one.
  assert.match(sseSource, /from "@starfederation\/datastar-sdk\/web"/);
  assert.doesNotMatch(sseSource, /datastar-sdk"|datastar-sdk\/node/);
});
