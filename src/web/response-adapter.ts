// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Turns a {@link DashboardResponse} into a Web `Response`.
 *
 * This is the one place a response is built, which is what makes "every
 * response carries {@link SECURITY_HEADERS}" a property of the code rather than
 * a habit of the handlers: HTML pages, JSON envelopes, plain text, the 404, the
 * 405, the 413 and the error page all pass through here, and so does an event
 * stream (its headers are applied by `sse.ts`, which this module calls).
 *
 * **HEAD.** A `HEAD` request gets exactly the headers its `GET` would, including
 * the `Content-Length` of the body it does not send, and no body. A route that
 * would stream is never run for `HEAD`: the dispatcher answers `405` before it
 * gets here, and this module refuses a stream for `HEAD` again as a second line.
 *
 * **Extra headers** (`Allow` on a 405) are applied after the security headers
 * and may not replace one of them.
 */

import { CliError } from "../errors.js";
import { utf8Length } from "./bytes.js";
import { renderHtml } from "./html.js";
import {
  HTML_CACHE_CONTROL,
  HTML_CONTENT_TYPE,
  JSON_CONTENT_TYPE,
  jsonFailure,
  SECURITY_HEADERS,
  type DashboardResponse,
} from "./responses.js";
import { streamSse } from "./sse.js";

export interface ResponseAdapterOptions {
  /** The request's method; `HEAD` suppresses the body. */
  readonly method: string;
  /** The request's own signal; an event stream ends when it aborts. */
  readonly signal: AbortSignal;
  /** Aborts that signal: called when the client drops an event stream or it runs out of time. */
  readonly abort: () => void;
  /** Default time budget for an event stream that does not state its own. */
  readonly sseMaxDurationMs?: number;
  /** Keeps an event stream's handler alive past the end of the response; see `SseStreamOptions`. */
  readonly waitUntil?: (work: Promise<void>) => void;
  readonly onDiagnostic?: (label: string, payload: unknown) => void;
}

const SECURITY_HEADER_NAMES: ReadonlySet<string> = new Set(
  Object.keys(SECURITY_HEADERS).map((name) => name.toLowerCase()),
);

function buffered(
  status: number,
  contentType: string,
  body: string,
  extra: Readonly<Record<string, string>> | undefined,
  head: boolean,
): Response {
  const headers = new Headers(SECURITY_HEADERS);
  for (const [name, value] of Object.entries(extra ?? {})) {
    if (!SECURITY_HEADER_NAMES.has(name.toLowerCase()))
      headers.set(name, value);
  }
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", HTML_CACHE_CONTROL);
  if (head) {
    headers.set("Content-Length", String(utf8Length(body)));
    return new Response(null, { status, headers });
  }
  return new Response(body, { status, headers });
}

export function toWebResponse(
  result: DashboardResponse,
  options: ResponseAdapterOptions,
): Response {
  const head = options.method === "HEAD";
  switch (result.kind) {
    case "html":
      return buffered(
        result.status,
        HTML_CONTENT_TYPE,
        renderHtml(result.body),
        undefined,
        head,
      );
    case "json":
      return buffered(
        result.status,
        JSON_CONTENT_TYPE,
        `${JSON.stringify(result.envelope)}\n`,
        result.headers,
        head,
      );
    case "text":
      return buffered(
        result.status,
        result.contentType,
        result.body,
        undefined,
        head,
      );
    case "sse": {
      if (head) {
        return toWebResponse(
          jsonFailure(
            new CliError("usage_error", "That method is not allowed here."),
            405,
            { Allow: "GET" },
          ),
          options,
        );
      }
      const maxDurationMs = result.maxDurationMs ?? options.sseMaxDurationMs;
      return streamSse((stream) => result.run(stream), {
        signal: options.signal,
        onAbort: options.abort,
        ...(options.waitUntil === undefined
          ? {}
          : { waitUntil: options.waitUntil }),
        onError: (error) => {
          options.onDiagnostic?.("dashboard", {
            stream: "sse",
            code: error instanceof CliError ? error.code : "internal_error",
          });
        },
        ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
      });
    }
    default: {
      const unexpected: never = result;
      throw new CliError(
        "internal_error",
        `Unhandled dashboard response kind: ${String(unexpected)}.`,
      );
    }
  }
}
