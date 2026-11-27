// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Backup restore and backup creation for the dashboard: catalog reads and plan
 * and apply over the durable {@link HostingOperations}.
 *
 * `catalog` is the only thing that talks to a provider here, and it is a
 * read-only inline request (the listing the operator chooses from). Everything
 * that changes anything goes through the operations layer: `plan` prepares and
 * issues the one-use confirmation, `start` consumes it and returns the queued
 * job at once, the alarm sends the single provider request and observes it.
 * Neither flow creates a backup behind the operator's back: a restore never
 * does, and "Create backup" is its own explicit confirmation.
 *
 * ### Legacy members
 *
 * `snapshot`, `list` and `shutdown` are still called by `routes.ts` and
 * `server.ts` (outside this slice). They hold no state; the page loaders must
 * move to `getJob` / `listJobs` (see the hand-off notes).
 */

import { CliError } from "../../errors.js";
import type { Actor } from "../../cloudflare/actor.js";
import type {
  DashboardHostingOperations,
  JobDetail,
} from "../../cloudflare/jobs/operations.js";
import type { JobEventView, JobStatusName } from "../../cloudflare/ops-port.js";
import type { HostingClientFactory } from "../../hosting/factory.js";
import { applyHqCapabilityPolicy } from "../../hosting/capabilities.js";
import { asRecord } from "../../json.js";
import { normalizeSiteUrl } from "../../provisioning/site-url.js";
import { formatTimestamp } from "../timestamp.js";

export interface RestoreTarget {
  readonly profile: string;
  readonly site: string;
  readonly env: string;
}
export interface RestoreReview extends RestoreTarget {
  readonly provider?: string;
  readonly operation?: "create";
  /** The one-use handle for a plan; the job id for a job. */
  readonly id: string;
  readonly targetUrl: string;
  readonly backupId: string;
  readonly expiresAt: number;
}
export interface RestoreJob {
  readonly review: RestoreReview;
  readonly status: JobStatusName;
  readonly message: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  /** Who started it. Display only. */
  readonly startedBy?: string;
  readonly operationId?: string;
  /** Newest last. Present when the job was read with its events. */
  readonly events?: readonly JobEventView[];
  /**
   * Which re-arm of the progress stream this render belongs to (see
   * `views/job-progress.ts`). Set by the status handler, never stored.
   */
  readonly streamRev?: number;
}
export interface RestoreCatalog {
  readonly target: RestoreTarget;
  readonly targetUrl: string;
  readonly provider: string;
  readonly backups: readonly { id: string; label: string }[];
}

/** Extract display-only catalog entries; authorization remains in prepareBackupRestore. */
export function backupChoices(value: unknown): { id: string; label: string }[] {
  const entries = new Map<string, string>();
  function visit(value: unknown, collection: boolean): void {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, collection);
      return;
    }
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (collection) {
      const id = row.backup_id ?? row.backupId ?? row.id ?? row.uuid;
      if (row.kind === "site_version" && row.status !== "completed") return;
      if (typeof id === "string" || typeof id === "number") {
        const date =
          row.created_at ?? row.createdAt ?? row.timestamp ?? row.date;
        const label =
          formatTimestamp(date) ??
          (typeof date === "string" && date ? date : `Backup ${String(id)}`);
        entries.set(String(id), label);
      }
    }
    for (const [key, child] of Object.entries(row))
      visit(
        child,
        collection ||
          ["backups", "data", "items", "result", "results"].includes(key),
      );
  }
  visit(value, Array.isArray(value));
  return [...entries].map(([id, label]) => ({ id, label }));
}

export type RestoreOperation = "restore" | "create";

export interface RestoreServiceOptions {
  /** The durable engine's operations. Without it plan/apply are `provider_unsupported`. */
  readonly operations?: DashboardHostingOperations;
  /** For the read-only catalog. Without it `catalog` is `provider_unsupported`. */
  readonly hosting?: HostingClientFactory;
}

