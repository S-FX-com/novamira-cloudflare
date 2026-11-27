// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The finite, re-armed job progress stream shared by the setup, push and
 * restore pages, and the two small helpers every job handler needs.
 *
 * **Why finite.** The job does not live in this request. It lives in the
 * Durable Object's SQLite and is run by the alarm, so a stream only *observes*
 * it. A request that waited for a job that may take hours would be held open
 * past anything the platform keeps alive, and a dropped stream would look like a
 * dropped job. So each response lives at most {@link JOB_STREAM_MAX_MS} (25 s),
 * re-reads the job row every `pollMs`, paints only when something changed, and
 * ends.
 *
 * **How the page keeps updating.** Just before it ends, a stream whose job is
 * still going paints its host element once more with `rev` one higher. The
 * stream URL (`...?job=<id>&rev=<n>`) is the element's `data-init`, so the new
 * markup carries a *different* attribute value, which Datastar v1.0.2's
 * mutation observer re-applies (the vendored `src/web/static/datastar.js`
 * calls the plugin again for a changed `data-*` attribute); an identical value
 * would not restart anything. The next stream starts from there. A settled job
 * paints without any stream attribute and nothing is re-armed.
 *
 * **Why repainting the host mid-stream is safe.** The push and restore pages
 * repaint `#main` (outer) on every change, with the `data-init` host inside it.
 * In the vendored morph (`dt` in `datastar.js`) an element that already exists
 * is updated in place: it calls `setAttribute` only for attributes whose value
 * differs, and it matches an id-less host (`<section>` / `<div>`) with its
 * counterpart by tag and position among siblings. An unchanged `data-init` is
 * therefore never touched and its mutation observer never fires; only the
 * re-arm, whose URL differs, does. (A host that could not be matched would be
 * inserted as a new element and would start a stream of its own; the page
 * layouts keep the host in a fixed position, and the tests pin that the URL
 * is identical on every mid-stream paint.)
 *
 * All of this was **read** from the vendored source and exercised in the node
 * tests up to "stream one ends with an element pointing at stream two"; no
 * browser was run.
 */

import { CliError } from "../../errors.js";
import type { Actor } from "../../cloudflare/actor.js";
import type { DashboardRequest } from "../request.js";
import type { RouteContext } from "../routes.js";
import { JOB_STREAM_MAX_MS } from "../views/job-progress.js";

export { JOB_STREAM_MAX_MS };

/** Default gap between two reads of a job row while a stream is open. */
export const JOB_STREAM_POLL_MS = 1_000;

/** The route context plus the signed-in user the Worker handed to the Durable Object. */
export type ActorRouteContext = RouteContext & { readonly actor?: Actor };

/**
 * The signed-in user of this request. Fails closed: a handler that reaches a job
 * operation without one is a wiring bug, never an anonymous caller.
 */
export function actorOf(context: RouteContext): Actor {
  const actor = (context as ActorRouteContext).actor;
  if (actor === undefined)
    throw new CliError(
      "internal_error",
      "This request has no signed-in user. Sign in again.",
    );
  return actor;
}

/** `?rev=` of a stream request: a small non-negative integer, else 0. */
export function streamRev(request: DashboardRequest): number {
  const raw = request.query.get("rev") ?? "";
  if (!/^\d{1,4}$/u.test(raw)) return 0;
  return Number(raw);
}

/** Read through a function so a narrowing from an earlier check cannot go stale across an `await`. */
function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Resolve after `ms`, or as soon as `signal` aborts. The listener is removed on
 * both paths, so a long-lived request cannot accumulate one per tick.
 */
export function waitMs(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export interface JobStreamOptions<Job> {
  readonly signal: AbortSignal;
  readonly rev: number;
  readonly now: () => number;
  /** Gap between reads. */
  readonly pollMs: number;
  /** Longest this response stays open. */
  readonly maxMs?: number;
  /** Replaceable for tests; defaults to a real, abortable timer. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Read the job's durable state. `undefined`: it vanished (retention). */
  readonly read: () => Promise<Job | undefined>;
  /** Changes whenever what the page shows changes. */
  readonly signature: (job: Job) => string;
  /** Whether the page still wants a progress stream for this job. */
  readonly wantsStream: (job: Job) => boolean;
  /**
   * Paint the job. `rev` is the value to put in the stream URL: the same as this
   * request's while the stream continues, one higher for the last paint of a
   * stream that is about to end with the job still going. A paint for a job that
   * no longer wants a stream carries no stream URL at all.
   */
  readonly paint: (job: Job, rev: number) => Promise<void> | void;
}

/**
 * Observe one job for at most `maxMs`. Returns when the job settled, the budget
 * ran out (after painting the re-armed element), the client went away, or the
 * job disappeared. Never throws for the job's own state; a read failure is the
 * caller's to catch.
 */
export async function runJobStream<Job>(
  options: JobStreamOptions<Job>,
): Promise<void> {
  const maxMs = options.maxMs ?? JOB_STREAM_MAX_MS;
  const sleep = options.sleep ?? waitMs;
  const startedAt = options.now();
  let last: string | undefined;
  for (;;) {
    const job = await options.read();
    if (job === undefined || aborted(options.signal)) return;
    if (!options.wantsStream(job)) {
      // Settled: one last paint, with no stream attached.
      await options.paint(job, options.rev);
      return;
    }
    if (options.now() - startedAt >= maxMs) {
      await options.paint(job, options.rev + 1);
      return;
    }
    const signature = options.signature(job);
    if (signature !== last) {
      await options.paint(job, options.rev);
      last = signature;
    }
    await sleep(options.pollMs, options.signal);
    if (aborted(options.signal)) return;
  }
}
