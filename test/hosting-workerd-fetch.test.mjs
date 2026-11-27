// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regression tests for the two workerd hard breaks (docs/hosted/PROBES.md):
 *
 * 1. `redirect: "error"` throws a `TypeError` in workerd, before any request.
 * 2. Calling the global `fetch` as a method of another object throws
 *    `TypeError: Illegal invocation`.
 *
 * Node's `fetch` tolerates both, which is how they reached the repository. The
 * fakes here do not: they behave as workerd does, so these tests fail on the
 * code as it was and would have caught either break. Nothing here touches the
 * network.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { storedCredential, PROVIDER_KINDS } from "../dist/config/schema.js";
import { SecretValue } from "../dist/credentials/neutral.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import { createHttpClient } from "../dist/hosting/http-client.js";
import {
  downloadNovamiraArchive,
  providerTransfer,
} from "../dist/hosting/novamira-archive.js";
import { PROVIDER_REGISTRY } from "../dist/hosting/providers/index.js";
import { globalHttpFetch } from "../dist/provisioning/http.js";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

/* -------------------------------------------------------------------------- */
/* Fakes that behave as workerd does                                          */
/* -------------------------------------------------------------------------- */

/**
 * A `fetch` that throws `Illegal invocation` for any receiver but `undefined`
 * and rejects `redirect: "error"` the way workerd does.
 */
function strictFetch(handler, calls = []) {
  return function workerdFetch(input, init) {
    if (this !== undefined)
      throw new TypeError(
        "Illegal invocation: function called with incorrect `this` reference.",
      );
    if (init?.redirect === "error")
      throw new TypeError(
        'Invalid redirect value, must be one of "follow" or "manual" ("error" won\'t be implemented since it does not make sense at the edge; use "manual" and check the response status code).',
      );
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  };
}

function jsonResponse(value = {}, init = {}) {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

/** Every message in an error's `cause` chain. */
function chainMessages(error) {
  const messages = [];
  for (let current = error; current; current = current.cause)
    messages.push(`${current.name}: ${current.message}`);
  return messages;
}

function restoreGlobalFetch(original) {
  globalThis.fetch = original;
}

/* -------------------------------------------------------------------------- */
/* The fake is as strict as it claims                                         */
/* -------------------------------------------------------------------------- */

test("the strict fake rejects a method call and redirect: error, as workerd does", async () => {
  const strict = strictFetch(async () => new Response("ok"));
  await assert.doesNotReject(async () => strict("https://example.com"));
  const holder = { fetch: strict };
  assert.throws(
    () => holder.fetch("https://example.com"),
    /Illegal invocation/,
  );
  assert.throws(
    () => strict("https://example.com", { redirect: "error" }),
    /Invalid redirect value/,
  );
});

/* -------------------------------------------------------------------------- */
/* Break 2: the fetch is only ever called as a free function                   */
/* -------------------------------------------------------------------------- */

test("ProviderHttpClient calls an injected fetch as a free function", async () => {
  const calls = [];
  const client = createHttpClient({
    baseUrl: "https://api.kinsta.com/v2",
    providerLabel: "Kinsta",
    fetch: strictFetch(async () => jsonResponse({ ok: true }), calls),
  });
  assert.deepEqual(await client.json({ path: "/validate" }), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.kinsta.com/v2/validate");
});

test("ProviderHttpClient reaches the global fetch as a free function when none is injected", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = strictFetch(async () => jsonResponse({ ok: 1 }), calls);
  try {
    const client = createHttpClient({
      baseUrl: "https://api.kinsta.com/v2",
      providerLabel: "Kinsta",
    });
    assert.deepEqual(await client.json({ path: "/validate" }), { ok: 1 });
    assert.equal(calls.length, 1);
  } finally {
    restoreGlobalFetch(original);
  }
});

test("the provisioning seam calls the global fetch as a free function", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = strictFetch(async () => new Response("{}"), calls);
  try {
    // `globalHttpFetch` stored on an object and called as its method must still
    // work: it is an arrow that reaches `fetch` as a plain function.
    const seam = { fetch: globalHttpFetch };
    const response = await seam.fetch("https://example.com/", {});
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
  } finally {
    restoreGlobalFetch(original);
  }
});