export interface RestoreService {
  /** A read-only listing of the environment's backups. */
  catalog(target: RestoreTarget): Promise<RestoreCatalog>;
  /** Verify the backup in the target's catalog and issue the one-use confirmation. */
  plan(
    actor: Actor,
    target: RestoreTarget,
    backupId: string,
    allContent: boolean,
    notifiedUserId: string,
  ): Promise<RestoreReview>;
  /** Plan an explicit "Create backup". */
  planCreate(actor: Actor, target: RestoreTarget): Promise<RestoreReview>;
  /**
   * Consume the confirmation and queue the job. Returns at once. The caller names
   * the operation: a confirmation of the other kind is `not_found` (and burned).
   */
  start(
    actor: Actor,
    id: string,
    operation: RestoreOperation,
  ): Promise<RestoreJob>;
  getJob(actor: Actor, id: string): Promise<RestoreJob | undefined>;
  /** Newest first: restores and backups. */
  listJobs(actor: Actor): Promise<readonly RestoreJob[]>;
  /** Operator verdict for a job stuck in `needs_verification`. Dashboard only. */
  resolve(
    actor: Actor,
    id: string,
    outcome: "succeeded" | "failed",
  ): Promise<RestoreJob>;

  /** Legacy: holds no state; still read by `routes.ts`. Always `undefined`. */
  snapshot(id: string): RestoreJob | undefined;
  /** Legacy: holds no state; still read by `routes.ts`. Always empty. */
  list(): readonly RestoreJob[];
  /** Legacy: nothing to stop. */
  shutdown(): Promise<void>;
}

const UNWIRED = (): CliError =>
  new CliError(
    "provider_unsupported",
    "Restore is unavailable: the job engine is not connected.",
  );

function metaText(
  meta: Record<string, unknown> | undefined,
  key: string,
): string {
  const value = meta?.[key];
  return typeof value === "string" ? value : "";
}

/** A restore or backup job as the dashboard shows it. Total over missing display data. */
export function restoreJobOf(job: JobDetail): RestoreJob {
  const meta = asRecord(job.meta);
  const create = job.kind === "backup-create";
  return {
    review: {
      profile: job.profile,
      site: metaText(meta, "siteId"),
      env: job.targetEnvId,
      ...(create ? { operation: "create" as const } : {}),
      ...(metaText(meta, "provider") === ""
        ? {}
        : { provider: metaText(meta, "provider") }),
      id: job.id,
      targetUrl:
        metaText(meta, "targetUrl") || "Destination environment (URL unknown)",
      backupId: create ? metaText(meta, "label") : metaText(meta, "backupId"),
      expiresAt: job.createdAt,
    },
    status: job.status,
    message: job.message,
    startedAt: job.startedAt ?? job.createdAt,
    finishedAt: job.finishedAt,
    startedBy: job.startedBy,
    ...(job.operationId === null ? {} : { operationId: job.operationId }),
    ...(job.events.length === 0 ? {} : { events: job.events }),
  };
}

export function createRestoreService(
  options: RestoreServiceOptions,
): RestoreService;
/**
 * Legacy positional wiring, still used by `src/web/server.ts`. It yields a
 * service that is not connected to the job engine.
 */
