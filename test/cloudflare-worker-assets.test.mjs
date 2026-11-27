// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The gated static assets, ported from the desktop dashboard's asset tests
 * (test/web-server-contract.test.mjs): content types, strong ETag, `no-cache`,
 * HEAD, 304, traversal and off-allowlist paths, the method check. New here: the
 * session gate, the allowlist-versus-shipped-files check, caching, and the
 * behaviour when the `ASSETS` binding misbehaves.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  ASSET_CACHE_CONTROL,
  GATED_ASSETS,
  createAssetServer,
  safeAssetPath,
} from "../dist/cloudflare/assets.js";
import { SECURITY_HEADERS } from "../dist/cloudflare/http/guards.js";
import {
  PUBLIC_ORIGIN,
  fakeAssets,
  createWorld,
} from "./cloudflare-worker-support.mjs";
import { cookieString } from "./helpers/mock-entra.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const STATIC_DIR = join(ROOT, "src", "web", "static");

function filesUnder(directory, prefix = "") {
  const out = [];
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    if (statSync(full).isDirectory()) {
      out.push(...filesUnder(full, `${prefix}${name}/`));
    } else {
      out.push(`${prefix}${name}`);
    }
  }
  return out.sort();
}

async function sourceBytes(path) {
  return path === "third-party-notices.txt"
    ? Buffer.from("generated notices\n")
    : readFile(join(STATIC_DIR, path));
}