function factoryFor(kind, calls) {
  const id = "f".repeat(64);
  return createHostingClientFactory({
    store: {
      requireHostingProfile: async () => ({
        name: "profile",
        profile: {
          provider: kind,
          credential: storedCredential(id),
          companyId:
            kind === "whm"
              ? "root"
              : kind === "xcloud"
                ? "00000000-0000-4000-8000-000000000002"
                : "identity-1",
          ...(kind === "plesk"
            ? { apiBaseUrl: "https://panel.example.com:8443" }
            : kind === "cpanel"
              ? { apiBaseUrl: "https://panel.example.com:2083" }
              : kind === "whm"
                ? { apiBaseUrl: "https://panel.example.com:2087" }
                : {}),
        },
      }),
    },
    registry: PROVIDER_REGISTRY,
    resolver: {
      resolve: async () =>
        new SecretValue("workerd-fake-secret", "stored", "stored:x"),
    },
    // No `http.fetch`: the global (strict) fetch is what every client reaches.
    http: { retry: { maxAttempts: 1 } },
    audit: (event) => calls.push(event),
  });
}

test("every provider adapter reaches the global fetch without Illegal invocation", async () => {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = strictFetch(async () => jsonResponse({}), seen);
  try {
    for (const kind of PROVIDER_KINDS) {
      const audit = [];
      const before = seen.length;
      const client = await factoryFor(kind, audit).clientFromProfile("profile");
      for (const call of [
        () => client.validate(),
        () => client.listSites({ includeEnvironments: false }),
      ]) {
        try {
          await call();
        } catch (error) {
          // A provider may reject the empty `{}` it was answered with; what
          // must never appear anywhere in the chain is the platform fault.
          for (const message of chainMessages(error))
            assert.ok(
              !/Illegal invocation|Invalid redirect value/.test(message),
              `${kind}: ${message}`,
            );
        }
      }
      assert.ok(seen.length > before, `${kind} made a request`);
      assert.ok(
        audit.every((event) => event.outcome === "ok"),
        `${kind} was audited as ok`,
      );
    }
  } finally {
    restoreGlobalFetch(original);
  }
});

test("a fetch that throws a platform fault stays visible in the error chain and the diagnostic", async () => {
  const diagnostics = [];
  const client = createHttpClient({
    baseUrl: "https://api.kinsta.com/v2",
    providerLabel: "Kinsta",
    retry: { maxAttempts: 1 },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    fetch: () => {
      throw new TypeError("Illegal invocation: wrong receiver");
    },
  });
  const error = await client.json({ path: "/validate" }).then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "network_error");
  // The message stays generic; the real cause survives behind it.
  assert.match(error.message, /could not be reached/);
  assert.ok(
    chainMessages(error).some((m) => /TypeError: Illegal invocation/.test(m)),
  );
  const failure = diagnostics.find((d) => d.phase === "failure");
  assert.match(failure.cause, /^TypeError: Illegal invocation/);
});

test("a diagnostic never repeats text from an unrecognised cause", async () => {
  const diagnostics = [];
  const client = createHttpClient({
    baseUrl: "https://api.kinsta.com/v2",
    providerLabel: "Kinsta",
    retry: { maxAttempts: 1 },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    fetch: () => {
      throw new TypeError(
        "fetch failed: https://api.kinsta.com/x?token=SECRET",
      );
    },
  });
  await client.json({ path: "/validate" }).catch(() => undefined);
  assert.ok(!JSON.stringify(diagnostics).includes("SECRET"));
  assert.equal(
    diagnostics.find((d) => d.phase === "failure").cause,
    "TypeError",
  );
});

/* -------------------------------------------------------------------------- */
/* Break 1: redirect: "error"                                                 */
/* -------------------------------------------------------------------------- */

const ZIP = Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3, 4]);
const OBJECT_STORE_URL =
  "https://nbg1.your-objectstorage.com/ooo-zips-free/novamira/versions/novamira-1.12.4.zip";

test("the archive download uses redirect: manual on both hops and succeeds under workerd's rules", async () => {
  const calls = [];
  const fetcher = strictFetch(async (url, init) => {
    assert.equal(init.redirect, "manual");
    return url.startsWith("https://license.dynamic.ooo/")
      ? new Response(null, {
          status: 302,
          headers: { location: OBJECT_STORE_URL },
        })
      : new Response(ZIP);
  }, calls);
  const bytes = await downloadNovamiraArchive(
    fetcher,
    AbortSignal.timeout(5_000),
    "Test",
  );
  assert.deepEqual([...bytes], [...ZIP]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.init.redirect === "manual"));
});

test("a redirect on a transfer that did not ask for one is a failure, and its Location is never fetched", async () => {
  const calls = [];
  const fetcher = strictFetch(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/steal" },
      }),
    calls,
  );
  const error = await providerTransfer(
    fetcher,
    "https://upload.example.com/file",
    { method: "PUT" },
    "Hostinger",
  ).then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "provider_error");
  assert.match(error.message, /redirect, which is never followed \(HTTP 302\)/);
  assert.equal(calls.length, 1, "the Location was not requested");
});

