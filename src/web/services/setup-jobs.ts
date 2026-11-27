// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Novamira-setup service: a thin adapter between the dashboard handlers and
 * the durable job engine.
 *
 * **What it used to be.** An in-process registry: a `Map` of at most 32 jobs, a
 * bounded event log per job, a double-click guard, and a fire-and-forget promise
 * that ran `provisionNovamira` for as long as the process lived. None of that
 * survives a Durable Object that is evicted after a minute of idle, so none of
 * it is here any more.
 *
 * **What it is now.** `startFor` inserts a queued job through
 * {@link HostingOperations.startSetup} (idempotent per target: a second start
 * returns the same job) and returns at once; the alarm runs it
 * (`src/cloudflare/jobs/runners/setup.ts`). `getFor` / `latestFor` read the
 * job's durable state; nothing here keeps a job in memory.
 *
 * **The stored outcome is `{ code, message }`, never the `CliError`.** A failed
 * compatibility preflight carries the whole install record in `details`, and
 * this value is rendered into a page; the runner stores only the two fields and
 * this adapter reads only those.
 *
 * **Nothing here renders.** A service may not import a view; `views/setup.ts`
 * turns a {@link SetupJobSnapshot} into markup.
 *
 * ### Legacy members
 *
 * `snapshot`, `latestForTarget` and `shutdown` exist only because
 * `src/web/routes.ts` and `src/web/server.ts` (not part of this slice) still
 * call them. They hold no state and answer "nothing": the page loaders must move
 * to `getFor` / `latestFor` (see the hand-off notes), after which the three go.
 */

import { CliError } from "../../errors.js";
import type { Actor } from "../../cloudflare/actor.js";
import type { DashboardHostingOperations } from "../../cloudflare/jobs/operations.js";
import type { JobDetail } from "../../cloudflare/jobs/operations.js";
import type { JobEventView, JobStatusName } from "../../cloudflare/ops-port.js";
import { JOB_LIMITS } from "../../cloudflare/do/stores/jobs.js";
import { asRecord } from "../../json.js";
import type { NovamiraSetupResult } from "../../provisioning/index.js";

/** The durable job statuses, unchanged: there is a real `queued` and `observing` now. */
export type SetupJobStatus = JobStatusName;

/** `provisionNovamira`'s two progress levels plus the `warn` and `error` the runner appends. */
export type SetupJobEventLevel = JobEventView["level"];

export interface SetupJobEvent {
  /** Unix milliseconds. */
  readonly at: number;
  readonly level: SetupJobEventLevel;
  readonly message: string;
}

export interface SetupJobFailure {
  /** A `CliError` code, or `failed` / `needs_verification` when none was stored. */
  readonly code: string;
  readonly message: string;
}

export interface SetupJobSnapshot {
  readonly id: string;
  readonly status: SetupJobStatus;
  readonly profile: string;
  readonly envId: string;
  /** When the job was created (queued jobs have not started yet). */
  readonly startedAt: number;
  readonly finishedAt: number | null;
  /** The latest progress sentence. */
  readonly message: string;
  /** Who started it. Display only. */
  readonly startedBy: string;
  readonly events: readonly SetupJobEvent[];
  readonly result: NovamiraSetupResult | null;
  /** `{ code, message }` only: never a `CliError`, never its `details`. */
  readonly error: SetupJobFailure | null;
}

export interface SetupJobStartInput {
  readonly profile: string;
  readonly envId: string;
  /** Explicit activation on an existing installation; new installs enable it. */
  readonly aiAbilities: boolean;
  /** cPanel (directly or through WHM) without WP Toolkit: explicit approval for the temporary installer. */
  readonly temporaryInstaller?: boolean;
}

export interface SetupJobStart {
  readonly jobId: string;
  /** `false` when a setup for this target was already active (the double-click guard). */
  readonly created: boolean;
}

export interface SetupJobService {
  /**
   * Queue a setup, or return the job already active for this target. Rejects
   * with `profile_not_found` for an unknown profile (no job is created).
   */
  startFor(actor: Actor, input: SetupJobStartInput): Promise<SetupJobStart>;
  /** One job with its events, or `undefined`. */
  getFor(actor: Actor, id: string): Promise<SetupJobSnapshot | undefined>;
  /** The most recent job for a target, whatever its status. */
  latestFor(
    actor: Actor,
    profile: string,
    envId: string,
  ): Promise<SetupJobSnapshot | undefined>;
  /**
   * An operator who checked WordPress settles a setup stuck in
   * `needs_verification`. Dashboard only; audited by the operations layer.
   */
  resolveFor(
    actor: Actor,
    id: string,
    outcome: "succeeded" | "failed",
  ): Promise<SetupJobSnapshot>;

