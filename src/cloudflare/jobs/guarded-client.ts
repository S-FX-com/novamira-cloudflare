// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The at-most-once interposition (DESIGN section 6).
 *
 * A job runs inside a Durable Object that can be evicted, redeployed or killed
 * at any `await`. The one rule that makes that safe is: **a mutating provider
 * request is never sent twice.** So before every mutating subrequest the job
 * writes an *intent* row (step id plus a digest of the request) and right after
 * the provider answers it writes the *operation id*. A job found later with an
 * intent and no operation id cannot know whether the provider applied the
 * request, so it becomes `needs_verification` and is only ever resolved by a
 * read (an operation-status poll) or by an operator.
 *
 * This module enforces that rule at the single place every mutation passes
 * through: `ProviderClient.action`. Provisioning, the push runner and the
 * restore runner never call the job store themselves; they are handed a client
 * whose `action` already does. That covers `plugin.ts`, `existing.ts`,
 * `wp-cli.ts` and the provider-API setups without threading a hook through each
 * call site, and a request kind added later is guarded by default.
 *
 * **Fail closed.** Everything is a mutation except an exact allow-list of
 * read-only WP-CLI lines (`wp cli info`, `wp plugin list`, `wp option get`, ...).
 * An unknown command, or one carrying any shell metacharacter, is treated as a
 * write. A mis-classified read only costs an intent row; a mis-classified write
 * would cost the guarantee.
 */

import { createHash } from "node:crypto";

import { CliError, type ErrorCode } from "../../errors.js";
import type {
  ActionRequest,
  ProviderClient,
  SetupCleanupInput,
} from "../../hosting/client.js";
import {
  isRunId,
  isTemporaryKind,
  placementOf,
} from "../../hosting/setup-run.js";
import type { ActionResult, OperationStatus } from "../../hosting/types.js";
import { asRecord } from "../../json.js";
import type { IntentResult, JobStore } from "../do/stores/jobs.js";
import { canonicalJson } from "../do/stores/runtime-util.js";

/* -------------------------------------------------------------------------- */
/* Classification                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The WP-CLI commands HQ issues that only read. Anchored, case-sensitive, and
 * restricted to the characters `shellQuote` can ever produce, so a command that
 * smuggles a second statement can never match.
 */
