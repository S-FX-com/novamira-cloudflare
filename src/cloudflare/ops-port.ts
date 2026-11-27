// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one seam between the two front ends (dashboard handlers, MCP tools) and
 * the work that can outlive a request: plan/apply confirmations and the
 * alarm-executed jobs behind them. **Types only.** No runtime code lives here.
 *
 * Why a port. Both front ends used to keep their own in-memory plan maps and
 * their own job registries. Hosted, there is exactly one durable implementation
 * (confirmations and jobs in the Workspace Durable Object, DESIGN §6–§7), and
 * both front ends call it through this interface, so "bound to the planning
 * principal", "burned even on failure", "one apply succeeds" and "an active job
 * holds its target" are enforced once.
 *
 * Who implements it: `src/cloudflare/jobs/operations.ts` (the jobs work
 * package). Who consumes it: the dashboard handlers/services under `src/web/`
 * (setup, push, restore) and the MCP tools under `src/mcp/`. The Durable Object
 * assembly constructs the implementation and hands it to both.
 *
 * Rules every implementation and every caller must keep:
 *
 * - **Authentication and OAuth scope are the caller's job; ownership is ours.**
 *   The MCP layer rejects a call whose grant lacks the tool's scope *before*
 *   calling in. The implementation binds every confirmation to the planning
 *   `Actor` (`oid`, plus `clientId` + `grantId` for the MCP channel) and refuses
 *   to apply a handle for anyone else with the uniform `not_found`.
 * - **Mutating MCP calls re-check the principal.** For `actor.channel === "mcp"`
 *   every `apply*` and `startSetup` confirms the grant still exists in the grants
 *   index and that `PrincipalStore.isActive(actorKey, grant.createdAt)` holds, so
 *   the admin kill switch is a strongly consistent cut-off (not KV-propagation
 *   bound). A failed check is `not_found`, never a distinguishable "disabled".
 * - **Plans are plain data.** No live `ProviderClient` is stored; `apply*`
 *   rebuilds the client and re-runs `prepare*`, exactly as the in-memory
 *   versions did. A confirmation is an unforgeable one-use handle, not proof of
 *   human review.
 * - **`apply*` and `startSetup` never run the mutation inline.** They insert a
 *   queued job, arm the alarm and return. The result of the provider mutation is
 *   observed through `getJob`. Accepted is not completed.
 * - **Errors are `CliError`s** with the existing taxonomy. Unknown, expired,
 *   already-used and not-yours confirmations are all `not_found` with one
 *   message; an active job on the same target is `conflict`.
 * - **Nothing here accepts a free-form argv or provider-native payload.** Push
 *   and restore take exactly the inputs below.
 */

import type { Actor } from "./actor.js";
import type { BackupRestorePlan } from "../hosting/backup-restore.js";
import type { EnvironmentPushPlan } from "../hosting/environment-push.js";

export type JobKindName = "setup" | "push" | "restore" | "backup-create";

export type JobStatusName =
  | "queued"
  | "running"
  | "observing"
  | "succeeded"
  | "failed"
  | "needs_verification";

export interface JobEventView {
  readonly id: number;
  /** Milliseconds since the Unix epoch. */
  readonly at: number;
  readonly level: "info" | "ok" | "warn" | "error";
  readonly message: string;
}

/**
 * What a caller may learn about a job. Redacted by construction: it carries no
 * provider secret, no raw error details and no confirmation id. A failure is
 * `{ code, message }` only.
 */
export interface JobView {
  readonly id: string;
  readonly kind: JobKindName;
  readonly status: JobStatusName;
  readonly profile: string;
  readonly targetEnvId: string;
  /** Short, human-readable, already redacted. */
  readonly message: string;
  /** Display label of whoever started it (`upn` or `name`, never an auth input). */
  readonly startedBy: string;
  readonly createdAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  /** Present once the job reached a terminal or `needs_verification` state. */
  readonly result: unknown;
  /** Present for `failed` / `needs_verification`. */
  readonly error: { readonly code: string; readonly message: string } | null;
  /** Newest last, bounded. Empty unless the caller asked for events. */
  readonly events: readonly JobEventView[];
}

export interface JobStartView {
  readonly jobId: string;
  readonly status: JobStatusName;
  /** `false` when an identical active job already held the target. */
  readonly created: boolean;
}

export interface PlanView<TPlan> {
  /** The one-use handle. Never log it. */
  readonly confirmationId: string;
  /** Milliseconds since the Unix epoch. */
  readonly expiresAt: number;
  readonly plan: TPlan;
}

export interface PushPlanInput {
  /** A saved push route name. Push parameters are never overridable. */
  readonly route: string;
}

export interface RestorePlanInput {
  readonly profile: string;
  readonly targetEnvironmentId: string;
  readonly backupId: string;
  /** Must be `true`: a restore overwrites the target's complete content. */
  readonly allContent: boolean;
  /** Kinsta only. */
  readonly notifiedUserId?: string;
}

export interface SetupInput {
  readonly profile: string;
  readonly envId: string;
  /** Explicit activation on an existing installation; new installs enable it. */
  readonly aiAbilities: boolean;
  /** cPanel (directly or through WHM) without WP Toolkit: explicit approval. */
  readonly temporaryInstaller?: boolean;
}

export interface JobListInput {
  readonly kind?: JobKindName;
  readonly profile?: string;
  readonly limit?: number;
}

export interface HostingOperations {
  planPush(
    actor: Actor,
    input: PushPlanInput,
  ): Promise<PlanView<EnvironmentPushPlan>>;
  /** Burns the confirmation (even on failure) and queues the push job. */
  applyPush(
    actor: Actor,
    input: { readonly confirmationId: string },
  ): Promise<JobStartView>;

  planRestore(
    actor: Actor,
    input: RestorePlanInput,
  ): Promise<PlanView<BackupRestorePlan>>;
  /** Burns the confirmation (even on failure) and queues the restore job. */
  applyRestore(
    actor: Actor,
    input: { readonly confirmationId: string },
  ): Promise<JobStartView>;

  /**
   * Queue a Novamira setup. Idempotent per target: a second call while one is
   * active returns the same job (`created: false`) instead of a second run.
   */
  startSetup(actor: Actor, input: SetupInput): Promise<JobStartView>;

  getJob(
    actor: Actor,
    jobId: string,
    options?: {
      readonly includeEvents?: boolean;
      readonly afterEventId?: number;
    },
  ): Promise<JobView | undefined>;
  /** Newest first. Jobs are shared team state: every authenticated actor sees all. */
  listJobs(actor: Actor, input?: JobListInput): Promise<readonly JobView[]>;
  /**
   * Dashboard only (there is no MCP tool for it). An operator who has checked the
   * provider's own dashboard settles a job stuck in `needs_verification` (for
   * example a push whose dispatch outcome is unknown and has no operation id to
   * poll), which releases the target it holds. Never re-sends anything. Audit
   * logged with the actor. `not_found` for any job that is not currently
   * `needs_verification`.
   */
  resolveNeedsVerification(
    actor: Actor,
    jobId: string,
    input: {
      readonly outcome: "succeeded" | "failed";
      /** Short, free text, redacted before storage. */
      readonly note?: string;
    },
  ): Promise<JobView>;
  /** The most recent job for a target, whatever its status. */
  latestJobForTarget(
    actor: Actor,
    kind: JobKindName,
    profile: string,
    targetEnvId: string,
  ): Promise<JobView | undefined>;
}
