// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { CliError } from "../../errors.js";
import type { HttpFetch, HttpResponse } from "../../provisioning/http.js";
import {
  OutboundUrlError,
  compileHostPatterns,
  urlPort,
  validateOutboundUrl,
} from "./hosts.js";
import type {
  EgressEvent,
  EgressPolicyOptions,
  EgressPurpose,
} from "./types.js";

/**
 * The egress policy as a `fetch` wrapper (DESIGN section 8). One wrapper is one
 * policy and one shared concurrency budget; build one per destination class and
 * hand it to the seam that used to take the raw `fetch`.
 *
 * What every request through it gets:
 *
 * - the URL is validated first ({@link validateOutboundUrl}) and the *validated*
 *   `href` is what is fetched;
 * - `redirect: "manual"` is forced on the base call. The wrapper never follows
 *   a redirect and never reads `Location`. A caller that itself passed
 *   `redirect: "manual"` receives the 3xx response and takes its next hop
 *   through this same wrapper, so each hop is validated again; a caller that
 *   did not ask for manual handling gets a failure instead of a redirect it
 *   would have followed blindly;
 * - one timeout covers the request *and* its body, composed with the caller's
 *   signal, so an abandoned response cannot hold its slot forever;
 * - the body is capped **while it streams**, not after it was buffered;
 * - at most `maxConcurrent` requests are in flight, the rest wait in FIFO
 *   order; a slot is released when the body ends, is cancelled, errors or times
 *   out, and a waiter whose signal aborts leaves the queue;
 * - the audit hook sees host, port and outcome, never a path, query, header or
 *   body.
 *
 * A caller must read or cancel every response body it receives. A body left
 * open holds its concurrency slot until `timeoutMs`, at which point the slot is
 * freed and the body is cancelled; that is a backstop, not a way to ignore one.
 *
 * The base fetch is only ever called as a plain function (never as a method of
 * another object), which is what workerd requires of the global `fetch`.
 */

const MIB = 1024 * 1024;

interface PurposeDefaults {
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}

const PURPOSE_DEFAULTS: Readonly<Record<EgressPurpose, PurposeDefaults>> = {
  // Longer than the slowest synchronous provider call (a 300 s Plesk backup),
  // so the wrapper is a backstop and never the first limit a caller meets.
  "provider-api": { timeoutMs: 310_000, maxResponseBytes: 16 * MIB },
  site: { timeoutMs: 60_000, maxResponseBytes: MIB },
  // The plugin archive is at most 20 MiB; uploads answer with a few bytes.
  release: { timeoutMs: 150_000, maxResponseBytes: 21 * MIB },
};

export const DEFAULT_MAX_CONCURRENT = 6;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/* -------------------------------------------------------------------------- */
/* FIFO concurrency limiter                                                   */
/* -------------------------------------------------------------------------- */

interface Waiter {
  readonly grant: (release: () => void) => void;
}

/** A counting semaphore with strict FIFO hand-over and abortable waiters. */
class Limiter {
  #free: number;
  readonly #waiters: Waiter[] = [];

  constructor(capacity: number) {
    this.#free = capacity;
  }

  acquire(signal: AbortSignal | null | undefined): Promise<() => void> {
    if (signal?.aborted === true) return Promise.reject(cancelled());
    if (this.#free > 0) {
      this.#free -= 1;
      return Promise.resolve(this.#releaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: (release) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(release);
        },
      };
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(cancelled());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(waiter);
    });
  }

  /** A release that frees its slot exactly once. */
  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      if (next === undefined) this.#free += 1;
      else next.grant(this.#releaser());
    };
  }
}

function cancelled(cause?: unknown): CliError {
  return new CliError("network_error", "The outbound request was cancelled.", {
    ...(cause === undefined ? {} : { cause }),
  });
}

/* -------------------------------------------------------------------------- */
/* Policy                                                                     */
/* -------------------------------------------------------------------------- */

interface ResolvedPolicy {
  readonly purpose: EgressPurpose;
  readonly allowedHosts: readonly string[] | undefined;
  readonly allowedPorts: readonly number[] | undefined;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
  readonly audit: ((event: EgressEvent) => void) | undefined;
}

function positiveInteger(value: number, label: string, max: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new CliError(
      "internal_error",
      `The egress ${label} must be an integer between 1 and ${String(max)}.`,
    );
  return value;
}

function resolvePolicy(options: EgressPolicyOptions): ResolvedPolicy {
  const defaults = PURPOSE_DEFAULTS[options.purpose];
  if (options.allowedHosts !== undefined) {
    if (options.allowedHosts.length === 0)
      throw new CliError(
        "internal_error",
        "An egress host allowlist must not be empty.",
      );
    compileHostPatterns(options.allowedHosts);
  }
  for (const port of options.allowedPorts ?? [])
    positiveInteger(port, "port", 65535);
  return {
    purpose: options.purpose,
    allowedHosts: options.allowedHosts,
    allowedPorts: options.allowedPorts,
    maxResponseBytes: positiveInteger(
      options.maxResponseBytes ?? defaults.maxResponseBytes,
      "response limit",
      Number.MAX_SAFE_INTEGER,
    ),
    timeoutMs: positiveInteger(
      options.timeoutMs ?? defaults.timeoutMs,
      "timeout",
      2 ** 31 - 1,
    ),
    maxConcurrent: positiveInteger(
      options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      "concurrency limit",
      64,
    ),
    audit: options.audit,
  };
}

