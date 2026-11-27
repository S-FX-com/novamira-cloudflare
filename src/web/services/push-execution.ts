// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Push plan, apply and status: a thin adapter over the durable
 * {@link HostingOperations} (DESIGN sections 6 and 7).
 *
 * **What it used to be.** Two `Map`s of plans and jobs, a 30 s `setInterval`
 * that re-read the history journal, and an in-process promise that sent the
 * push and then awaited it for up to 24 hours. A Durable Object is not a
 * process, so none of that exists any more.
 *
 * **What it is now.**
 *
 * - `plan` asks the operations layer to prepare the push and issue the one-use
 *   confirmation (bound to the signed-in user). Nothing is sent.
 * - `apply` consumes the confirmation and **returns immediately** with the job:
 *   it is queued, and the alarm sends the one provider request and then
 *   observes it with read-only polls. "Accepted is not completed": the job is
 *   `observing` until the provider proves the push finished.
 * - `getJob` / `listJobs` read the durable job rows. This module never calls a
 *   provider: the push pages stay on warm, local state.
 *
 * **Display data** (what the review and job pages print) is derived once, at
 * plan time, by the operations layer and stored with the job; this adapter only
 * reshapes it. Nothing here renders markup.
 *
 * ### Legacy members
 *
 * `snapshot`, `list`, `refresh`, `startMonitoring` and `shutdown` are still read
 * by `routes.ts` and `server.ts` (outside this slice). They hold no state and
 * answer "nothing"; the page loaders must move to `getJob` / `listJobs` (see the
 * hand-off notes), after which they go.
 */

import { CliError } from "../../errors.js";
import type { Actor } from "../../cloudflare/actor.js";
import type {
  DashboardHostingOperations,
  JobDetail,
  PushDisplay,
} from "../../cloudflare/jobs/operations.js";
import type { JobEventView, JobStatusName } from "../../cloudflare/ops-port.js";
import type { ConfigReader } from "../../storage/ports.js";
import { asRecord } from "../../json.js";

export interface PushConfirmation {
  /** The one-use handle for a plan; the job id for a job. */
  readonly id: string;
  readonly name: string;
  readonly profile: string;
  readonly source: string;
  readonly target: string;
  readonly sourceUrl: string;
  readonly targetUrl: string;
  readonly scope: string;
  readonly expiresAt: string;
}

export type PushJobStatus = JobStatusName;

export interface PushJob {
  readonly targetEnvironmentId?: string;
  readonly operationId?: string;
  readonly confirmation: PushConfirmation;
  readonly status: PushJobStatus;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly message: string;
  /** Who started it. Display only. */
  readonly startedBy?: string;
  /** Newest last. Present when the job was read with its events. */
  readonly events?: readonly JobEventView[];
  /**
   * Which re-arm of the progress stream this render belongs to (see
   * `views/job-progress.ts`). Set by the status handler, never stored.
   */
  readonly streamRev?: number;
}

export interface PushExecutionServiceOptions {
  /** The durable engine's operations. Without it every call is `provider_unsupported`. */
  readonly operations?: DashboardHostingOperations;
  /** Saved-route lookup, for "is there an unresolved push for this route?". */
  readonly config?: Pick<ConfigReader, "requireSavedPush">;
}

export interface PushExecutionService {
  /** Read-only: prepare the push and issue the one-use confirmation. */
  plan(actor: Actor, name: string): Promise<PushConfirmation>;
  /** Burn the confirmation and queue the job. Returns at once. */
  apply(actor: Actor, confirmationId: string): Promise<PushJob>;
  getJob(actor: Actor, id: string): Promise<PushJob | undefined>;
  /** Newest first. */
  listJobs(actor: Actor): Promise<readonly PushJob[]>;
  /**
   * The latest job for this route's destination when it is still active or still
   * needs verification, so the page can show it instead of planning a second push.
   */
  previousUnresolved(actor: Actor, name: string): Promise<PushJob | undefined>;
  /** Operator verdict for a push stuck in `needs_verification`. Dashboard only. */
  resolve(
    actor: Actor,
    id: string,
    outcome: "succeeded" | "failed",
  ): Promise<PushJob>;

  /** Legacy: holds no state; still read by `routes.ts`. Always `undefined`. */
  snapshot(id: string): PushJob | undefined;
  /** Legacy: holds no state; still read by `routes.ts`. Always empty. */
  list(): readonly PushJob[];
  /** Legacy: no provider call is made from the web layer. */
  refresh(checkProvider?: boolean): Promise<void>;
  /** Legacy: the alarm observes pushes; nothing to start. */
  startMonitoring(): void;
  /** Legacy: nothing to stop. */
  shutdown(): Promise<void>;
}

const UNWIRED = (): CliError =>
  new CliError(
    "provider_unsupported",
    "Push execution is unavailable: the job engine is not connected.",
  );

