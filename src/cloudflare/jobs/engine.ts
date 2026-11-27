// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The job engine: plan/apply operations for the front ends plus the alarm-side
 * runner, assembled over the runtime stores. This is the one object the
 * Workspace Durable Object builds (and the only one it needs to know about).
 *
 * ```ts
 * // in the Durable Object's constructor, after the stores exist
 * const engine = createJobEngine({
 *   config, hosting, history, fetch, keyRing, workspaceId, // hosting: UNdecorated
 *   stores: { ...runtimeStores },          // incl. ledger and maintenance
 *   wake: () => void this.armAlarm(),      // arms ctx.storage.setAlarm
 *   now: Date.now, random: defaultRandom,
 * });
 * engine.interruptOrphans();               // inside blockConcurrencyWhile
 *
 * async alarm() {
 *   try { await engine.runAlarm(); }       // never throws
 *   finally { await this.armAlarm(); }     // setAlarm(engine.nextWakeAt()) or deleteAlarm()
 * }
 * ```
 */

import type { Job } from "../do/stores/jobs.js";
import type { CleanupLedger } from "../do/stores/ledger.js";
import type { RuntimeMaintenance } from "../do/stores/runtime-maintenance.js";
import type { KeyRing } from "../do/crypto/index.js";
import type { JobCaps } from "../do/stores/jobs.js";
import type { HttpFetch } from "../../provisioning/http.js";
import {
  createHostingOperations,
  type DashboardHostingOperations,
} from "./operations.js";
import { pollOperationJob, runOperationJob } from "./runners/operation.js";
import { defaultCleanupExecutors, runCleanup } from "./runners/cleanup.js";
import { runSetupJob, SETUP_RECHECK_MS } from "./runners/setup.js";
import { backupCreateSpec, pushSpec, restoreSpec } from "./runners/specs.js";
import { createPayloadSealer, type PayloadSealer } from "./sealed-payload.js";
import {
  createJobScheduler,
  type JobHandlers,
  type SchedulerReport,
} from "./scheduler.js";
import type {
  CleanupExecutors,
  JobWorld,
  OperationsDependencies,
  OperationStores,
  Sleep,
} from "./world.js";

export interface JobEngineStores extends OperationStores {
  readonly ledger: CleanupLedger;
  readonly maintenance: RuntimeMaintenance;
}

export interface JobEngineDependencies extends Omit<
  OperationsDependencies,
  "stores"
> {
  readonly stores: JobEngineStores;
  /** The egress-guarded outbound fetch handed to provisioning. */
  readonly fetch: HttpFetch;
  /** Encrypts cleanup-ledger payloads. */
  readonly keyRing: KeyRing;
  readonly workspaceId: string;
  /** Resolves after `ms` or when `signal` aborts. Default: `setTimeout`. */
  readonly sleep?: Sleep;
  /** Cleanup executors by obligation kind. Default: provider-client based. */
  readonly executors?: CleanupExecutors;
  /** Replaces the AES-GCM sealer (tests only). */
  readonly sealer?: PayloadSealer;
  readonly caps?: JobCaps;
  /** How long one alarm may run. Default 14 minutes (the platform allows 15). */
  readonly deadlineMs?: number;
  readonly tickMs?: number;
  readonly heartbeatMs?: number;
  readonly pollConcurrency?: number;
  readonly cleanupConcurrency?: number;
  readonly graceMs?: number;
  readonly claimMarginMs?: number;
  readonly observeWindowMs?: Partial<JobWorld["observeWindowMs"]>;
  /** Diagnostics only (never decides anything). */
  readonly onError?: (where: string, error: unknown) => void;
}

export interface JobEngine {
  readonly operations: DashboardHostingOperations;
  /** One alarm's worth of work. Never throws. */
  runAlarm(): Promise<void>;
  /** When the alarm must fire next, or `null` when nothing is pending. */
  nextWakeAt(): number | null;
  /**
   * At Durable Object construction: every `running` row of a dead instance
   * becomes `needs_verification`. Nothing is replayed. Returns the job ids.
   */
  interruptOrphans(): string[];
  /**
   * The kill switch's job step: abort the signal of every job this instance is
   * running for `principalKey`. Each runner settles its own job (`failed` when
   * nothing was sent, `needs_verification` once anything was). Returns the ids.
   */
  cancelJobsFor(principalKey: string): string[];
  /** The report of the most recent `runAlarm`, for diagnostics and tests. */
  lastReport(): SchedulerReport | undefined;
}

const MINUTE = 60_000;
export const DEFAULT_ALARM_DEADLINE_MS = 14 * MINUTE;
export const DEFAULT_OBSERVE_WINDOW_MS = {
  push: 24 * 60 * MINUTE,
  restore: 24 * 60 * MINUTE,
  backup: 2 * 60 * MINUTE,
} as const;