export function createRestoreService(
  store: unknown,
  hosting: unknown,
  now?: unknown,
): RestoreService;
export function createRestoreService(...args: unknown[]): RestoreService {
  const first = args[0];
  const options: RestoreServiceOptions =
    typeof first === "object" &&
    first !== null &&
    ("operations" in first || "hosting" in first) &&
    !("requireHostingProfile" in first)
      ? (first as RestoreServiceOptions)
      : {};
  const operations = (): DashboardHostingOperations => {
    if (options.operations === undefined) throw UNWIRED();
    return options.operations;
  };

  const getJob: RestoreService["getJob"] = async (actor, id) => {
    const job = await operations().getJobDetail(actor, id, {
      includeEvents: true,
    });
    return job?.kind === "restore" || job?.kind === "backup-create"
      ? restoreJobOf(job)
      : undefined;
  };

  const reviewOf = (
    target: RestoreTarget,
    planned: {
      readonly confirmationId: string;
      readonly expiresAt: number;
    },
    extra: {
      readonly targetUrl: string;
      readonly backupId: string;
      readonly provider?: string;
      readonly operation?: "create";
    },
  ): RestoreReview => ({
    ...target,
    id: planned.confirmationId,
    expiresAt: planned.expiresAt,
    ...extra,
  });

  return {
    async catalog(target) {
      if (!target.profile || !target.site || !target.env)
        throw new CliError(
          "usage_error",
          "Select a hosting environment from Sites.",
        );
      if (options.hosting === undefined) throw UNWIRED();
      const client = await options.hosting.clientFromProfile(target.profile);
      const capabilities = applyHqCapabilityPolicy(
        await client.read({ kind: "capabilities" }),
      );
      const names = ["backups.list", "backups.restore"];
      if (
        !Array.isArray(capabilities) ||
        !names.every((name) =>
          capabilities.some((entry: unknown) => {
            const row = asRecord(entry);
            return row?.name === name && row.supported === true;
          }),
        )
      )
        throw new CliError(
          "provider_unsupported",
          "This backup operation is not available for this hosting account.",
        );
      const environment = (await client.listEnvironments(target.site)).find(
        (candidate) => candidate.id === target.env,
      );
      if (!environment?.primaryDomain)
        throw new CliError(
          "not_found",
          "The provider could not identify the destination environment and URL.",
        );
      return {
        target,
        targetUrl: normalizeSiteUrl(environment.primaryDomain, {}, "--url")
          .siteUrl,
        provider: client.provider,
        backups: backupChoices(
          await client.read({ kind: "backups", envId: target.env }),
        ),
      };
    },

    async plan(actor, target, backupId, allContent, notifiedUserId) {
      if (!target.profile || !target.site || !target.env)
        throw new CliError(
          "usage_error",
          "Select a hosting environment from Sites.",
        );
      const planned = await operations().planRestore(actor, {
        profile: target.profile,
        siteId: target.site,
        targetEnvironmentId: target.env,
        backupId,
        allContent,
        ...(notifiedUserId ? { notifiedUserId } : {}),
      });
      return reviewOf(target, planned, {
        targetUrl: planned.display.targetUrl ?? "",
        backupId: planned.plan.backupId,
        provider: planned.plan.provider,
      });
    },

    async planCreate(actor, target) {
      if (!target.profile || !target.site || !target.env)
        throw new CliError(
          "usage_error",
          "Select a hosting environment from Sites.",
        );
      const planned = await operations().planBackupCreate(actor, {
        profile: target.profile,
        siteId: target.site,
        envId: target.env,
      });
      return reviewOf(target, planned, {
        targetUrl: planned.plan.targetUrl,
        backupId: planned.plan.tag,
        provider: planned.plan.provider,
        operation: "create",
      });
    },

    async start(actor, id, operation) {
      const started =
        operation === "create"
          ? await operations().applyBackupCreate(actor, { confirmationId: id })
          : await operations().applyRestore(actor, { confirmationId: id });
      const job = await getJob(actor, started.jobId);
      if (job === undefined)
        throw new CliError("internal_error", "The job could not be created.");
      return job;
    },

    getJob,

    async listJobs(actor) {
      const jobs = await operations().listJobDetails(actor, { limit: 100 });
      return jobs
        .filter((job) => job.kind === "restore" || job.kind === "backup-create")
        .map(restoreJobOf);
    },

    async resolve(actor, id, outcome) {
      // Of this kind, or not found: a push id must not be settled as a restore.
      if ((await getJob(actor, id)) === undefined)
        throw new CliError("not_found", "Not found.");
      await operations().resolveNeedsVerification(actor, id, { outcome });
      const job = await getJob(actor, id);
      if (job === undefined) throw new CliError("not_found", "Not found.");
      return job;
    },

    snapshot: () => undefined,
    list: () => [],
    shutdown: () => Promise.resolve(),
  };
}
