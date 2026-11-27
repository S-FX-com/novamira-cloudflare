// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `HostingOperations` (src/cloudflare/ops-port.ts) over the durable stores: the
 * one place plan/apply confirmations, the active-job guard, the principal
 * re-check and the audit trail live, for the dashboard and for MCP alike.
 *
 * What this module does **not** do: run anything. `apply*` and `startSetup`
 * insert a queued job, arm the alarm through the injected `wake()` and return.
 * The alarm (`engine.ts`) claims the job and the runners
 * (`runners/*.ts`) talk to the provider.
 *
 * Rules enforced here (DESIGN section 7):
 *
 * - A confirmation is bound to its planner (principal; for MCP also client and
 *   grant) and consumed by the store's single non-throwing transaction. The
 *   `{ ok: false }` verdict is turned into the uniform `not_found` / `conflict`
 *   error only AFTER that transaction returned, so "burned even on failure"
 *   holds. A confirmation id is returned to its planner and nowhere else; it is
 *   never logged, audited or echoed in an error.
 * - Every mutating MCP call first proves the grant still exists and
 *   `PrincipalStore.isActive(actorKey, grant.createdAt)` still holds, so the
 *   admin kill switch is a strongly consistent cut-off. Any failure there is
 *   the same `not_found` as an unknown confirmation.
 * - A saved push is snapshotted into the confirmation. The runner compares the
 *   live route with the snapshot immediately before it sends anything (the
 *   authoritative check); `applyPush` also checks right after consuming, which
 *   only yields the synchronous `conflict` for the caller.
 * - `resolveNeedsVerification` is dashboard-only, audit-logged, and valid only
 *   for a job that is currently `needs_verification`.
 */

import { CliError } from "../../errors.js";
import { cpanelFamily } from "../../hosting/types.js";
import { prepareEnvironmentPush } from "../../hosting/environment-push.js";
import { prepareBackupRestore } from "../../hosting/backup-restore.js";
import { applyHqCapabilityPolicy } from "../../hosting/capabilities.js";
import { asRecord } from "../../json.js";
import { normalizeSiteUrl } from "../../provisioning/site-url.js";
import { MANUAL_CLEANUP_RETRY_MS } from "../../hosting/setup-run.js";
import { redactText } from "../../output/redact.js";
import { actorKey, type Actor } from "../actor.js";
import type { Job, JobKind } from "../do/stores/jobs.js";
import type { Obligation } from "../do/stores/ledger.js";
import type {
  HostingOperations,
  JobEventView,
  JobKindName,
  JobListInput,
  JobStartView,
  JobView,
  PlanView,
  PushPlanInput,
  RestorePlanInput,
  SetupInput,
} from "../ops-port.js";
import type { BackupRestorePlan } from "../../hosting/backup-restore.js";
import type { EnvironmentPushPlan } from "../../hosting/environment-push.js";
import {
  digestOf,
  PAYLOAD_VERSION,
  parseBackupCreateJobInput,
  parsePushJobInput,
  parseRestoreJobInput,
  type BackupCreateJobInput,
  type PushJobInput,
  type RestoreJobInput,
  type SetupJobInput,
} from "./payloads.js";
import type { OperationsDependencies } from "./world.js";

/* -------------------------------------------------------------------------- */
/* Dashboard extensions (additive to the port)                                 */
/* -------------------------------------------------------------------------- */

/** What the review page prints for a push; derived once, at plan time. */
export interface PushDisplay {
  readonly name: string;
  readonly profile: string;
  /** `Display name (id)`. */
  readonly source: string;
  readonly target: string;
  readonly sourceUrl: string;
  readonly targetUrl: string;
  readonly scope: string;
}

export interface BackupCreatePlanInput {
  readonly profile: string;
  readonly siteId: string;
  readonly envId: string;
}

export interface BackupCreatePlan {
  readonly provider: string;
  readonly profile: string;
  readonly siteId: string;
  readonly envId: string;
  /** The provider-side label the backup will carry. */
  readonly tag: string;
  /** The environment's primary URL, for the review page. */
  readonly targetUrl: string;
}

/** What the restore review page prints; present when the caller named the site. */
export interface RestoreDisplay {
  readonly profile: string;
  readonly environment: string;
  readonly backupId: string;
  /** Only when the caller said which site the environment is in. */
  readonly siteId?: string;
  /** `undefined` when the caller did not say which site the environment is in. */
  readonly targetUrl?: string;
}