const UNRESOLVED: ReadonlySet<PushJobStatus> = new Set([
  "queued",
  "running",
  "observing",
  "needs_verification",
]);

function str(record: Record<string, unknown> | undefined, key: string): string {
  const value = record?.[key];
  return typeof value === "string" ? value : "";
}

/** A job as the push pages show it. Total: a job with no stored display data still renders. */
export function pushJobOf(job: JobDetail): PushJob {
  const meta = asRecord(job.meta);
  /** A stored display field, or the fallback when it is absent or empty. */
  const shown = (value: string | undefined, fallback: string): string =>
    value === undefined || value === "" ? fallback : value;
  const display: Partial<PushDisplay> = {
    name: str(meta, "name"),
    profile: str(meta, "profile"),
    source: str(meta, "source"),
    target: str(meta, "target"),
    sourceUrl: str(meta, "sourceUrl"),
    targetUrl: str(meta, "targetUrl"),
    scope: str(meta, "scope"),
  };
  return {
    targetEnvironmentId: job.targetEnvId,
    ...(job.operationId === null ? {} : { operationId: job.operationId }),
    confirmation: {
      id: job.id,
      name: shown(display.name, "Push"),
      profile: shown(display.profile, job.profile),
      source: shown(display.source, "Unknown source"),
      target: shown(display.target, job.targetEnvId),
      sourceUrl: shown(
        display.sourceUrl,
        "Source environment (name unavailable)",
      ),
      targetUrl: shown(
        display.targetUrl,
        "Destination environment (name unavailable)",
      ),
      scope: shown(display.scope, "Not recorded"),
      expiresAt: new Date(job.createdAt).toISOString(),
    },
    status: job.status,
    startedAt: job.startedAt ?? job.createdAt,
    finishedAt: job.finishedAt,
    message: job.message,
    startedBy: job.startedBy,
    ...(job.events.length === 0 ? {} : { events: job.events }),
  };
}

export function createPushExecutionService(
  options: PushExecutionServiceOptions,
): PushExecutionService;
/**
 * Legacy positional wiring, still used by `src/web/server.ts`. It yields a
 * service that is not connected to the job engine.
 */
export function createPushExecutionService(
  store: unknown,
  hosting: unknown,
  now?: unknown,
  history?: unknown,
  endpointLabel?: (
    profile: string,
    environment: string,
    site: string,
  ) => string | undefined,
): PushExecutionService;
export function createPushExecutionService(
  ...args: unknown[]
): PushExecutionService {
  const first = args[0];
  const options: PushExecutionServiceOptions =
    typeof first === "object" &&
    first !== null &&
    ("operations" in first || "config" in first)
      ? (first as PushExecutionServiceOptions)
      : {};
  const operations = (): DashboardHostingOperations => {
    if (options.operations === undefined) throw UNWIRED();
    return options.operations;
  };

  const getJob: PushExecutionService["getJob"] = async (actor, id) => {
    const job = await operations().getJobDetail(actor, id, {
      includeEvents: true,
    });
    return job?.kind === "push" ? pushJobOf(job) : undefined;
  };

  return {
    async plan(actor, name) {
      const planned = await operations().planPush(actor, { route: name });
      return {
        id: planned.confirmationId,
        ...planned.display,
        expiresAt: new Date(planned.expiresAt).toISOString(),
      };
    },

    async apply(actor, confirmationId) {
      const started = await operations().applyPush(actor, { confirmationId });
      const job = await getJob(actor, started.jobId);
      if (job === undefined)
        throw new CliError("internal_error", "Push job could not be created.");
      return job;
    },

    getJob,

    async listJobs(actor) {
      const jobs = await operations().listJobDetails(actor, {
        kind: "push",
        limit: 50,
      });
      return jobs.map(pushJobOf);
    },

    async previousUnresolved(actor, name) {
      if (options.config === undefined) return undefined;
      const route = await options.config.requireSavedPush(name);
      const latest = await operations().latestJobForTarget(
        actor,
        "push",
        route.hostingProfile,
        route.targetEnvId,
      );
      if (latest === undefined || !UNRESOLVED.has(latest.status))
        return undefined;
      return getJob(actor, latest.id);
    },

    async resolve(actor, id, outcome) {
      // Of this kind, or not found: a setup id must not be settled as a push.
      if ((await getJob(actor, id)) === undefined)
        throw new CliError("not_found", "Not found.");
      await operations().resolveNeedsVerification(actor, id, { outcome });
      const job = await getJob(actor, id);
      if (job === undefined) throw new CliError("not_found", "Not found.");
      return job;
    },

    snapshot: () => undefined,
    list: () => [],
    refresh: () => Promise.resolve(),
    startMonitoring: () => undefined,
    shutdown: () => Promise.resolve(),
  };
}