const READ_ONLY_WP_CLI =
  /^wp (?:cli info|plugin (?:list|is-installed|is-active|status|get)|option (?:get|list)|config get|core version)(?: [A-Za-z0-9_./:='@ -]*)?$/u;

/** Only the characters a quoted WP-CLI line can contain. */
const PLAIN_COMMAND = /^[A-Za-z0-9 _./:='@-]+$/u;

export interface ActionClass {
  /** `false` only for an allow-listed read. */
  readonly mutating: boolean;
  /** A stable step id: `install`, `activate`, `ai_enabled`, `push-environment`, ... */
  readonly step: string;
}

function wpCommand(request: ActionRequest): string | undefined {
  if (request.kind !== "run-wp-cli") return undefined;
  const body = asRecord(request.body);
  const command = body?.wp_command;
  return typeof command === "string" ? command.trim() : undefined;
}

/**
 * Decide whether a provider action may change anything, and name its step.
 * Exported for tests and for the setup runner's progress labels.
 */
export function classifyAction(request: ActionRequest): ActionClass {
  if (request.kind === "run-wp-cli") {
    const command = wpCommand(request);
    if (
      command !== undefined &&
      PLAIN_COMMAND.test(command) &&
      READ_ONLY_WP_CLI.test(command)
    )
      return { mutating: false, step: "wp-cli-read" };
    if (command !== undefined) {
      if (/^wp plugin install(?: |$)/u.test(command))
        return { mutating: true, step: "install" };
      if (/^wp plugin activate(?: |$)/u.test(command))
        return { mutating: true, step: "activate" };
      if (
        /^wp option update novamira_ai_abilities_enabled(?: |$)/u.test(command)
      )
        return { mutating: true, step: "ai_enabled" };
      if (
        /^wp option update novamira_ai_abilities_domain(?: |$)/u.test(command)
      )
        return { mutating: true, step: "ai_domain" };
    }
    return { mutating: true, step: "wp-cli" };
  }
  return { mutating: true, step: request.kind };
}

/* -------------------------------------------------------------------------- */
/* Cleanup of a run's own temporary artefacts                                  */
/* -------------------------------------------------------------------------- */

/**
 * What a cleanup call is. It removes something, so it is a mutation and gets
 * the same treatment (an intent before it is sent, no blind repeat); but it is
 * the ONE kind of removal HQ allows, so it is classified separately:
 * `allowed: "temporary-artefact"` means the thing removed is HQ's own generated
 * setup artefact (the Hostinger helper, the cPanel installer, a WHM session)
 * named by a run id. A site, environment, backup, domain, DNS record or any
 * customer data is not a cleanup kind and is refused here.
 */
export interface CleanupClass {
  readonly mutating: true;
  /** `cleanup:<kind>`. */
  readonly step: string;
  readonly allowed: "temporary-artefact";
}

/** `undefined` for anything that is not one of HQ's temporary setup artefacts. */
export function classifyCleanup(kind: string): CleanupClass | undefined {
  return isTemporaryKind(kind)
    ? { mutating: true, step: `cleanup:${kind}`, allowed: "temporary-artefact" }
    : undefined;
}

const NOT_CLEANABLE =
  "Only the temporary files of this setup run can be removed this way.";

function checkCleanup(
  input: SetupCleanupInput,
  runId: string | undefined,
): CleanupClass {
  const kind = classifyCleanup(input.kind);
  if (
    kind === undefined ||
    !isRunId(input.runId) ||
    (runId !== undefined && input.runId !== runId)
  )
    throw new CliError("provider_unsupported", NOT_CLEANABLE);
  return kind;
}

/**
 * The client the cleanup runner uses for ONE obligation. Every call of
 * `cleanupSetupLeftovers` is classified (allowed kinds only, the run id of the
 * obligation only), announces itself through `onAttempt` BEFORE the provider is
 * asked (the audit trail), and is single-shot: a second call on the same
 * wrapper is refused, so one attempt never repeats a removal. A rejection is
 * rethrown unchanged; the obligation stays, and the next attempt starts with a
 * read (the adapter's rule), never with a blind repeat.
 */
export function guardCleanupClient(
  client: ProviderClient,
  scope: { readonly runId: string; readonly kind: string },
  onAttempt: (kind: CleanupClass) => void,
): ProviderClient {
  const cleanup = client.cleanupSetupLeftovers?.bind(client);
  const inspect = client.inspectNovamira?.bind(client);
  let used = false;
  return {
    provider: client.provider,
    validate: () => client.validate(),
    listSites: (options) => client.listSites(options),
    getSite: (id) => client.getSite(id),
    listEnvironments: (id) => client.listEnvironments(id),
    read: (request) => client.read(request),
    // A cleanup removes this run's own temporary artefact through
    // `cleanupSetupLeftovers` and nothing else: it can read, but it has no way
    // to send any other provider action.
    action: () =>
      Promise.reject(new CliError("provider_unsupported", NOT_CLEANABLE)),
    operationStatus: (id) => client.operationStatus(id),
    ...(inspect === undefined ? {} : { inspectNovamira: inspect }),
    ...(cleanup === undefined
      ? {}
      : {
          async cleanupSetupLeftovers(input: SetupCleanupInput) {
            const kind = checkCleanup(input, scope.runId);
            if (input.kind !== scope.kind)
              throw new CliError("provider_unsupported", NOT_CLEANABLE);
            if (used)
              throw new CliError(
                "conflict",
                "This cleanup was already sent once; it is verified by a read next time, never sent twice.",
              );
            used = true;
            onAttempt(kind);
            await cleanup(input);
          },
        }),
  };
}

/** A digest of what is about to be sent (never the abort signal). */
export function requestDigest(request: ActionRequest): string {
  const { kind } = request;
  const view: Record<string, unknown> = { kind };
  for (const key of [
    "envId",
    "siteId",
    "targetEnvId",
    "cache",
    "mode",
    "enableAiAbilities",
    "allowTemporaryInstaller",
    "wait",
    "body",
  ] as const) {
    if (key in request)
      view[key] = (request as unknown as Record<string, unknown>)[key];
  }
  return createHash("sha256").update(canonicalJson(view)).digest("hex");
}

/* -------------------------------------------------------------------------- */
/* The guard                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Thrown when the job store refuses a dispatch (the job is no longer ours, or a
 * step was re-entered). The store has already settled the job; nothing was sent.
 */
export class DispatchRefusedError extends CliError {
  readonly intent: Exclude<IntentResult, { readonly state: "proceed" }>;

  constructor(intent: Exclude<IntentResult, { readonly state: "proceed" }>) {
    super(
      "conflict",
      intent.state === "refused"
        ? "This job is no longer running, so nothing was sent."
        : intent.state === "already_dispatched"
          ? "This step was already sent. Its result must be read from the provider, not sent again."
          : "This step may already have been sent. Its outcome must be verified at the provider; nothing was sent again.",
      { retryable: false, details: { intent: intent.state } },
    );
    this.name = "DispatchRefusedError";
    this.intent = intent;
  }
}

/**
 * Error codes a provider adapter throws only BEFORE it has sent anything that
 * could change the site (each was checked against the adapters' preflights:
 * the temporary-installer approval, a non-root or unsupported installation, a
 * missing credential, an unsupported WordPress). A step that ends with one of
 * these is *resolved*: nothing was applied, so the job is plainly `failed`.
 *
 * This list is only the fallback for an adapter that does not say. The three
 * provider-API setups stamp `details.placed` on every error at the exact point
 * it is known (see `hosting/setup-run.ts`), and the flag wins: `placed: false`
 * is a refusal before anything was sent whatever the code (a 401 on the first
 * read is a plain "credential rejected"), and any other value keeps the step
 * unresolved whatever the code.
 *
 * `credential_invalid` is deliberately absent from the fallback. An HTTP 401
 * can arrive on any request of a multi-request setup, including after a helper
 * was placed, so without a flag it stays an unknown outcome. `timeout`,
 * `network_error` and `provider_error` are absent for the same reason.
 */
export const REFUSED_BEFORE_SEND: ReadonlySet<ErrorCode> = new Set([
  "confirmation_required",
  "usage_error",
  "provider_unsupported",
  "credential_missing",
  "server_unsupported",
]);

/**
 * Whether `error` says nothing was sent that could change the site. An
 * adapter's explicit placement flag decides; only an error with no flag falls
 * back to the code list.
 */
export function refusedBeforeSend(error: unknown): error is CliError {
  if (!(error instanceof CliError)) return false;
  const placed = placementOf(error);
  return placed === undefined
    ? REFUSED_BEFORE_SEND.has(error.code)
    : placed === false;
}

export interface DispatchedStep {
  readonly step: string;
  readonly operationId: string | null;
}

export interface GuardedClient extends ProviderClient {
  /** Mutating steps whose outcome is not yet known (sent, but not observed to finish). */
  unresolvedSteps(): readonly string[];
  /** Every mutating step this client sent, in order. */
  dispatchedSteps(): readonly DispatchedStep[];
}

export interface GuardHooks {
  /**
   * Runs after the caller's history intent and before the job intent, for every
   * mutating step. The setup runner records its cleanup obligation here, so
   * the ledger row exists before anything is placed on the site.
   */
  readonly beforeMutation?: (
    step: string,
    request: ActionRequest,
  ) => Promise<void> | void;
  /**
   * After the provider answered and the operation id (if any) was recorded.
   * Runs only when the call returned; a rejected call skips it, because then the
   * outcome is unknown and nothing may be treated as cleaned up.
   */
  readonly afterMutation?: (
    step: string,
    request: ActionRequest,
    result: ActionResult,
  ) => Promise<void> | void;
  /**
   * The provider refused the request before sending anything (see
   * {@link REFUSED_BEFORE_SEND}); nothing was placed. Runs before the error
   * propagates.
   */
  readonly onRefused?: (
    step: string,
    request: ActionRequest,
    error: CliError,
  ) => Promise<void> | void;
  /**
   * The provider's request ended in an error that is NOT a refusal before
   * sending: something may have been placed. The step stays unresolved. Runs
   * before the error propagates; the setup runner reads the adapter's
   * per-artefact evidence off the error here.
   */
  readonly onError?: (
    step: string,
    request: ActionRequest,
    error: unknown,
  ) => Promise<void> | void;
}

export type IntentStore = Pick<JobStore, "recordIntent" | "recordOperation">;

export function guardProviderClient(
  client: ProviderClient,
  jobs: IntentStore,
  jobId: string,
  hooks: GuardHooks = {},
): GuardedClient {
  const used = new Map<string, number>();
  const unresolved = new Set<string>();
  const stepOfOperation = new Map<string, string>();
  const dispatched: DispatchedStep[] = [];
  const listPushTargets = client.listPushTargets?.bind(client);
  const cleanup = client.cleanupSetupLeftovers?.bind(client);
  const inspect = client.inspectNovamira?.bind(client);

  return {
    provider: client.provider,
    validate: () => client.validate(),
    listSites: (options) => client.listSites(options),
    getSite: (id) => client.getSite(id),
    listEnvironments: (id) => client.listEnvironments(id),
    ...(listPushTargets === undefined ? {} : { listPushTargets }),
    read: (request) => client.read(request),
    ...(client.wpCliResultsObservable === undefined
      ? {}
      : {
          wpCliResultsObservable: () =>
            client.wpCliResultsObservable?.() ?? true,
        }),
    ...(client.wpCliOutputObservable === undefined
      ? {}
      : {
          wpCliOutputObservable: () => client.wpCliOutputObservable?.() ?? true,
        }),
    // A read-only look at Novamira: not a mutation, no intent.
    ...(inspect === undefined ? {} : { inspectNovamira: inspect }),
    // Removing this run's own temporary artefact: a mutation of the allowed
    // kind. It needs a job intent first, is refused for any other run id, and
    // a removal that ends in an error stays unresolved (the job cannot be
    // called settled while an artefact may remain).
    ...(cleanup === undefined
      ? {}
      : {
          async cleanupSetupLeftovers(input: SetupCleanupInput) {
            const kind = checkCleanup(input, jobId);
            const count = (used.get(kind.step) ?? 0) + 1;
            used.set(kind.step, count);
            const step =
              count === 1 ? kind.step : `${kind.step}#${String(count)}`;
            const intent = jobs.recordIntent(
              jobId,
              step,
              createHash("sha256")
                .update(
                  canonicalJson({
                    cleanup: input.kind,
                    runId: input.runId,
                    envId: input.envId,
                  }),
                )
                .digest("hex"),
            );
            if (intent.state !== "proceed")
              throw new DispatchRefusedError(intent);
            unresolved.add(step);
            dispatched.push({ step, operationId: null });
            await cleanup(input);
            // Resolved: the adapter read the artefact absent.
            unresolved.delete(step);
          },
        }),
    unresolvedSteps: () => [...unresolved],
    dispatchedSteps: () => dispatched.map((entry) => ({ ...entry })),

    async action(request: ActionRequest): Promise<ActionResult> {
      const kind = classifyAction(request);
      if (!kind.mutating) return client.action(request);

      const count = (used.get(kind.step) ?? 0) + 1;
      used.set(kind.step, count);
      const step = count === 1 ? kind.step : `${kind.step}#${String(count)}`;

      await hooks.beforeMutation?.(step, request);
      // Synchronous from here to the provider call: nothing can interleave
      // between the intent and the dispatch.
      const intent = jobs.recordIntent(jobId, step, requestDigest(request));
      if (intent.state !== "proceed") throw new DispatchRefusedError(intent);
      unresolved.add(step);
      const record: { step: string; operationId: string | null } = {
        step,
        operationId: null,
      };
      dispatched.push(record);

      // A rejection leaves the step unresolved (the provider may have applied
      // it), except a refusal known to precede anything being sent.
      let result: ActionResult;
      try {
        result = await client.action(request);
      } catch (error) {
        if (refusedBeforeSend(error)) {
          unresolved.delete(step);
          await hooks.onRefused?.(step, request, error);
        } else await hooks.onError?.(step, request, error);
        throw error;
      }

      const operationId = result.operationId;
      if (operationId !== undefined && operationId !== "") {
        try {
          jobs.recordOperation(jobId, step, operationId);
        } catch {
          // An id the store refuses (too long) leaves "intent without
          // operation": the job ends `needs_verification`, never replayed.
        }
        record.operationId = operationId;
        stepOfOperation.set(operationId, step);
      } else {
        unresolved.delete(step);
      }
      await hooks.afterMutation?.(step, request, result);
      return result;
    },

    async operationStatus(operationId: string): Promise<OperationStatus> {
      const status = await client.operationStatus(operationId);
      const step = stepOfOperation.get(operationId);
      if (step !== undefined && (status.done || status.failed))
        unresolved.delete(step);
      return status;
    },
  };
}
