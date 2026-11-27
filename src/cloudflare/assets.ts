// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The gated static assets (DESIGN §3, `assets.run_worker_first = true`).
 *
 * The Worker, not the platform, answers `/assets/*`: it runs the host, origin and
 * session checks first and only then reads the file from the `ASSETS` binding
 * (the build's `public/assets/**`). That keeps the application's code, styles and
 * fonts private to signed-in members, and lets this module reproduce, byte for
 * byte, what the desktop dashboard's `src/web/static.ts` did:
 *
 * - **An allowlist, not a file server.** {@link GATED_ASSETS} is a frozen
 *   constant with each path's content type. A path outside it is a 404 *before*
 *   the binding is called, so directory listings and the whole traversal
 *   surface never open. The traversal guard runs anyway (defence in depth, and
 *   because the list is data a later edit could widen): the path is decoded
 *   once, then rejected for a NUL, a backslash, an empty segment or any
 *   segment that starts with a dot. `/assets/../x`, `/assets/..%2fx`,
 *   `/assets/%2e%2e/x` and `/assets/app.css%00.png` are all 404.
 * - **Revalidate, never serve stale.** `Cache-Control: no-cache` plus a strong
 *   `ETag` (the first 16 hex digits of the SHA-256 of the bytes, quoted), because
 *   the URLs are not content-hashed. `If-None-Match` answers 304; `HEAD` gets
 *   identical headers, `Content-Length` included, and no body.
 * - **`GET` and `HEAD` only.** Anything else is 405 with `Allow: GET, HEAD`.
 * - `X-Content-Type-Options: nosniff` and the other security headers are added
 *   by the pipeline's `finalizeResponse` like for every response.
 *
 * The list is duplicated from `src/web/static.ts` (it cannot be imported: that
 * module reads the file system) and a contract test compares it with the files
 * the build ships. The desktop code set no `Content-Disposition` on any asset;
 * the optional field is kept so that a future download-style asset can.
 *
 * Bytes are read once per path from the binding and kept for the isolate's life
 * (about 145 KB in total); a deploy replaces the isolate.
 */

import { hexEncode } from "./auth/encoding.js";
import { jsonError, notFoundResponse } from "./worker/responses.js";

export const ASSET_PREFIX = "/assets/";
export const ASSET_CACHE_CONTROL = "no-cache";

export interface GatedAsset {
  /** Path relative to `/assets/`, always with `/` separators. */
  readonly path: string;
  readonly contentType: string;
  readonly contentDisposition?: string;
}

/** The complete allowlist of served paths (the build's `public/assets/**`). */
export const GATED_ASSETS: readonly GatedAsset[] = Object.freeze([
  { path: "third-party-notices.txt", contentType: "text/plain; charset=utf-8" },
  { path: "app.css", contentType: "text/css; charset=utf-8" },
  { path: "datastar.js", contentType: "text/javascript; charset=utf-8" },
  { path: "relative-time.js", contentType: "text/javascript; charset=utf-8" },
  { path: "sites-filter.js", contentType: "text/javascript; charset=utf-8" },
  { path: "ui-feedback.js", contentType: "text/javascript; charset=utf-8" },
  { path: "novamira-hq-logo-white.svg", contentType: "image/svg+xml" },
  { path: "fonts/montserrat-var.woff2", contentType: "font/woff2" },
  {
    path: "fonts/montserrat-OFL.txt",
    contentType: "text/plain; charset=utf-8",
  },
  { path: "fonts/jetbrains-mono-var.woff2", contentType: "font/woff2" },
  {
    path: "fonts/jetbrains-mono-OFL.txt",
    contentType: "text/plain; charset=utf-8",
  },
] as const satisfies readonly GatedAsset[]);

const ASSETS_BY_PATH: ReadonlyMap<string, GatedAsset> = new Map(
  GATED_ASSETS.map((asset) => [asset.path, asset] as const),
);

/** The bound `ASSETS` service: only `fetch` is used. */
export interface AssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

/** No shipped asset is anywhere near this; a bigger answer is a broken build. */
const MAX_ASSET_BYTES = 4 * 1024 * 1024;

/**
 * Decode the path once and reject the shapes a path must not have before it is
 * compared with anything. Returns the relative, allowlist-ready path or `null`.
 */
export function safeAssetPath(urlPath: string): string | null {
  if (!urlPath.startsWith(ASSET_PREFIX)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.slice(ASSET_PREFIX.length));
  } catch {
    return null;
  }
  if (decoded === "" || decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }
  const segments = decoded.split("/");
  for (const segment of segments) {
    if (segment === "" || segment.startsWith(".")) {
      return null;
    }
  }
  return segments.join("/");
}

function matchesEtag(header: string | null, etag: string): boolean {
  if (header === null) {
    return false;
  }
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value.replace(/^W\//u, "") === etag;
  });
}

interface CachedAsset {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly etag: string;
}

export interface AssetServerOptions {
  readonly fetcher: AssetsFetcher;
  /** The canonical public origin; the binding is addressed at this origin. */
  readonly origin: string;
  /** Called with a classification (never a path or a message) on a broken build. */
  readonly onError?: (kind: "asset_missing" | "asset_too_large") => void;
}

export type AssetServer = (request: Request) => Promise<Response>;

export function createAssetServer(options: AssetServerOptions): AssetServer {
  const cache = new Map<string, CachedAsset>();

  async function load(asset: GatedAsset): Promise<CachedAsset | null> {
    const cached = cache.get(asset.path);
    if (cached !== undefined) {
      return cached;
    }
    let response: Response;
    try {
      response = await options.fetcher.fetch(
        new Request(`${options.origin}${ASSET_PREFIX}${asset.path}`, {
          method: "GET",
        }),
      );
    } catch {
      options.onError?.("asset_missing");
      return null;
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      options.onError?.("asset_missing");
      return null;
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) {
      options.onError?.("asset_missing");
      return null;
    }
    if (buffer.byteLength > MAX_ASSET_BYTES) {
      options.onError?.("asset_too_large");
      return null;
    }
    const bytes = new Uint8Array(buffer);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const entry: CachedAsset = {
      bytes,
      etag: `"${hexEncode(new Uint8Array(digest)).slice(0, 16)}"`,
    };
    cache.set(asset.path, entry);
    return entry;
  }

  return async function serveAsset(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonError(405, "usage_error", "Method not allowed.", {
        headers: { Allow: "GET, HEAD" },
      });
    }
    const relative = safeAssetPath(new URL(request.url).pathname);
    const asset = relative === null ? undefined : ASSETS_BY_PATH.get(relative);
    if (asset === undefined) {
      return notFoundResponse();
    }
    const loaded = await load(asset);
    if (loaded === null) {
      return jsonError(
        500,
        "internal_error",
        "A dashboard asset is missing from the installed build.",
      );
    }
    const headers = new Headers({
      "Content-Type": asset.contentType,
      "Content-Length": String(loaded.bytes.byteLength),
      "Cache-Control": ASSET_CACHE_CONTROL,
      ETag: loaded.etag,
    });
    if (asset.contentDisposition !== undefined) {
      headers.set("Content-Disposition", asset.contentDisposition);
    }
    if (matchesEtag(request.headers.get("if-none-match"), loaded.etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(request.method === "HEAD" ? null : loaded.bytes, {
      status: 200,
      headers,
    });
  };
}