function etagOf(bytes) {
  return `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
}

function server(assets = fakeAssets(), onError) {
  return createAssetServer({
    fetcher: assets,
    origin: PUBLIC_ORIGIN,
    ...(onError ? { onError } : {}),
  });
}

const get = (path, init = {}) => new Request(`${PUBLIC_ORIGIN}${path}`, init);

test("every allowlisted asset is served with its content type, no-cache and a strong ETag", async () => {
  const serve = server();
  for (const asset of GATED_ASSETS) {
    const response = await serve(get(`/assets/${asset.path}`));
    assert.equal(response.status, 200, asset.path);
    assert.equal(
      response.headers.get("content-type"),
      asset.contentType,
      asset.path,
    );
    assert.equal(response.headers.get("cache-control"), ASSET_CACHE_CONTROL);
    assert.equal(ASSET_CACHE_CONTROL, "no-cache");
    const source = await sourceBytes(asset.path);
    const body = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(body, source, asset.path);
    assert.equal(response.headers.get("etag"), etagOf(source), asset.path);
    assert.equal(
      response.headers.get("content-length"),
      String(source.length),
      asset.path,
    );
    assert.equal(
      response.headers.get("content-disposition"),
      null,
      "the desktop code set none either",
    );
  }
});

test("the allowlist is exactly what the build ships (plus the generated notices)", () => {
  const shipped = new Set(filesUnder(STATIC_DIR));
  shipped.add("third-party-notices.txt");
  assert.deepEqual(
    GATED_ASSETS.map((asset) => asset.path).sort(),
    [...shipped].sort(),
  );
  // When the WEB package's copy step has produced the binding's directory, the
  // same must hold there.
  const publicAssets = join(ROOT, "public", "assets");
  if (existsSync(publicAssets)) {
    assert.deepEqual(
      filesUnder(publicAssets).sort(),
      GATED_ASSETS.map((asset) => asset.path).sort(),
      "public/assets/** is exactly the allowlist",
    );
  }
  for (const asset of GATED_ASSETS) {
    assert.match(asset.contentType, /^(text\/|image\/|font\/)/u, asset.path);
    assert.ok(
      !asset.path.startsWith("/") && !asset.path.includes(".."),
      asset.path,
    );
  }
});

test("HEAD keeps the headers and drops the body; If-None-Match answers 304", async () => {
  const serve = server();
  const full = await serve(get("/assets/app.css"));
  const head = await serve(get("/assets/app.css", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(
    head.headers.get("content-type"),
    full.headers.get("content-type"),
  );
  assert.equal(
    head.headers.get("content-length"),
    full.headers.get("content-length"),
  );
  assert.equal(head.headers.get("etag"), full.headers.get("etag"));
  assert.equal(await head.text(), "");

  const etag = full.headers.get("etag");
  for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
    const cached = await serve(
      get("/assets/app.css", { headers: { "if-none-match": header } }),
    );
    assert.equal(cached.status, 304, header);
    assert.equal(await cached.text(), "");
    assert.equal(cached.headers.get("etag"), etag);
    assert.equal(cached.headers.get("cache-control"), "no-cache");
  }
  const stale = await serve(
    get("/assets/app.css", {
      headers: { "if-none-match": '"0000000000000000"' },
    }),
  );
  assert.equal(stale.status, 200, "a different ETag is a full response");

  const headCached = await serve(
    get("/assets/app.css", {
      method: "HEAD",
      headers: { "if-none-match": etag },
    }),
  );
  assert.equal(headCached.status, 304);
});

test("traversal and off-allowlist paths are 404 and never reach the ASSETS binding", async () => {
  const assets = fakeAssets();
  const serve = server(assets);
  for (const path of [
    "/assets/../../package.json",
    "/assets/..%2f..%2fpackage.json",
    "/assets/%2e%2e/%2e%2e/package.json",
    "/assets/%252e%252e/x",
    "/assets/fonts/../../../etc/passwd",
    "/assets/fonts/..%2fapp.css",
    "/assets/app.css%00.png",
    "/assets/app.css/",
    "/assets//app.css",
    "/assets/fonts/",
    "/assets/nope.js",
    "/assets/",
    "/assets/.hidden",
    "/assets/fonts/.hidden",
    "/assets/..%5c..%5cpackage.json",
    "/assets/%E0%A4%A",
    "/assets/APP.CSS",
    "/assets/app.css.map",
    "/assets/index.html",
  ]) {
    const response = await serve(get(path));
    assert.equal(response.status, 404, path);
    assert.equal((await response.json()).code, "not_found", path);
  }
  assert.deepEqual(
    assets.state.calls,
    [],
    "the binding was never called for a path outside the list",
  );
});

test("safeAssetPath decodes once and rejects NUL, backslash, empty and dot segments", () => {
  assert.equal(safeAssetPath("/assets/app.css"), "app.css");
  assert.equal(
    safeAssetPath("/assets/fonts/montserrat-var.woff2"),
    "fonts/montserrat-var.woff2",
  );
  assert.equal(safeAssetPath("/assets/app%2ecss"), "app.css");
  for (const bad of [
    "/assets/",
    "/assets/a//b",
    "/assets/./a",
    "/assets/../a",
    "/assets/%2e%2e/a",
    "/assets/a%00",
    "/assets/a%5cb",
    "/assets/.x",
    "/other/app.css",
    "assets/app.css",
    "/assets/%E0%A4%A",
  ]) {
    assert.equal(safeAssetPath(bad), null, bad);
  }
});

test("only GET and HEAD are allowed: anything else is 405 with Allow", async () => {
  const serve = server();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const response = await serve(get("/assets/app.css", { method, body: "x" }));
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
    assert.equal((await response.json()).error.code, "usage_error");
  }
});

test("the binding is read once per path and then served from memory", async () => {
  const assets = fakeAssets();
  const serve = server(assets);
  for (let index = 0; index < 4; index += 1) {
    await (await serve(get("/assets/app.css"))).arrayBuffer();
  }
  await (await serve(get("/assets/datastar.js"))).arrayBuffer();
  assert.deepEqual(assets.state.calls, [
    "GET /assets/app.css",
    "GET /assets/datastar.js",
  ]);
});

test("a binding that fails, misses or answers nothing is a generic 500 that names no path", async () => {
  const kinds = [];
  for (const [label, arrange] of [
    ["missing", (assets) => assets.state.missing.add("app.css")],
    ["server error", (assets) => assets.state.status.set("app.css", 500)],
  ]) {
    const assets = fakeAssets();
    arrange(assets);
    const serve = server(assets, (kind) => kinds.push(kind));
    const response = await serve(get("/assets/app.css"));
    assert.equal(response.status, 500, label);
    const text = await response.text();
    assert.ok(!text.includes("app.css"), label);
  }
  const throwing = server(
    { fetch: () => Promise.reject(new Error("binding down SENTINEL")) },
    (kind) => kinds.push(kind),
  );
  const failed = await throwing(get("/assets/app.css"));
  assert.equal(failed.status, 500);
  assert.ok(!(await failed.text()).includes("SENTINEL"));
  const empty = server(
    { fetch: () => Promise.resolve(new Response("", { status: 200 })) },
    (kind) => kinds.push(kind),
  );
  assert.equal((await empty(get("/assets/app.css"))).status, 500);
  const huge = server(
    {
      fetch: () =>
        Promise.resolve(
          new Response(new Uint8Array(4 * 1024 * 1024 + 1), { status: 200 }),
        ),
    },
    (kind) => kinds.push(kind),
  );
  assert.equal((await huge(get("/assets/app.css"))).status, 500);
  assert.deepEqual(kinds, [
    "asset_missing",
    "asset_missing",
    "asset_missing",
    "asset_missing",
    "asset_too_large",
  ]);
});

/* -------------------------------------------------------------------------- */
/* Through the pipeline: gated by the session, with the security headers       */
/* -------------------------------------------------------------------------- */

test("assets are only served to a signed-in browser, with nosniff and the other security headers", async () => {
  const world = await createWorld();
  const anonymous = await world.pipeline(world.xhr("/assets/app.css"));
  assert.equal(anonymous.status, 401);
  const forged = await world.pipeline(
    world.xhr("/assets/app.css", {
      headers: { cookie: "__Host-hq_session=forged" },
    }),
  );
  assert.equal(forged.status, 401);
  assert.deepEqual(
    world.assets.state.calls,
    [],
    "the binding is untouched without a session",
  );
  assert.deepEqual(world.stub.calls, []);

  const cookies = await world.signedInCookies();
  for (const asset of GATED_ASSETS) {
    const response = await world.pipeline(
      world.xhr(`/assets/${asset.path}`, {
        headers: { cookie: cookieString(cookies) },
      }),
    );
    assert.equal(response.status, 200, asset.path);
    assert.equal(response.headers.get("content-type"), asset.contentType);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "no-cache");
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(response.headers.get(name), value, `${asset.path}: ${name}`);
    }
    await response.arrayBuffer();
  }
  const etag = (
    await world.pipeline(world.xhr("/assets/app.css", { cookies }))
  ).headers.get("etag");
  const revalidated = await world.pipeline(
    world.xhr("/assets/app.css", {
      cookies,
      headers: { "if-none-match": etag },
    }),
  );
  assert.equal(revalidated.status, 304);
  assert.deepEqual(
    world.stub.calls.filter((call) => call.name === "fetch"),
    [],
    "assets never wake the Durable Object",
  );
  // (A literal `/assets/../x` is normalised to `/x` by the URL parser before the
  // Worker sees it; the encoded forms are what reach the asset server.)
  for (const path of ["/assets/..%2f..%2fx", "/assets/nope"]) {
    const response = await world.pipeline(world.xhr(path, { cookies }));
    assert.equal(response.status, 404, path);
  }
});