test("the second archive hop may not redirect either", async () => {
  const calls = [];
  const fetcher = strictFetch(
    async (url) =>
      url.startsWith("https://license.dynamic.ooo/")
        ? new Response(null, {
            status: 302,
            headers: { location: OBJECT_STORE_URL },
          })
        : new Response(null, {
            status: 301,
            headers: { location: "https://evil.example.com/x.zip" },
          }),
    calls,
  );
  const error = await downloadNovamiraArchive(
    fetcher,
    AbortSignal.timeout(5_000),
    "Test",
  ).then(
    () => undefined,
    (reason) => reason,
  );
  assert.match(error.message, /redirect, which is never followed/);
  assert.equal(calls.length, 2);
});

test("a transfer failure keeps the real error as its cause without echoing it", async () => {
  const fault = new TypeError("Illegal invocation: wrong receiver");
  const error = await providerTransfer(
    () => {
      throw fault;
    },
    "https://upload.example.com/file?signature=SECRET",
    {},
    "Hostinger",
  ).then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.cause, fault);
  assert.ok(!error.message.includes("SECRET"));
  assert.ok(!error.message.includes("Illegal invocation"));
});

/* -------------------------------------------------------------------------- */
/* Static guards over src/                                                    */
/* -------------------------------------------------------------------------- */

/** Source with comments removed (strings and template literals are kept). */
function stripComments(source) {
  let out = "";
  let index = 0;
  const length = source.length;
  while (index < length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      while (index < length && source[index] !== "\n") index += 1;
    } else if (char === "/" && next === "*") {
      index += 2;
      while (
        index < length &&
        !(source[index] === "*" && source[index + 1] === "/")
      )
        index += 1;
      index += 2;
    } else if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      out += char;
      index += 1;
      while (index < length) {
        const current = source[index];
        out += current;
        index += 1;
        if (current === "\\") {
          out += source[index] ?? "";
          index += 1;
        } else if (current === quote) break;
        else if (current === "\n" && quote !== "`") break;
      }
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

function sourceFiles(directory) {
  const files = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name !== "static") files.push(...sourceFiles(path));
    } else if (name.endsWith(".ts")) files.push(path);
  }
  return files;
}

const SOURCES = sourceFiles(SRC).map((file) => ({
  file: relative(SRC, file),
  code: stripComments(readFileSync(file, "utf8")),
}));

test("the comment stripper keeps code and drops comments", () => {
  assert.equal(
    stripComments('a // redirect: "error"\nb /* process.env */ c'),
    "a \nb  c",
  );
  assert.ok(
    stripComments('const u = "https://x.y"; // c').includes("https://x.y"),
  );
});

test("no source file uses redirect: error, in any quoting", () => {
  assert.ok(SOURCES.length > 100, "the scan found the sources");
  const offenders = SOURCES.filter(({ code }) =>
    /redirect\s*:\s*["'`]error["'`]|["']redirect["']\s*:\s*["']error["']/.test(
      code,
    ),
  ).map(({ file }) => file);
  assert.deepEqual(offenders, []);
});

test("no source file stores the global fetch on an object or calls a fetch as a method", () => {
  const offenders = [];
  for (const { file, code } of SOURCES) {
    // `x = options.fetch ?? fetch` / `?? globalThis.fetch`: the global stored.
    if (/\?\?\s*(?:globalThis\.|self\.)?fetch\b(?!\s*\()/.test(code))
      offenders.push(`${file}: stores the global fetch`);
    // `this.fetchImplementation(...)`, `this.#transferFetch(...)`, `options.fetch(...)`
    if (/\bthis\.#?\w*[fF]etch\w*\s*\(/.test(code))
      offenders.push(`${file}: calls a stored fetch as a method`);
    if (/\bglobalThis\.fetch\s*\(/.test(code))
      offenders.push(`${file}: calls globalThis.fetch as a method`);
  }
  assert.deepEqual(offenders, []);
});

test("the hosting and egress layers read no process.env", () => {
  // Scoped to what this package owns; the integrator widens it to all of src/
  // once every package has landed.
  const owned = SOURCES.filter(
    ({ file }) =>
      /^(hosting|config|credentials|history|storage|output|cloudflare\/(egress|do))\b/.test(
        file,
      ) || /^provisioning\/(http|site-url)\.ts$/.test(file),
  );
  assert.ok(owned.length > 50);
  assert.deepEqual(
    owned
      .filter(({ code }) => /\bprocess\.env\b/.test(code))
      .map((f) => f.file),
    [],
  );
});
