// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The request as a dashboard route sees it: a plain value, not a `Request`.
 *
 * **What the Go did.** Every handler took `(w http.ResponseWriter, r
 * *http.Request)` and reached into it for whatever it needed, and the body was
 * read by `datastar.ReadSignals(r, &signals)` — which, in the Node SDK HQ links
 * against, accumulates the entire body into a string with no cap at all. On a
 * multi-user service that is an unbounded allocation reachable by any signed-in
 * user, so HQ reads the body itself.
 *
 * **What HQ does instead.** {@link DashboardRequest} is four fields and a
 * method. A route test builds one as an object literal — no `Request`, no header
 * casing to remember, because the keys are lower-cased here once. `body()` is
 * bounded at {@link MAX_REQUEST_BODY_BYTES} **while it is read** and memoized, so
 * a handler that reads it twice sees the same bytes rather than an empty stream
 * the second time (the same lesson `CommandIo.readStdin` learned).
 *
 * **The cap is enforced on the stream, not on a buffer.** A declared
 * `Content-Length` over the cap is refused without reading a byte. Otherwise the
 * body stream is read chunk by chunk, the running total is checked before a chunk
 * is kept, and the reader is cancelled the moment the total passes the cap — so a
 * 10 MiB upload costs this process about one cap's worth of bytes, never the
 * upload. Nothing past the cap is ever retained.
 *
 * **The body is where secrets travel.** A dashboard credential field posts its
 * value in the request body and nowhere else — never a query string, never a
 * URL, never a header. Nothing here logs, stores, or echoes the body, and the
 * oversized-body error names a byte count and nothing else.
 */

import { CliError } from "../errors.js";
import { asRecord } from "../json.js";

/** 256 KiB. A signal post is a few hundred bytes; this is slack, not a budget. */
export const MAX_REQUEST_BODY_BYTES = 262_144;

export interface DashboardRequest {
  /** Upper-cased. */
  readonly method: string;
  /** Percent-decoded, query stripped. */
  readonly path: string;
  readonly query: URLSearchParams;
  /** Keys lower-cased. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /**
   * Aborts when the client goes away (or the stream outlives its time budget).
   *
   * It is **required** rather than optional so that a looping handler cannot
   * forget to honour it: a synthesized request in a test passes
   * `new AbortController().signal`, which simply never aborts.
   */
  readonly signal: AbortSignal;
  /** Bounded and memoized: a second call returns the first call's value. */
  body(): Promise<string>;
}

/**
 * Errors raised because a body exceeded the cap.
 *
 * The dispatcher answers those with HTTP 413 rather than the 400 the
 * `usage_error` code maps to. A `WeakSet` rather than a `CliError` subclass
 * keeps the taxonomy a closed union of codes — the repository's rule — and
 * keeps the marker out of the failure envelope, where it would be noise.
 */
const OVERSIZED_BODIES = new WeakSet<CliError>();

export function isBodyTooLarge(error: unknown): boolean {
  return error instanceof CliError && OVERSIZED_BODIES.has(error);
}

function bodyTooLarge(): CliError {
  const error = new CliError(
    "usage_error",
    `The dashboard request body exceeds the ${String(MAX_REQUEST_BODY_BYTES)} byte limit.`,
  );
  OVERSIZED_BODIES.add(error);
  return error;
}

/**
 * Percent-decode once.
 *
 * A malformed escape is not an error here: the undecodable path simply matches
 * no route and becomes a 404.
 */
function decodePath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function lowerCasedHeaders(
  source: Headers,
): Readonly<Record<string, string | undefined>> {
  const headers: Record<string, string | undefined> = Object.create(
    null,
  ) as Record<string, string | undefined>;
  // `Headers` already lower-cases names and joins repeated fields with ", ".
  source.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return headers;
}

/** Stop the sender without waiting for it: a misbehaving source must not hold the 413. */
function discard(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader.cancel().catch(() => undefined);
}

/**
 * Read at most {@link MAX_REQUEST_BODY_BYTES}, then stop.
 *
 * Nothing beyond the cap is ever buffered: a chunk that would take the total over
 * the cap is dropped unread, the reader is cancelled, and the accumulated chunks
 * go out of scope with the rejection.
 */
async function readBoundedBody(request: Request): Promise<string> {
  const stream = request.body;
  if (stream === null) return "";
  const reader = stream.getReader();
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    /^[0-9]+$/.test(declared) &&
    Number(declared) > MAX_REQUEST_BODY_BYTES
  ) {
    discard(reader);
    throw bodyTooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REQUEST_BODY_BYTES) {
      discard(reader);
      throw bodyTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/**
 * Adapt one Web `Request`. The only place a `Request` is read.
 *
 * `signal` is what the handlers watch; the caller owns it (it is the client
 * disconnect combined with the stream's time budget, see `app.ts`), so this
 * module never reaches for `request.signal`.
 */
export function dashboardRequestFrom(
  request: Request,
  signal: AbortSignal,
): DashboardRequest {
  const target = new URL(request.url);
  let pending: Promise<string> | undefined;
  return {
    method: request.method.toUpperCase(),
    path: decodePath(target.pathname),
    query: target.searchParams,
    headers: lowerCasedHeaders(request.headers),
    signal,
    body() {
      pending ??= readBoundedBody(request);
      return pending;
    },
  };
}

/**
 * The body parsed as a Datastar signal record.
 *
 * Datastar posts a JSON object; anything else is a client that is not the
 * dashboard's own page, and is refused rather than coerced.
 */
export async function readSignals(
  request: DashboardRequest,
): Promise<Readonly<Record<string, unknown>>> {
  const text = await request.body();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text === "" ? "null" : text);
  } catch {
    throw new CliError(
      "schema_validation_failed",
      "The dashboard request body is not valid JSON.",
    );
  }
  const record = asRecord(parsed);
  if (record === undefined) {
    throw new CliError(
      "schema_validation_failed",
      "The dashboard request body must be a JSON object of Datastar signals.",
    );
  }
  return record;
}
