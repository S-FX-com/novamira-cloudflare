// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard's Server-Sent Events surface: a three-method interface, and the
 * one module in HQ that imports `@starfederation/datastar-sdk`.
 *
 * **What the Go did.** `server.go` handed
 * `datastar.NewSSE(w, r)` straight to every handler, so the SDK's whole API —
 * `ExecuteScript`, `RemoveFragments`, `MarshalAndPatchSignals`, the option
 * functions — was in scope at thirty call sites, and the `#` in
 * `WithSelectorID("#main")` was written by the caller each time (or, in
 * `datastar-go`'s helper form, added by the library; the two spellings coexisted
 * in the same file).
 *
 * **What HQ does instead.** Views and route handlers see {@link SseStream}:
 * `patchElements`, `patchSignals`, `close`, and nothing else. No SDK type
 * appears in any exported signature here, so the SDK is replaceable and, more
 * usefully, unreachable — conventions rule 12 asserts by scanning the source
 * tree that no other module imports it. `patchElements` takes a
 * {@link PatchSelectorId} from the catalog and prepends the `#` itself, so the
 * id in `patches.ts`, the `id=` in the markup and the `data: selector` line on
 * the wire are one value that cannot drift.
 *
 * **Three SDK methods are deliberately not exposed.** `executeScript` injects an
 * inline `<script>`, which the dashboard's CSP forbids anyway (`script-src
 * 'self' 'unsafe-eval'`, never `'unsafe-inline'`); `removeElements` and
 * `removeSignals` have no use in HQ. Narrowing the surface is the point of the
 * wrapper, not an accident of what was needed first.
 *
 * **`ServerSentEventGenerator.readSignals` is not used either.** It reads the
 * request body with `request.json()`, unbounded. `src/web/request.ts` reads the
 * body itself under a 256 KiB cap.
 *
 * **The Web generator.** The SDK's `/web` build is the Web-standards one:
 * `ServerSentEventGenerator.stream(onStart, options)` returns a `Response` whose
 * body is a `ReadableStream`, and every `patch*` call enqueues one chunk. It
 * streams incrementally in workerd (docs/hosted/PROBES.md) and in Node, and
 * nothing here buffers: a patch is written the moment the handler makes it.
 *
 * **Wire compatibility with Go.** The SDK suppresses datalines whose value
 * equals the protocol default (`DefaultMapping`), so an `outer` patch emits no
 * `data: mode` line at all and an `inner` patch emits `data: mode inner` — byte
 * for byte what `datastar-go` produced.
 *
 * **Lifetime.** The SDK enqueues unguarded, so a patch after the stream has
 * ended would throw into a handler that is itself in the middle of reporting an
 * error. {@link SseStream} therefore turns every method into a no-op once the
 * stream is closed, cancelled, aborted or out of time. A stream ends when the
 * handler returns, when it calls `close()`, when the client goes away (the
 * response body is cancelled), when `signal` aborts, or when `maxDurationMs`
 * runs out; the last two and the cancel also fire `onAbort`, which is how the
 * owner of the request's `AbortSignal` learns that a loop must stop. The SDK
 * itself only ever closes the body once, after `onStart` settles, so ending is
 * "settle the promise", never a second `controller.close()`.
 *
 * **Headers.** The SDK supplies `Content-Type: text/event-stream` and
 * `Cache-Control: no-cache` (an event stream is not cacheable in any case);
 * `Pragma: no-cache` is added for the same reason a proxy might still be
 * listening, and the dashboard's security headers ride along on the same
 * `responseInit`.
 */

import { ServerSentEventGenerator } from "@starfederation/datastar-sdk/web";

import type { JsonValue } from "./expr.js";
import { renderHtml, type Html } from "./html.js";
import type { PatchMode, PatchSelectorId } from "./patches.js";
import { SECURITY_HEADERS } from "./responses.js";

/** Where a fragment goes: a catalogued element id and a patch mode. */
export interface SsePatchTarget {
  readonly selectorId: PatchSelectorId;
  readonly mode: PatchMode;
}

/** Everything routes and views may know about SSE. */
export interface SseStream {
  /** Patch `markup` into `#${target.selectorId}`; the `#` is added here. */
  patchElements(markup: Html, target: SsePatchTarget): void;
  /** RFC 7386 merge-patch over the client's signal store. */
  patchSignals(values: Readonly<Record<string, JsonValue>>): void;
  /** End the response. Idempotent. */
  close(): void;
}