/**
 * A job as the dashboard renders it: the port's {@link JobView} plus the
 * display metadata that was recorded at plan time and the provider operation id
 * (an operator checking the provider's own dashboard wants it). Never handed to
 * MCP, which uses the plain view.
 */
export interface JobDetail extends JobView {
  readonly meta: unknown;
  readonly operationId: string | null;
  /**
   * Temporary files of this job that are not yet confirmed removed (a setup's
   * cleanup obligations). Empty once everything is verified gone or resolved.
   */
  readonly cleanup: readonly CleanupObligationView[];
}

/** One open cleanup obligation as the job page shows it. No secret, ever. */
export interface CleanupObligationView {
  /** The id the operator action takes. */
  readonly id: string;
  /** `hostinger-helper`, `cpanel-installer` or `whm-session`. */
  readonly kind: string;
  readonly provider: string;
  readonly createdAt: number;
  readonly attempts: number;
  readonly lastAttemptAt: number | null;
  /** Redacted, at most 500 characters. */
  readonly lastError: string | null;
  /** HQ cannot finish this one by itself; the operator confirms it by hand. */
  readonly manual: boolean;
}

/** What an operator's resolution of a cleanup obligation answers. */
export interface CleanupResolution {
  readonly obligationId: string;
  readonly jobId: string | null;
  readonly kind: string;
  /** Obligations of the same job that are still open. */
  readonly remaining: number;
}

/**
 * The port plus what only the dashboard needs. A superset: every member of
 * {@link HostingOperations} keeps its exact signature (the return types of
 * `planPush` and `planRestore` only gain fields).
 */
export interface DashboardHostingOperations extends HostingOperations {
  planPush(
    actor: Actor,
    input: PushPlanInput,
  ): Promise<PlanView<EnvironmentPushPlan> & { readonly display: PushDisplay }>;
  /**
   * `siteId` is optional (MCP does not know it). With it, the environment must
   * exist under that site and have a primary domain, and the review page gets
   * its URL.
   */
  planRestore(
    actor: Actor,
    input: RestorePlanInput & { readonly siteId?: string },
  ): Promise<
    PlanView<BackupRestorePlan> & { readonly display: RestoreDisplay }
  >;
  planBackupCreate(
    actor: Actor,
    input: BackupCreatePlanInput,
  ): Promise<PlanView<BackupCreatePlan>>;
  /** Burns the confirmation (even on failure) and queues the backup job. */
  applyBackupCreate(
    actor: Actor,
    input: { readonly confirmationId: string },
  ): Promise<JobStartView>;
  getJobDetail(
    actor: Actor,
    jobId: string,
    options?: {
      readonly includeEvents?: boolean;
      readonly afterEventId?: number;
    },
  ): Promise<JobDetail | undefined>;
  listJobDetails(
    actor: Actor,
    input?: JobListInput,
  ): Promise<readonly JobDetail[]>;
  /**
   * An operator confirms that a temporary setup artefact HQ could not remove by
   * itself (`cleanup.manual_required`) is gone, by hand. Dashboard only, a
   * note is required, nothing happens on the provider: the obligation is ended
   * and the decision is audited with the actor and the (redacted) note.
   * Unknown, already ended, still-running-job and not-yet-attempted obligations
   * (HQ always tries first) and any non-dashboard caller are refused.
   */
  resolveCleanupObligation(
    actor: Actor,
    obligationId: string,
    input: { readonly note: string },
  ): Promise<CleanupResolution>;
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

const NOT_FOUND: Readonly<Record<JobKind, string>> = {
  push: "Push confirmation expired or was already used. Check recent jobs before creating a new plan.",
  restore:
    "Restore confirmation expired or was already used. Check Activity before retrying.",
  "backup-create":
    "Backup confirmation expired or was already used. Check the backup list before creating another one.",
  setup: "Not found.",
};

const CONFLICT: Readonly<Record<JobKind, string>> = {
  push: "A push to this destination is already in progress or still needs verification. Open its job to check progress; no new push was sent.",
  restore: "A restore for this environment is already running.",
  "backup-create": "A backup for this environment is already running.",
  setup: "A setup for this environment is already running.",
};

const CAPACITY = "Too many jobs are running. Try again shortly.";

function notFound(kind: JobKind): CliError {
  return new CliError("not_found", NOT_FOUND[kind]);
}

function labelOf(actor: Actor): string {
  return actor.upn ?? actor.name ?? actor.oid;
}

function describe(environment: {
  readonly displayName: string;
  readonly id: string;
}): string {
  return `${environment.displayName === "" ? environment.id : environment.displayName} (${environment.id})`;
}

/* -------------------------------------------------------------------------- */
/* Views                                                                       */
/* -------------------------------------------------------------------------- */

function errorOf(job: Job): JobView["error"] {
  if (job.status !== "failed" && job.status !== "needs_verification")
    return null;
  const result = asRecord(job.result);
  if (typeof result?.code === "string" && typeof result.message === "string")
    return { code: result.code, message: result.message };
  return {
    code: job.status === "failed" ? "failed" : "needs_verification",
    message: job.message,
  };
}

function toView(job: Job, events: readonly JobEventView[]): JobView {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    profile: job.profile,
    targetEnvId: job.targetEnvId,
    message: job.message,
    startedBy: job.actorLabel ?? job.actorKey,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    result: job.result,
    error: errorOf(job),
    events,
  };
}