/* -------------------------------------------------------------------------- */
/* The wrapper                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Wrap `base` in the egress policy. The result has the type of `base`, so a
 * wrapped `fetch` can be handed to any seam that took the original.
 */
export function createEgressFetch<F extends HttpFetch>(
  base: F,
  options: EgressPolicyOptions,
): F {
  const policy = resolvePolicy(options);
  const limiter = new Limiter(policy.maxConcurrent);

  const emit = (event: EgressEvent): void => {
    if (policy.audit === undefined) return;
    try {
      policy.audit({
        purpose: event.purpose,
        host: event.host,
        port: event.port,
        outcome: event.outcome,
        ...(event.status === undefined ? {} : { status: event.status }),
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      });
    } catch {
      // An audit sink must never break, or change the outcome of, a request.
    }
  };

  const egressFetch: HttpFetch = async (input, init) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      emit({
        purpose: policy.purpose,
        host: "",
        port: 0,
        outcome: "blocked",
        reason: "invalid_url",
      });
      throw new OutboundUrlError("invalid_url");
    }

    let url: URL;
    try {
      url = validateOutboundUrl(input, {
        ...(policy.allowedHosts === undefined
          ? {}
          : { allowedHosts: policy.allowedHosts }),
        ...(policy.allowedPorts === undefined
          ? {}
          : { allowedPorts: policy.allowedPorts }),
      });
    } catch (error) {
      if (error instanceof OutboundUrlError)
        emit({
          purpose: policy.purpose,
          host: error.host ?? "",
          port: error.port ?? 0,
          outcome: "blocked",
          reason: error.reason,
        });
      throw error;
    }

    const host = url.hostname;
    const port = urlPort(url);
    const record = (
      outcome: EgressEvent["outcome"],
      extra: { status?: number; reason?: string } = {},
    ): void => {
      emit({
        purpose: policy.purpose,
        host,
        port,
        outcome,
        ...(extra.status === undefined ? {} : { status: extra.status }),
        ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      });
    };

    const callerSignal = init?.signal ?? undefined;
    let release: () => void;
    try {
      release = await limiter.acquire(callerSignal);
    } catch (error) {
      record("failed", { reason: "cancelled" });
      throw error;
    }

    // One budget for the request and its body. When it runs out the slot is
    // released on the spot, whether or not anything is still reading: a
    // response nobody reads or cancels must not hold the queue forever.
    const timeout = new AbortController();
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
    };
    const timer = setTimeout(() => {
      timeout.abort();
      settle();
    }, policy.timeoutMs);
    const signal =
      callerSignal === undefined
        ? timeout.signal
        : AbortSignal.any([timeout.signal, callerSignal]);

    let response: HttpResponse;
    try {
      // The race makes the wrapper's own promise settle on abort even when the
      // base fetch ignores its signal; a response that arrives late is closed.
      const pending = base(url.href, {
        ...init,
        redirect: "manual",
        signal,
      });
      response = await raceAbort(pending, signal);
    } catch (cause) {
      settle();
      const failure = transportFailure(cause, timeout.signal, callerSignal);
      record("failed", {
        reason:
          failure.code === "timeout"
            ? "timeout"
            : callerSignal?.aborted === true
              ? "cancelled"
              : "network",
      });
      throw failure;
    }

    const { status } = response;
    const wantsManual = init?.redirect === "manual";

    if (REDIRECT_STATUSES.has(status) && !wantsManual) {
      await discard(response);
      settle();
      record("failed", { status, reason: "redirect" });
      throw new CliError(
        "provider_error",
        "The remote host answered with a redirect, which is never followed.",
        { details: { status } },
      );
    }

    const declared = Number(response.headers.get("content-length"));
    if (
      !REDIRECT_STATUSES.has(status) &&
      Number.isFinite(declared) &&
      declared > policy.maxResponseBytes
    ) {
      await discard(response);
      settle();
      record("failed", { status, reason: "too_large" });
      throw tooLarge();
    }

    record("ok", { status });

    const body = response.body;
    if (body === undefined || body === null || NULL_BODY_STATUSES.has(status)) {
      if (body !== undefined && body !== null) await discard(response);
      settle();
      return response;
    }
    if (status < 200 || status > 599) {
      await discard(response);
      settle();
      throw new CliError(
        "provider_error",
        "The remote host answered with an unusable status.",
        { details: { status } },
      );
    }

    return rewrap(response, body, {
      limit: policy.maxResponseBytes,
      signal,
      timeoutSignal: timeout.signal,
      callerSignal,
      settle,
      failed: (reason) => {
        record("failed", { status, reason });
      },
    });
  };

  return egressFetch as unknown as F;
}

