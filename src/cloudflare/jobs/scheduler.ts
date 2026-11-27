// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The alarm's work loop (DESIGN section 6).
 *
 * A Durable Object has ONE alarm slot, and only one `alarm()` runs at a time. A
 * setup can hold that slot for ten minutes, so the loop that runs while it does
 * must also keep servicing everything else that is due, or an hour-old push
 * would stop being observed and a stale heartbeat would go unnoticed. Every pass
 * therefore does, in this order:
 *
 * 1. refresh the heartbeat of every job this instance runs (so the sweeper in
 *    step 2 never mistakes a runner blocked in one long provider call for a
 *    dead one);
 * 2. sweep: stale runners and expired observers become `needs_verification`,
 *    never-started jobs fail, expired rows are reclaimed;
 * 3. claim queued jobs (per-pool caps are enforced by the store: setup <= 2,
 *    push + restore + backup <= 4 in total) and start their runners;
 * 4. claim due observer polls and run them (read-only, bounded concurrency);
 * 5. lease due cleanup obligations and run them (a retry with backoff on
 *    failure; an obligation is never dropped);
 * 6. wait up to one tick, or until any task settles.
 *
 * `runUntil(deadline)` stops at the deadline (14 minutes into a 15 minute alarm),
 * aborts every job's signal, gives the runners a short grace to settle, settles
 * whatever is still running through the store's own rules (`needs_verification`
 * once anything was dispatched, `failed` before), and then makes one bounded
 * attempt at the cleanup obligations that just became eligible. Nothing is
 * re-queued and nothing is re-sent.
 *
 * **It never throws.** Each job, poll and cleanup is isolated: a failure is
 * settled in the store, not rethrown out of the alarm (an uncaught throw would
 * make the platform retry the alarm with backoff).
 *
 * Time, sleeping and concurrency are injected so the whole thing runs under
 * fake time in `node --test`.
 */

import { asCliError, CliError } from "../../errors.js";
import type { Job, JobCaps, JobStore } from "../do/stores/jobs.js";
import { DEFAULT_JOB_CAPS } from "../do/stores/jobs.js";
import type { CleanupLedger, Obligation } from "../do/stores/ledger.js";
import type { RuntimeMaintenance } from "../do/stores/runtime-maintenance.js";
import type { Clock } from "../do/stores/runtime-util.js";
import type { Sleep } from "./world.js";

export interface JobHandlers {
  /** The start phase of a claimed (`running`) job. Must settle the job itself. */
  run(job: Job, signal: AbortSignal): Promise<void>;
  /** One read-only poll of an `observing` / `needs_verification` job. */
  poll(job: Job, signal: AbortSignal): Promise<void>;
  /** Remove what an obligation describes. Resolve only on verified removal. */
  cleanup(obligation: Obligation, signal: AbortSignal): Promise<void>;
}

export interface SchedulerDependencies {
  readonly jobs: Pick<
    JobStore,
    | "claimNextBatch"
    | "claimDuePolls"
    | "heartbeatOwned"
    | "settleFailure"
    | "appendEvent"
    | "get"
  >;
  readonly ledger: Pick<CleanupLedger, "leaseDue" | "recordAttempt" | "defer">;
  readonly maintenance: Pick<RuntimeMaintenance, "sweep" | "nextWakeAt">;
  readonly handlers: JobHandlers;
  readonly now: Clock;
  readonly sleep: Sleep;
  readonly caps?: JobCaps;
  /** Pass interval while anything runs. Default 1 s. */
  readonly tickMs?: number;
  /** At most this long between heartbeats. Default 10 s (the sweeper's TTL is 120 s). */
  readonly heartbeatMs?: number;
  /** Concurrent observer polls. Default 4. */
  readonly pollConcurrency?: number;
  /** Concurrent cleanup attempts. Default 2. */
  readonly cleanupConcurrency?: number;
  /** Jobs claimed per pass. Default 4. */
  readonly claimBatch?: number;
  /** How long aborted runners may take to settle. Default 15 s. */
  readonly graceMs?: number;
  /**
   * Stop claiming queued jobs when less than this is left before the deadline.
   * A job claimed in the last minutes would be aborted mid-flight; left queued,
   * the next alarm (armed at once, because a claimable job is due now) starts
   * it with a whole budget. Default 3 minutes.
   */
  readonly claimMarginMs?: number;
  /** When idle, stay if the next thing is due within this long. Default 0. */
  readonly lingerMs?: number;
  /** Diagnostics only; never used to decide anything. */
  readonly onError?: (where: string, error: unknown) => void;
}