export type SseHandler = (stream: SseStream) => Promise<void> | void;

export interface SseStreamOptions {
  /** Close the stream cleanly once this many milliseconds have passed. */
  readonly maxDurationMs?: number;
  /**
   * The request's own signal. When it aborts the stream ends; the owner is the
   * one that aborts it, so `onAbort` is not called for it.
   */
  readonly signal?: AbortSignal;
  /**
   * The stream ended without the handler finishing: the client went away or the
   * time budget ran out. Called at most once.
   */
  readonly onAbort?: () => void;
  /**
   * The handler threw. Handlers catch their own errors and patch a notice, so
   * reaching here is a bug; the stream is closed and this is told, nothing more.
   */
  readonly onError?: (error: unknown) => void;
  /**
   * Hand the running handler to the platform so it is not cut short when the
   * response ends. The handler of a mutation route does its work *inside* the
   * stream (a save, a validation, a repaint); a client that closes its tab
   * mid-way must not abandon that work half done. The promise settles when the
   * handler has finished and never rejects. In a Durable Object this is
   * `(work) => ctx.waitUntil(work)`.
   */
  readonly waitUntil?: (work: Promise<void>) => void;
}

/**
 * Remove every carriage return before it reaches the SDK.
 *
 * The SDK splits a value on line feed only before prefixing `data: `, but
 * browsers treat a bare `\r`, an `\r\n` pair or a lone `\n` alike as a SSE line
 * delimiter. A `\r` therefore survives the SDK's `split("\n")`, reaches the wire
 * inside what looks like one `data:` line, and is re-interpreted by the browser
 * as the start of a field or event the sender never wrote. Stripping `\r` here —
 * after escaping and rendering, and before framing — turns `\r\n` into `\n`
 * (still a data-line split) and removes a lone `\r` outright, so neither can
 * select its own field or event. This is the only module that can touch both
 * sides of the boundary: it renders, normalizes, and frames in one place.
 */
function normalizeSseValue(value: string): string {
  return value.replaceAll("\r", "");
}

/**
 * Run `handler` over an event stream and return the `Response` that carries it.
 *
 * The handler starts immediately and runs concurrently with the body being read.
 * The returned `Response` is the only thing the caller needs; it carries
 * {@link SECURITY_HEADERS}.
 */
export function streamSse(
  handler: SseHandler,
  options: SseStreamOptions = {},
): Response {
  let closed = false;
  let release: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    release = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onSignal = (): void => {
    finish();
  };
  const finish = (): void => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onSignal);
    release();
  };
  /** The stream ended before the handler said it was done. */
  const abandon = (): void => {
    if (closed) return;
    finish();
    options.onAbort?.();
  };

  return ServerSentEventGenerator.stream(
    async (generator) => {
      /**
       * Enqueue one event. The only failure an enqueue has is a controller the
       * consumer already closed (a `TypeError`), which means "stop", not "bug";
       * everything else is the handler's to see.
       */
      const write = (emit: () => void): void => {
        if (closed) return;
        try {
          emit();
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          finish();
        }
      };
      const stream: SseStream = {
        patchElements(markup, target) {
          if (closed) return;
          const data = normalizeSseValue(renderHtml(markup));
          write(() => {
            generator.patchElements(data, {
              selector: `#${target.selectorId}`,
              mode: target.mode,
            });
          });
        },
        patchSignals(values) {
          if (closed) return;
          const data = normalizeSseValue(JSON.stringify(values));
          write(() => {
            generator.patchSignals(data);
          });
        },
        close() {
          finish();
        },
      };

      if (options.signal?.aborted === true) {
        finish();
      } else {
        options.signal?.addEventListener("abort", onSignal, { once: true });
      }
      if (options.maxDurationMs !== undefined && !closed) {
        timer = setTimeout(abandon, options.maxDurationMs);
      }

      // An async wrapper, so a handler that throws before its first `await`
      // is a rejection here rather than an exception in the SDK's `start`.
      const running = (async () => handler(stream))();
      const settled = running.then(finish, (error: unknown) => {
        try {
          if (!closed) options.onError?.(error);
        } finally {
          finish();
        }
      });
      options.waitUntil?.(settled);
      await ended;
    },
    {
      onAbort: abandon,
      onError: () => undefined,
      responseInit: {
        status: 200,
        headers: { ...SECURITY_HEADERS, Pragma: "no-cache" },
      },
    },
  );
}