/* -------------------------------------------------------------------------- */
/* Failure classification                                                     */
/* -------------------------------------------------------------------------- */

function transportFailure(
  cause: unknown,
  timeoutSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
): CliError {
  if (cause instanceof CliError) return cause;
  if (callerSignal?.aborted === true) return cancelled(cause);
  if (timeoutSignal.aborted)
    return new CliError("timeout", "The outbound request timed out.", {
      retryable: true,
      cause,
    });
  return new CliError(
    "network_error",
    "The remote host could not be reached.",
    { retryable: true, cause },
  );
}

function tooLarge(): CliError {
  return new CliError(
    "provider_error",
    "The remote response is larger than the allowed size.",
  );
}

async function discard(response: HttpResponse): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/* -------------------------------------------------------------------------- */
/* Streaming cap                                                              */
/* -------------------------------------------------------------------------- */

interface BodyContext {
  readonly limit: number;
  /** The composite of the timeout and the caller's signal. */
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
  /** Frees the timer and the concurrency slot, once. */
  readonly settle: () => void;
  readonly failed: (reason: string) => void;
}

/**
 * Re-wrap `response` around a body that errors the moment it passes `limit`,
 * keeping status, headers and `url`. The wrapped response is a real `Response`,
 * so `getSetCookie()`, `body.getReader()` and the body readers all work.
 *
 * The body also watches the request's signal. When the timeout fires or the
 * caller aborts, the source is cancelled and the wrapped stream errors *even if
 * nobody is reading it*, so an abandoned response frees its slot instead of
 * waiting for a read that never comes.
 */
function rewrap(
  response: HttpResponse,
  body: ReadableStream<Uint8Array>,
  context: BodyContext,
): Response {
  const reader = body.getReader();
  let total = 0;
  let done = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  const failure = (cause: unknown): CliError =>
    context.timeoutSignal.aborted
      ? new CliError("timeout", "The outbound request timed out.", {
          retryable: true,
          cause,
        })
      : context.callerSignal?.aborted === true
        ? cancelled(cause)
        : new CliError(
            "network_error",
            "The remote response was interrupted.",
            { retryable: true, cause },
          );

  const finish = (reason?: string): void => {
    if (done) return;
    done = true;
    context.signal.removeEventListener("abort", onAbort);
    context.settle();
    if (reason !== undefined) context.failed(reason);
  };

  function onAbort(): void {
    if (done) return;
    finish(context.timeoutSignal.aborted ? "timeout" : "cancelled");
    void reader.cancel().catch(() => undefined);
    try {
      streamController?.error(failure(context.signal.reason));
    } catch {
      // The stream was already closed or errored.
    }
  }

  const limited = new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        streamController = controller;
      },
      async pull(controller): Promise<void> {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            finish();
            controller.close();
            return;
          }
          total += chunk.value.byteLength;
          if (total > context.limit) {
            await reader.cancel().catch(() => undefined);
            finish("too_large");
            controller.error(tooLarge());
            return;
          }
          controller.enqueue(chunk.value);
        } catch (cause) {
          finish(context.timeoutSignal.aborted ? "timeout" : "interrupted");
          controller.error(failure(cause));
        }
      },
      async cancel(reason): Promise<void> {
        finish();
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
  if (context.signal.aborted) onAbort();
  else context.signal.addEventListener("abort", onAbort, { once: true });

  const rewrapped = new Response(limited, {
    status: response.status,
    statusText: (response as { statusText?: string }).statusText ?? "",
    headers: copyHeaders(response.headers),
  });
  const originalUrl = (response as { url?: string }).url;
  if (typeof originalUrl === "string" && originalUrl !== "")
    Object.defineProperty(rewrapped, "url", { value: originalUrl });
  return rewrapped;
}

/**
 * `pending`, or a rejection the moment `signal` aborts, whichever is first. A
 * response that arrives after the abort is closed rather than leaked.
 */
async function raceAbort(
  pending: Promise<HttpResponse>,
  signal: AbortSignal,
): Promise<HttpResponse> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("aborted", "AbortError"),
      );
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } catch (error) {
    if (signal.aborted)
      pending.then(
        (late) => late.body?.cancel().catch(() => undefined),
        () => undefined,
      );
    throw error;
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    // `aborted` may never settle; make sure a late rejection is never unhandled.
    aborted.catch(() => undefined);
  }
}

function copyHeaders(headers: HttpResponse["headers"]): Headers {
  if (headers instanceof Headers) return new Headers(headers);
  const copy = new Headers();
  const iterable = headers as unknown as {
    forEach?: (callback: (value: string, name: string) => void) => void;
  };
  iterable.forEach?.((value, name) => {
    copy.append(name, value);
  });
  return copy;
}