/** `setTimeout`-based; resolves early (never rejects) when the signal aborts. */
export const realSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener("abort", done, { once: true });
  });

export function createJobEngine(
  dependencies: JobEngineDependencies,
): JobEngine {
  const { stores, now } = dependencies;
  const sleep = dependencies.sleep ?? realSleep;
  const operations = createHostingOperations({
    config: dependencies.config,
    hosting: dependencies.hosting,
    stores,
    wake: dependencies.wake,
    now,
    random: dependencies.random,
  });

  const world: JobWorld = {
    config: dependencies.config,
    hosting: dependencies.hosting,
    history: stores.history,
    jobs: stores.jobs,
    ledger: stores.ledger,
    audit: stores.audit,
    fetch: dependencies.fetch,
    sealer:
      dependencies.sealer ??
      createPayloadSealer(dependencies.keyRing, dependencies.workspaceId),
    executors: dependencies.executors ?? defaultCleanupExecutors,
    now,
    random: dependencies.random,
    observeWindowMs: {
      ...DEFAULT_OBSERVE_WINDOW_MS,
      ...dependencies.observeWindowMs,
    },
  };

  const handlers: JobHandlers = {
    run(job, signal) {
      switch (job.kind) {
        case "setup":
          return runSetupJob(world, job, signal);
        case "push":
          return runOperationJob(world, pushSpec, job, signal);
        case "restore":
          return runOperationJob(world, restoreSpec, job, signal);
        case "backup-create":
          return runOperationJob(world, backupCreateSpec, job, signal);
      }
    },
    poll(job) {
      switch (job.kind) {
        case "setup":
          // A setup's operation ids belong to individual WP-CLI steps, not to
          // the job's outcome, so there is nothing to read. An operator (or a
          // fresh setup) settles it; check again only rarely.
          world.jobs.recordPoll(job.id, { delayMs: SETUP_RECHECK_MS });
          return Promise.resolve();
        case "push":
          return pollOperationJob(world, pushSpec, job);
        case "restore":
          return pollOperationJob(world, restoreSpec, job);
        case "backup-create":
          return pollOperationJob(world, backupCreateSpec, job);
      }
    },
    cleanup: (obligation, signal) => runCleanup(world, obligation, signal),
  };

  const scheduler = createJobScheduler({
    jobs: stores.jobs,
    ledger: stores.ledger,
    maintenance: stores.maintenance,
    handlers,
    now,
    sleep,
    ...(dependencies.caps === undefined ? {} : { caps: dependencies.caps }),
    ...(dependencies.tickMs === undefined
      ? {}
      : { tickMs: dependencies.tickMs }),
    ...(dependencies.heartbeatMs === undefined
      ? {}
      : { heartbeatMs: dependencies.heartbeatMs }),
    ...(dependencies.pollConcurrency === undefined
      ? {}
      : { pollConcurrency: dependencies.pollConcurrency }),
    ...(dependencies.cleanupConcurrency === undefined
      ? {}
      : { cleanupConcurrency: dependencies.cleanupConcurrency }),
    ...(dependencies.graceMs === undefined
      ? {}
      : { graceMs: dependencies.graceMs }),
    ...(dependencies.claimMarginMs === undefined
      ? {}
      : { claimMarginMs: dependencies.claimMarginMs }),
    ...(dependencies.onError === undefined
      ? {}
      : { onError: dependencies.onError }),
  });

  let last: SchedulerReport | undefined;
  const deadlineMs = dependencies.deadlineMs ?? DEFAULT_ALARM_DEADLINE_MS;

  return {
    operations,

    async runAlarm() {
      try {
        last = await scheduler.runUntil(now() + deadlineMs);
      } catch (error) {
        // The scheduler isolates every task and does not throw; this is the
        // last line so that an alarm can never be retried by the platform
        // because of a bug here (a retry would only re-poll, never re-send,
        // but it would also hide the bug behind backoff).
        try {
          dependencies.onError?.("alarm", error);
        } catch {
          // Diagnostics only.
        }
      }
    },

    nextWakeAt: () => stores.maintenance.nextWakeAt(),

    interruptOrphans() {
      const ids = stores.jobs.interruptOrphans();
      for (const id of ids) {
        try {
          stores.audit.append({
            actor: "system",
            kind: "job.interrupted",
            subject: id,
          });
        } catch {
          // Diagnostics only.
        }
      }
      return ids;
    },

    cancelJobsFor(principalKey) {
      const cancelled: string[] = [];
      for (const job of stores.jobs.list({
        status: ["running"],
        limit: 500,
      }) as readonly Job[])
        if (job.actorKey === principalKey && scheduler.cancel(job.id))
          cancelled.push(job.id);
      return cancelled;
    },

    lastReport: () => last,
  };
}