  /** Legacy: holds no state; still read by `routes.ts`. Always `undefined`. */
  snapshot(id: string): SetupJobSnapshot | undefined;
  /** Legacy: holds no state; still read by `routes.ts`. Always `undefined`. */
  latestForTarget(profile: string, envId: string): SetupJobSnapshot | undefined;
  /** Legacy: nothing to stop; jobs belong to the alarm, not to this process. */
  shutdown(): Promise<void>;
}

export interface SetupJobServiceOptions {
  /** The durable engine's operations. Without it every call is `provider_unsupported`. */
  readonly operations?: DashboardHostingOperations;
  /** Legacy: ignored; the in-process runner's inputs, still passed by `server.ts`. */
  readonly hosting?: unknown;
  /** Legacy: ignored. */
  readonly environment?: unknown;
  /** Legacy: ignored. */
  readonly fetch?: unknown;
  /** Legacy: ignored. */
  readonly now?: unknown;
  /** Legacy: ignored. */
  readonly randomId?: unknown;
  /** Legacy: ignored. */
  readonly maxJobs?: unknown;
  /** Legacy: ignored. */
  readonly maxEvents?: unknown;
  /** Legacy: ignored. */
  readonly provision?: unknown;
}

/** Display of the retention the store applies (kept as exports for the barrels). */
export const MAX_JOBS: number = JOB_LIMITS.maxActive.setup;
export const MAX_EVENTS: number = JOB_LIMITS.maxEventsPerJob;

/* -------------------------------------------------------------------------- */
/* Mapping                                                                     */
/* -------------------------------------------------------------------------- */

function text(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

/**
 * The stored setup result, re-validated. It came out of SQLite, so it is
 * checked for the fields the view reads; anything else is "no result" and the
 * page falls back to the job's message.
 */
export function parseSetupResult(value: unknown): NovamiraSetupResult | null {
  const record = asRecord(value);
  const plugin = asRecord(record?.plugin);
  const abilities = asRecord(record?.aiAbilities);
  const compatibility = asRecord(record?.compatibility);
  const handoff = asRecord(record?.handoff);
  if (
    record === undefined ||
    plugin === undefined ||
    abilities === undefined ||
    compatibility === undefined ||
    handoff === undefined ||
    text(record, "siteUrl") === null ||
    text(record, "envId") === null ||
    text(plugin, "slug") === null ||
    typeof plugin.activated !== "boolean" ||
    typeof abilities.enabled !== "boolean" ||
    (compatibility.status !== "supported" &&
      compatibility.status !== "skipped") ||
    text(handoff, "commandLine") === null ||
    !Array.isArray(record.warnings)
  )
    return null;
  return value as NovamiraSetupResult;
}

export function snapshotOfJob(job: JobDetail): SetupJobSnapshot {
  return {
    id: job.id,
    status: job.status,
    profile: job.profile,
    envId: job.targetEnvId,
    startedAt: job.startedAt ?? job.createdAt,
    finishedAt: job.finishedAt,
    message: job.message,
    startedBy: job.startedBy,
    events: job.events.map((event) => ({
      at: event.at,
      level: event.level,
      message: event.message,
    })),
    result: job.status === "succeeded" ? parseSetupResult(job.result) : null,
    error: job.error,
  };
}

const UNWIRED = (): CliError =>
  new CliError(
    "provider_unsupported",
    "Novamira setup is not available: the job engine is not connected.",
  );

export function createSetupJobService(
  options: SetupJobServiceOptions = {},
): SetupJobService {
  const operations = (): DashboardHostingOperations => {
    if (options.operations === undefined) throw UNWIRED();
    return options.operations;
  };

  const getFor: SetupJobService["getFor"] = async (actor, id) => {
    const job = await operations().getJobDetail(actor, id, {
      includeEvents: true,
    });
    return job?.kind === "setup" ? snapshotOfJob(job) : undefined;
  };

  return {
    async startFor(actor, input) {
      const started = await operations().startSetup(actor, {
        profile: input.profile.trim(),
        envId: input.envId.trim(),
        aiAbilities: input.aiAbilities,
        ...(input.temporaryInstaller === true
          ? { temporaryInstaller: true }
          : {}),
      });
      return { jobId: started.jobId, created: started.created };
    },

    getFor,

    async latestFor(actor, profile, envId) {
      const latest = await operations().latestJobForTarget(
        actor,
        "setup",
        profile.trim(),
        envId.trim(),
      );
      return latest === undefined ? undefined : getFor(actor, latest.id);
    },

    async resolveFor(actor, id, outcome) {
      // Of this kind, or not found: a push id must not be settled as a setup.
      if ((await getFor(actor, id)) === undefined)
        throw new CliError("not_found", "Not found.");
      await operations().resolveNeedsVerification(actor, id, { outcome });
      const job = await getFor(actor, id);
      if (job === undefined) throw new CliError("not_found", "Not found.");
      return job;
    },

    snapshot: () => undefined,
    latestForTarget: () => undefined,
    shutdown: () => Promise.resolve(),
  };
}