export interface SchedulerReport {
  readonly passes: number;
  readonly started: number;
  readonly polled: number;
  readonly cleaned: number;
  readonly deadlineReached: boolean;
  /** Jobs still running at the deadline, settled by the scheduler itself. */
  readonly forceSettled: readonly string[];
}

export interface JobScheduler {
  runUntil(deadlineAt: number): Promise<SchedulerReport>;
  /**
   * Abort the AbortSignal of a job this instance is running. `true` when there
   * was one. The runner settles it (`needs_verification` once anything was
   * dispatched).
   */
  cancel(jobId: string, reason?: unknown): boolean;
  /** Ids of the jobs this instance is running right now. */
  running(): readonly string[];
}

const DEADLINE_MESSAGE =
  "The time one alarm may run ended before this job finished. Its outcome is unconfirmed and nothing was re-sent. Check your hosting account before starting it again.";

export function createJobScheduler(
  dependencies: SchedulerDependencies,
): JobScheduler {
  const {
    jobs,
    ledger,
    maintenance,
    handlers,
    now,
    sleep,
    caps = DEFAULT_JOB_CAPS,
    tickMs = 1000,
    heartbeatMs = 10_000,
    pollConcurrency = 4,
    cleanupConcurrency = 2,
    claimBatch = 4,
    graceMs = 15_000,
    claimMarginMs = 3 * 60_000,
    lingerMs = 0,
  } = dependencies;
  const report = (where: string, error: unknown): void => {
    try {
      dependencies.onError?.(where, error);
    } catch {
      // Diagnostics must not break the loop either.
    }
  };
  /** Run a store call; a store failure is diagnostics, never an alarm failure. */
  const guarded = <T>(where: string, call: () => T, fallback: T): T => {
    try {
      return call();
    } catch (error) {
      report(where, error);
      return fallback;
    }
  };

  const controllers = new Map<string, AbortController>();

  function settleUnexpected(job: Job, error: unknown): void {
    const failure = asCliError(error);
    guarded(
      "settle",
      () =>
        jobs.settleFailure(job.id, {
          message: failure.message,
          result: { code: failure.code, message: failure.message },
        }),
      undefined,
    );
  }

  return {
    cancel(jobId, reason) {
      const controller = controllers.get(jobId);
      if (controller === undefined) return false;
      controller.abort(
        reason ??
          new CliError(
            "conflict",
            "This job was cancelled because the user who started it was disabled.",
          ),
      );
      return true;
    },

    running: () => [...controllers.keys()],

    async runUntil(deadlineAt) {
      const deadline = new AbortController();
      const inflight = new Set<Promise<void>>();
      const polling = new Set<string>();
      const cleaning = new Set<string>();
      const forceSettled: string[] = [];
      let passes = 0;
      let started = 0;
      let polled = 0;
      let cleaned = 0;
      let idlePasses = 0;
      let lastBeat: number | undefined;
      let deadlineReached = false;

      const track = (task: Promise<void>): void => {
        inflight.add(task);
        void task.finally(() => inflight.delete(task));
      };

      const launchJob = (job: Job): void => {
        const own = new AbortController();
        controllers.set(job.id, own);
        started += 1;
        track(
          (async () => {
            try {
              await handlers.run(
                job,
                AbortSignal.any([deadline.signal, own.signal]),
              );
            } catch (error) {
              report("run", error);
              settleUnexpected(job, error);
            } finally {
              controllers.delete(job.id);
            }
          })(),
        );
      };

      const launchPoll = (job: Job): void => {
        polling.add(job.id);
        polled += 1;
        track(
          (async () => {
            try {
              await handlers.poll(job, deadline.signal);
            } catch (error) {
              // A failed poll is "could not check": the next poll retries.
              report("poll", error);
            } finally {
              polling.delete(job.id);
            }
          })(),
        );
      };

      const launchCleanup = (
        obligation: Obligation,
        signal: AbortSignal,
      ): Promise<void> => {
        cleaning.add(obligation.id);
        const task = (async () => {
          try {
            await handlers.cleanup(obligation, signal);
            cleaned += 1;
          } catch (error) {
            report("cleanup", error);
            // An error that says "no retry will fix this soon" (it carries
            // `retryAfterMs`) defers the obligation; every other failure backs
            // off the usual way. Either way it is kept, never dropped.
            const retryAfterMs = (error as { retryAfterMs?: unknown })
              .retryAfterMs;
            const reason = asCliError(error).message;
            guarded(
              "cleanup.attempt",
              () =>
                typeof retryAfterMs === "number"
                  ? ledger.defer(obligation.id, retryAfterMs, reason)
                  : ledger.recordAttempt(obligation.id, reason),
              undefined,
            );
          } finally {
            cleaning.delete(obligation.id);
          }
        })();
        track(task);
        return task;
      };

      try {
        for (;;) {
          const t = now();
          if (t >= deadlineAt) {
            deadlineReached = true;
            break;
          }
          passes += 1;

          // 1. heartbeat, 2. sweep. Order matters: see the module comment.
          if (lastBeat === undefined || t - lastBeat >= heartbeatMs) {
            guarded("heartbeat", () => jobs.heartbeatOwned(), []);
            lastBeat = t;
          }
          guarded("sweep", () => maintenance.sweep(), undefined);

          // 3. queued jobs (never in the last minutes: see `claimMarginMs`)
          const claimed =
            deadlineAt - t < claimMarginMs
              ? []
              : guarded(
                  "claim",
                  () => jobs.claimNextBatch(claimBatch, caps),
                  [] as Job[],
                );
          for (const job of claimed) launchJob(job);

          // 4. observer polls
          const pollRoom = pollConcurrency - polling.size;
          const duePolls =
            pollRoom > 0
              ? guarded(
                  "polls",
                  () => jobs.claimDuePolls(pollRoom),
                  [] as Job[],
                )
              : [];
          for (const job of duePolls)
            if (polling.has(job.id)) continue;
            else launchPoll(job);

          // 5. cleanup obligations
          const cleanRoom = cleanupConcurrency - cleaning.size;
          const dueCleanups =
            cleanRoom > 0
              ? guarded(
                  "cleanups",
                  () => ledger.leaseDue(cleanRoom),
                  [] as Obligation[],
                )
              : [];
          for (const obligation of dueCleanups)
            void launchCleanup(obligation, deadline.signal);

          // 6. decide whether to stay
          if (inflight.size === 0) {
            const next = guarded(
              "next",
              () => maintenance.nextWakeAt(),
              null as number | null,
            );
            if (next === null || next > now() + lingerMs) break;
            idlePasses += 1;
            // Something is "due" yet nothing was claimable for several passes:
            // leave it to the next alarm rather than spin until the deadline.
            if (idlePasses >= 5) break;
          } else idlePasses = 0;

          const tick = new AbortController();
          await Promise.race([sleep(tickMs, tick.signal), ...inflight]);
          tick.abort();
        }
      } finally {
        // The deadline (or an unexpected exit) ends every job's signal.
        if (inflight.size > 0 || deadlineReached)
          deadline.abort(
            new CliError("timeout", DEADLINE_MESSAGE, { retryable: false }),
          );
        if (inflight.size > 0) {
          const settle = new AbortController();
          await Promise.race([
            Promise.allSettled([...inflight]),
            sleep(graceMs, settle.signal),
          ]);
          settle.abort();
        }
        // A runner that ignored its signal for the whole grace: settle it here.
        for (const id of [...controllers.keys()]) {
          const job = guarded("get", () => jobs.get(id), undefined);
          if (job?.status === "running") {
            forceSettled.push(id);
            guarded(
              "force",
              () =>
                jobs.settleFailure(id, {
                  message: DEADLINE_MESSAGE,
                  result: { code: "timeout", message: DEADLINE_MESSAGE },
                }),
              undefined,
            );
            guarded(
              "force.event",
              () => jobs.appendEvent(id, "warn", DEADLINE_MESSAGE),
              false,
            );
          }
          controllers.delete(id);
        }
        // One bounded attempt at the obligations the settled jobs left behind.
        if (deadlineReached || forceSettled.length > 0) {
          const final = new AbortController();
          const tasks = guarded(
            "cleanups.final",
            () => ledger.leaseDue(cleanupConcurrency),
            [] as Obligation[],
          ).map((obligation) => launchCleanup(obligation, final.signal));
          if (tasks.length > 0) {
            const stop = new AbortController();
            await Promise.race([
              Promise.allSettled(tasks),
              sleep(graceMs, stop.signal).then(() => {
                final.abort(
                  new CliError("timeout", "The cleanup ran out of time."),
                );
              }),
            ]);
            stop.abort();
          }
        }
      }

      return {
        passes,
        started,
        polled,
        cleaned,
        deadlineReached,
        forceSettled,
      };
    },
  };
}