function toObligationView(obligation: Obligation): CleanupObligationView {
  return {
    id: obligation.id,
    kind: obligation.kind,
    provider: obligation.provider,
    createdAt: obligation.createdAt,
    attempts: obligation.attempts,
    lastAttemptAt: obligation.lastAttemptAt,
    lastError: obligation.lastError,
    // A removal HQ cannot do is put off by a day; an ordinary retry never is.
    manual:
      obligation.lastAttemptAt !== null &&
      obligation.dueAt - obligation.lastAttemptAt >= MANUAL_CLEANUP_RETRY_MS,
  };
}

function toDetail(
  job: Job,
  events: readonly JobEventView[],
  cleanup: readonly Obligation[],
): JobDetail {
  return {
    ...toView(job, events),
    meta: job.meta,
    operationId: job.operationId,
    cleanup: cleanup.map(toObligationView),
  };
}

/* -------------------------------------------------------------------------- */
/* The implementation                                                          */
/* -------------------------------------------------------------------------- */

const NOTE_LIMIT = 500;

export function createHostingOperations(
  dependencies: OperationsDependencies,
): DashboardHostingOperations {
  const { config, hosting, stores, wake, now } = dependencies;
  const { confirmations, jobs, principals, grants, audit, history, ledger } =
    stores;

  const record = (
    actor: Actor | "system",
    kind: string,
    subject: string,
    detail: Readonly<Record<string, unknown>> = {},
  ): void => {
    try {
      audit.append({
        actor,
        kind,
        subject,
        detail:
          actor !== "system" && actor.clientId !== undefined
            ? { ...detail, clientId: actor.clientId }
            : detail,
      });
    } catch {
      // The audit trail must never turn a state change into a failure the
      // caller would retry; a row that cannot be written is a diagnostics issue.
    }
  };

  /**
   * MCP only: the grant must still exist, belong to this principal and client,
   * be unexpired, and the principal must still be active for it. Fail closed.
   */
  const requireLiveGrant = (actor: Actor, kind: JobKind): void => {
    if (actor.channel !== "mcp") return;
    let live = false;
    try {
      const key = actorKey(actor);
      const grant =
        actor.grantId === undefined ? undefined : grants.get(actor.grantId);
      live =
        grant?.principalKey === key &&
        grant.clientId === actor.clientId &&
        (grant.expiresAt === null || grant.expiresAt > now()) &&
        principals.isActive(key, grant.createdAt);
    } catch {
      live = false;
    }
    if (live) return;
    record(actor, "mcp.refused", "grant", { kind });
    throw notFound(kind);
  };

  const refusedApply = (
    actor: Actor,
    kind: JobKind,
    outcome: Extract<
      ReturnType<typeof confirmations.consume>,
      { readonly ok: false }
    >,
    auditKind: string,
  ): CliError => {
    record(actor, auditKind, kind, {
      outcome: "refused",
      reason: outcome.reason,
      detail: outcome.detail,
    });
    if (outcome.reason === "not_found") return notFound(kind);
    return new CliError(
      "conflict",
      outcome.detail === "capacity" ? CAPACITY : CONFLICT[kind],
    );
  };

  /**
   * Consume `id` and return the queued job, or throw the uniform error. After a
   * successful consume the optional `stale` check compares the live
   * configuration with the plan (async, so it can only produce the synchronous
   * `conflict`; the runner repeats it before it sends anything).
   */
  async function consume<Payload>(
    actor: Actor,
    kind: JobKind,
    id: string,
    auditKind: string,
    parse: (value: unknown) => Payload | undefined,
    stale?: (payload: Payload) => Promise<string | undefined>,
  ): Promise<{ readonly job: Job; readonly payload: Payload }> {
    requireLiveGrant(actor, kind);
    const outcome = confirmations.consume({ id, kind, actor });
    if (!outcome.ok) throw refusedApply(actor, kind, outcome, auditKind);
    const job = outcome.job;
    const payload = parse(outcome.confirmation.payload);
    if (job === null) throw notFound(kind);
    if (payload === undefined) {
      failQueued(job, "The plan could not be read. Review a new plan.");
      throw notFound(kind);
    }
    const reason = stale === undefined ? undefined : await stale(payload);
    if (reason !== undefined) {
      failQueued(job, reason);
      record(actor, auditKind, job.id, { outcome: "stale", kind });
      throw new CliError("conflict", reason);
    }
    return { job, payload };
  }

  /** Fail a still-queued job we just created. If the alarm already took it, its own check decides. */
  function failQueued(job: Job, message: string): void {
    if (jobs.claim(job.id) === undefined) return;
    jobs.finish(job.id, {
      status: "failed",
      message,
      result: { code: "conflict", message },
    });
    jobs.appendEvent(job.id, "error", message);
  }

  const started = (job: Job, created = true): JobStartView => ({
    jobId: job.id,
    status: job.status,
    created,
  });

  async function profileDigest(name: string): Promise<string> {
    const entry = await config.requireHostingProfile(name);
    return digestOf(entry.profile);
  }

  /* ---- push --------------------------------------------------------------- */

  async function planPush(
    actor: Actor,
    input: PushPlanInput,
  ): Promise<
    PlanView<EnvironmentPushPlan> & { readonly display: PushDisplay }
  > {
    requireLiveGrant(actor, "push");
    const route = await config.requireSavedPush(input.route.trim());
    if (
      jobs.findActive("push", route.hostingProfile, route.targetEnvId) !==
      undefined
    )
      throw new CliError(
        "conflict",
        "A previous push to this destination is still in progress or needs verification. Check its job before starting another push.",
      );
    const digest = await profileDigest(route.hostingProfile);
    const client = await hosting.clientFromProfile(route.hostingProfile);
    const plan = await prepareEnvironmentPush(client, {
      siteId: route.siteId,
      sourceEnvironmentId: route.sourceEnvId,
      targetEnvironmentId: route.targetEnvId,
      database: route.pushDb,
      allFiles: route.pushFiles,
      files: [],
      searchReplace: route.searchReplace,
    });
    if (
      (plan.source.primaryDomain?.trim() ?? "") === "" ||
      (plan.target.primaryDomain?.trim() ?? "") === ""
    )
      throw new CliError(
        "provider_error",
        "The hosting provider did not supply both environment URLs. No push can be confirmed until the source and destination can be identified.",
      );
    const sourceUrl = normalizeSiteUrl(
      plan.source.primaryDomain ?? "",
      {},
      "--url",
    ).siteUrl;
    const targetUrl = normalizeSiteUrl(
      plan.target.primaryDomain ?? "",
      {},
      "--url",
    ).siteUrl;
    if (sourceUrl === targetUrl)
      throw new CliError(
        "conflict",
        "The source and destination report the same URL. Verify the hosting environments before pushing.",
      );
    const display: PushDisplay = {
      name: route.name,
      profile: route.hostingProfile,
      source: describe(plan.source),
      target: describe(plan.target),
      sourceUrl,
      targetUrl,
      scope: [
        plan.database ? "database" : "",
        plan.allFiles ? "all files" : "",
        plan.searchReplace ? "search-replace" : "",
      ]
        .filter(Boolean)
        .join(", "),
    };
    const payload: PushJobInput = {
      version: PAYLOAD_VERSION,
      route,
      profileDigest: digest,
      plan,
    };
    const issued = confirmations.issue({
      kind: "push",
      actor,
      payload,
      job: {
        kind: "push",
        profile: route.hostingProfile,
        targetEnvId: route.targetEnvId,
        meta: display,
      },
    });
    record(actor, "push.plan", route.name, {
      profile: route.hostingProfile,
      target: route.targetEnvId,
    });
    return {
      confirmationId: issued.confirmationId,
      expiresAt: issued.expiresAt,
      plan,
      display,
    };
  }

  async function applyPush(
    actor: Actor,
    input: { readonly confirmationId: string },
  ): Promise<JobStartView> {
    const { job, payload } = await consume(
      actor,
      "push",
      input.confirmationId,
      "push.apply",
      parsePushJobInput,
      async (planned) => {
        const live = await config.getSavedPush(planned.route.name);
        if (live === undefined || digestOf(live) !== digestOf(planned.route))
          return "The push changed after planning. Review a new plan.";
        const entry = await config.getHostingProfile(
          planned.route.hostingProfile,
        );
        return entry === undefined || digestOf(entry) !== planned.profileDigest
          ? "The hosting account changed after planning. Review a new plan."
          : undefined;
      },
    );
    record(actor, "push.apply", job.id, {
      outcome: "queued",
      profile: payload.route.hostingProfile,
      target: payload.route.targetEnvId,
      route: payload.route.name,
    });
    wake();
    return started(job);
  }

  /* ---- restore ------------------------------------------------------------ */

  async function planRestore(
    actor: Actor,
    input: RestorePlanInput & { readonly siteId?: string },
  ): Promise<
    PlanView<BackupRestorePlan> & { readonly display: RestoreDisplay }
  > {
    requireLiveGrant(actor, "restore");
    const profile = input.profile.trim();
    const digest = await profileDigest(profile);
    const client = await hosting.clientFromProfile(profile);
    const plan = await prepareBackupRestore(client, {
      targetEnvironmentId: input.targetEnvironmentId,
      backupId: input.backupId,
      allContent: input.allContent,
      ...(input.notifiedUserId === undefined || input.notifiedUserId === ""
        ? {}
        : { notifiedUserId: input.notifiedUserId }),
    });
    let targetUrl: string | undefined;
    const siteId = input.siteId?.trim() ?? "";
    if (siteId !== "") {
      const environment = (await client.listEnvironments(siteId)).find(
        (candidate) => candidate.id === plan.targetEnvironmentId,
      );
      if (
        environment?.primaryDomain === undefined ||
        environment.primaryDomain === ""
      )
        throw new CliError(
          "not_found",
          "The provider could not identify the destination environment and URL.",
        );
      targetUrl = normalizeSiteUrl(
        environment.primaryDomain,
        {},
        "--url",
      ).siteUrl;
    }
    const display: RestoreDisplay = {
      profile,
      environment: plan.targetEnvironmentId,
      backupId: plan.backupId,
      ...(siteId === "" ? {} : { siteId }),
      ...(targetUrl === undefined ? {} : { targetUrl }),
    };
    const payload: RestoreJobInput = {
      version: PAYLOAD_VERSION,
      profile,
      profileDigest: digest,
      plan,
    };
    const issued = confirmations.issue({
      kind: "restore",
      actor,
      payload,
      job: {
        kind: "restore",
        profile,
        targetEnvId: plan.targetEnvironmentId,
        meta: display,
      },
    });
    record(actor, "restore.plan", plan.targetEnvironmentId, {
      profile,
      backupId: plan.backupId,
    });
    return {
      confirmationId: issued.confirmationId,
      expiresAt: issued.expiresAt,
      plan,
      display,
    };
  }

  async function applyRestore(
    actor: Actor,
    input: { readonly confirmationId: string },
  ): Promise<JobStartView> {
    const { job, payload } = await consume(
      actor,
      "restore",
      input.confirmationId,
      "restore.apply",
      parseRestoreJobInput,
      async (planned) => {
        const entry = await config.getHostingProfile(planned.profile);
        return entry === undefined || digestOf(entry) !== planned.profileDigest
          ? "The hosting account changed after confirmation. Review a new plan."
          : undefined;
      },
    );
    record(actor, "restore.apply", job.id, {
      outcome: "queued",
      profile: payload.profile,
      target: payload.plan.targetEnvironmentId,
    });
    wake();
    return started(job);
  }

  /* ---- backup creation (dashboard only) ----------------------------------- */

  async function planBackupCreate(
    actor: Actor,
    input: BackupCreatePlanInput,
  ): Promise<PlanView<BackupCreatePlan>> {
    requireLiveGrant(actor, "backup-create");
    const profile = input.profile.trim();
    const siteId = input.siteId.trim();
    const envId = input.envId.trim();
    if (profile === "" || siteId === "" || envId === "")
      throw new CliError(
        "usage_error",
        "Select a hosting environment from Sites.",
      );
    const digest = await profileDigest(profile);
    const client = await hosting.clientFromProfile(profile);
    const capabilities = applyHqCapabilityPolicy(
      await client.read({ kind: "capabilities" }),
    );
    const supported =
      Array.isArray(capabilities) &&
      capabilities.some((entry: unknown) => {
        const row = asRecord(entry);
        return row?.name === "backups.create" && row.supported === true;
      });
    if (!supported)
      throw new CliError(
        "provider_unsupported",
        "This backup operation is not available for this hosting account.",
      );
    const environment = (await client.listEnvironments(siteId)).find(
      (candidate) => candidate.id === envId,
    );
    if (
      environment?.primaryDomain === undefined ||
      environment.primaryDomain === ""
    )
      throw new CliError(
        "not_found",
        "The provider could not identify the destination environment and URL.",
      );
    const plan: BackupCreatePlan = {
      provider: client.provider,
      profile,
      siteId,
      envId,
      tag: `Novamira HQ ${new Date(now()).toISOString()}`,
      targetUrl: normalizeSiteUrl(environment.primaryDomain, {}, "--url")
        .siteUrl,
    };
    const payload: BackupCreateJobInput = {
      version: PAYLOAD_VERSION,
      profile,
      profileDigest: digest,
      provider: plan.provider,
      envId,
      siteId,
      tag: plan.tag,
    };
    const issued = confirmations.issue({
      kind: "backup-create",
      actor,
      payload,
      job: {
        kind: "backup-create",
        profile,
        targetEnvId: envId,
        meta: {
          profile,
          environment: envId,
          label: plan.tag,
          provider: plan.provider,
          siteId,
          targetUrl: plan.targetUrl,
        },
      },
    });
    record(actor, "backup.plan", envId, { profile });
    return {
      confirmationId: issued.confirmationId,
      expiresAt: issued.expiresAt,
      plan,
    };
  }

  async function applyBackupCreate(
    actor: Actor,
    input: { readonly confirmationId: string },
  ): Promise<JobStartView> {
    const { job, payload } = await consume(
      actor,
      "backup-create",
      input.confirmationId,
      "backup.apply",
      parseBackupCreateJobInput,
      async (planned) => {
        const entry = await config.getHostingProfile(planned.profile);
        return entry === undefined || digestOf(entry) !== planned.profileDigest
          ? "The hosting account changed after confirmation. Review a new plan."
          : undefined;
      },
    );
    record(actor, "backup.apply", job.id, {
      outcome: "queued",
      profile: payload.profile,
      target: payload.envId,
    });
    wake();
    return started(job);
  }

  /* ---- setup -------------------------------------------------------------- */

  async function startSetup(
    actor: Actor,
    input: SetupInput,
  ): Promise<JobStartView> {
    requireLiveGrant(actor, "setup");
    const profile = input.profile.trim();
    const envId = input.envId.trim();
    if (profile === "" || envId === "")
      throw new CliError(
        "usage_error",
        "Setup needs a hosting profile and an environment; open it from the Sites page.",
      );
    // Before the job exists, so an unknown profile is a start failure, not an
    // instant failed job.
    const entry = await config.requireHostingProfile(profile);
    if (
      input.temporaryInstaller === true &&
      !cpanelFamily(entry.profile.provider)
    )
      throw new CliError(
        "usage_error",
        "The temporary installer approval applies only to cPanel accounts without WP Toolkit, directly or through WHM.",
      );
    const payload: SetupJobInput = {
      version: PAYLOAD_VERSION,
      profile,
      envId,
      aiAbilities: input.aiAbilities,
      ...(input.temporaryInstaller === true
        ? { temporaryInstaller: true }
        : {}),
    };
    const result = jobs.enqueue(
      {
        kind: "setup",
        profile,
        targetEnvId: envId,
        actor,
        input: payload,
        message: "Setup is queued.",
      },
      { onActive: "return-existing" },
    );
    if (!result.ok)
      throw new CliError(
        "conflict",
        result.reason === "capacity" ? CAPACITY : CONFLICT.setup,
      );
    record(actor, "setup.start", result.job.id, {
      profile,
      target: envId,
      created: result.created,
    });
    if (result.created) {
      jobs.appendEvent(result.job.id, "info", "Setup job queued.");
      wake();
    }
    return started(result.job, result.created);
  }

  /* ---- reads -------------------------------------------------------------- */

  function eventsOf(
    job: Job,
    options: {
      readonly includeEvents?: boolean;
      readonly afterEventId?: number;
    } = {},
  ): JobEventView[] {
    if (options.includeEvents !== true) return [];
    return jobs.events(job.id, options.afterEventId ?? 0).map((event) => ({
      id: event.id,
      at: event.at,
      level: event.level,
      message: event.message,
    }));
  }

  const kindName = (kind: JobKindName): JobKind => kind;

  /* ---- operator resolution ------------------------------------------------ */

  async function settleHistory(
    job: Job,
    outcome: "succeeded" | "failed",
  ): Promise<void> {
    try {
      if (job.workflowId !== null)
        await history.finishWorkflow(job.workflowId, outcome);
      for (const entry of await history.list(job.profile)) {
        const mine =
          entry.pushJobId === job.id ||
          (job.operationId !== null && entry.operationId === job.operationId);
        if (mine && entry.status !== "succeeded" && entry.status !== "failed")
          await history.finish(entry.id, outcome);
      }
    } catch {
      // The job row is the record of truth for the operator's decision.
    }
  }

  async function resolveNeedsVerification(
    actor: Actor,
    jobId: string,
    input: {
      readonly outcome: "succeeded" | "failed";
      readonly note?: string;
    },
  ): Promise<JobView> {
    if (actor.channel !== "dashboard")
      throw new CliError("not_found", "Not found.");
    // Runtime check: a JSON body can carry anything, whatever the type says.
    const requested: string = input.outcome;
    if (requested !== "succeeded" && requested !== "failed")
      throw new CliError(
        "usage_error",
        "The outcome must be succeeded or failed.",
      );
    const note = redactText((input.note ?? "").trim()).slice(0, NOTE_LIMIT);
    const message = `Confirmed ${input.outcome} by ${labelOf(actor)} after checking the hosting provider.${note === "" ? "" : ` Note: ${note}`}`;
    const transition = jobs.resolveVerification(jobId, {
      outcome: input.outcome,
      message,
      resolvedBy: "operator",
    });
    if (!transition.applied) {
      record(actor, "job.resolve", jobId, { outcome: "refused" });
      throw new CliError("not_found", "Not found.");
    }
    record(actor, "job.resolve", jobId, {
      outcome: input.outcome,
      kind: transition.job.kind,
      profile: transition.job.profile,
      target: transition.job.targetEnvId,
      note,
    });
    await settleHistory(transition.job, input.outcome);
    return toView(
      transition.job,
      eventsOf(transition.job, { includeEvents: true }),
    );
  }

  /* ---- operator: a cleanup HQ cannot finish by itself ---------------------- */

  const OBLIGATION_ID = /^[0-9a-f]{32}$/u;

  function resolveCleanupObligation(
    actor: Actor,
    obligationId: string,
    input: { readonly note: string },
  ): Promise<CleanupResolution> {
    // Dashboard only, and an unknown id is the same "Not found" as everything
    // else: nothing here tells a caller which ids exist.
    if (actor.channel !== "dashboard")
      return Promise.reject(new CliError("not_found", "Not found."));
    // Runtime check: a JSON body can carry anything, whatever the type says.
    const rawNote: unknown = input.note;
    const note = redactText(
      typeof rawNote === "string" ? rawNote.trim() : "",
    ).slice(0, NOTE_LIMIT);
    if (note === "")
      return Promise.reject(
        new CliError(
          "usage_error",
          "Say what you checked before marking the cleanup resolved.",
        ),
      );
    const refuse = (reason: string, subject: string): CliError => {
      record(actor, "cleanup.resolve", subject, { outcome: "refused", reason });
      return new CliError("not_found", "Not found.");
    };
    // No `await` from here on: the read, the decision and the removal of the
    // obligation happen in one turn of the Durable Object, so two operators
    // cannot both end the same obligation.
    const obligation = OBLIGATION_ID.test(obligationId)
      ? ledger.get(obligationId)
      : undefined;
    if (obligation === undefined)
      return Promise.reject(refuse("unknown", "cleanup"));
    const owner =
      obligation.jobId === null ? undefined : jobs.get(obligation.jobId);
    if (owner?.status === "running")
      return Promise.reject(
        new CliError(
          "conflict",
          "This setup is still running; it removes its own temporary files. Try again when it has ended.",
        ),
      );
    // HQ always tries first: an obligation it has not yet attempted is worked by
    // the alarm within moments, and a person asserting it gone before that has
    // checked nothing HQ could not have checked itself.
    if (obligation.attempts === 0)
      return Promise.reject(
        new CliError(
          "conflict",
          "Novamira HQ has not tried to remove these files yet; it does so automatically within moments. If this is still listed afterwards, mark it resolved then.",
        ),
      );
    // The decision is on record BEFORE the obligation goes away; if it cannot
    // be recorded nothing changes.
    try {
      audit.append({
        actor,
        kind: "cleanup.resolve",
        subject: obligation.profile,
        detail: {
          outcome: "resolved",
          obligation: obligation.id,
          kind: obligation.kind,
          provider: obligation.provider,
          job: obligation.jobId,
          attempts: obligation.attempts,
          lastError: obligation.lastError,
          note,
        },
      });
    } catch {
      return Promise.reject(
        new CliError(
          "internal_error",
          "The decision could not be recorded in the audit trail, so nothing was changed.",
        ),
      );
    }
    if (!ledger.clear(obligation.id))
      return Promise.reject(refuse("already_resolved", obligation.profile));
    let remaining = 0;
    if (obligation.jobId !== null) {
      remaining = ledger.listForJob(obligation.jobId).length;
      jobs.appendEvent(
        obligation.jobId,
        "warn",
        `Cleanup of the temporary ${obligation.kind} marked resolved by ${labelOf(actor)} without a check by HQ. Note: ${note}`,
      );
    }
    return Promise.resolve({
      obligationId: obligation.id,
      jobId: obligation.jobId,
      kind: obligation.kind,
      remaining,
    });
  }

  return {
    planPush,
    applyPush,
    planRestore,
    applyRestore,
    planBackupCreate,
    applyBackupCreate,
    startSetup,

    getJob(actor, jobId, options) {
      const job = jobs.get(jobId);
      return Promise.resolve(
        job === undefined ? undefined : toView(job, eventsOf(job, options)),
      );
    },

    getJobDetail(actor, jobId, options) {
      const job = jobs.get(jobId);
      return Promise.resolve(
        job === undefined
          ? undefined
          : toDetail(job, eventsOf(job, options), ledger.listForJob(job.id)),
      );
    },

    listJobs(actor, input = {}) {
      return Promise.resolve(
        jobs
          .list({
            ...(input.kind === undefined ? {} : { kind: kindName(input.kind) }),
            ...(input.profile === undefined ? {} : { profile: input.profile }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          })
          .map((job) => toView(job, [])),
      );
    },

    listJobDetails(actor, input = {}) {
      return Promise.resolve(
        jobs
          .list({
            ...(input.kind === undefined ? {} : { kind: kindName(input.kind) }),
            ...(input.profile === undefined ? {} : { profile: input.profile }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          })
          .map((job) => toDetail(job, [], ledger.listForJob(job.id))),
      );
    },

    resolveNeedsVerification,
    resolveCleanupObligation,

    latestJobForTarget(actor, kind, profile, targetEnvId) {
      const job = jobs
        .list({ kind: kindName(kind), profile, limit: 100 })
        .find((candidate) => candidate.targetEnvId === targetEnvId);
      return Promise.resolve(job === undefined ? undefined : toView(job, []));
    },
  };
}
