// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one runner behind push, restore and backup creation (DESIGN section 6).
 *
 * All three are the same shape: ONE mutating provider request that the provider
 * accepts with an operation id, then a long read-only wait. The protocol is:
 *
 * ```text
 *  queued --claim--> running
 *      verify the plan still matches the live configuration     (reads)
 *      history.begin (awaited)                                    (journal)
 *      jobs.recordIntent        <- crash here: needs_verification
 *      provider request         <- crash here: needs_verification
 *      jobs.recordOperation     <- crash before: needs_verification
 *      one immediate status read with the SAME client             (reads)
 *  --> succeeded | failed | observing
 *  observing --alarm polls (read-only, backoff 5 s .. 60 s)--> succeeded | failed
 *            --window ends-----------------------------------> needs_verification
 * ```
 *
 * The mutating request is sent at most once, ever: no code path in this file
 * can reach `client.action` a second time for a job, and the guard in front of
 * `client.action` refuses to proceed unless the job store grants the intent.
 *
 * The immediate status read uses the client that dispatched. Plesk, cPanel and
 * WHM complete synchronously and mint a synthetic operation id that only the
 * dispatching client instance (or the durable receipts store) can answer.
 */

import type { ErrorCode } from "../../../errors.js";
import type { ProviderClient } from "../../../hosting/client.js";
import type { OperationObservation } from "../../../hosting/operations.js";
import type { ActionResult } from "../../../hosting/types.js";
import {
  observeDelayMs,
  type Job,
  type JobKind,
} from "../../do/stores/jobs.js";
import { withJobActor } from "../actor-context.js";
import {
  abortError,
  buildJobClients,
  failureOf,
  refusedBySettledStore,
} from "./common.js";
import type { JobClients } from "./common.js";
import type { GuardedClient } from "../guarded-client.js";
import { actorOfJob, type JobWorld } from "../world.js";

export interface OperationMessages {
  readonly starting: string;
  readonly accepted: string;
  readonly completed: string;
  readonly failed: string;
  readonly pending: string;
  readonly couldNotCheck: string;
  readonly noOperation: string;
}

export interface OperationSpec<Input> {
  readonly kind: Extract<JobKind, "push" | "restore" | "backup-create">;
  readonly messages: OperationMessages;
  /** Whether the journal row stays `running` through the observe phase. */
  readonly workflow: boolean;
  readonly parse: (value: unknown) => Input | undefined;
  readonly profileOf: (input: Input) => string;
  readonly windowMs: (world: JobWorld) => number;
  /**
   * A refusal sentence when what was planned no longer matches the live
   * configuration (the saved route or the hosting profile changed). Reads only.
   */
  readonly verifyUnchanged: (
    world: JobWorld,
    input: Input,
  ) => Promise<string | undefined>;
  /** The single mutating request, run inside the history -> guard stack. */
  readonly dispatch: (context: {
    readonly world: JobWorld;
    readonly clients: JobClients;
    readonly input: Input;
    readonly job: Job;
    readonly signal: AbortSignal;
  }) => Promise<ActionResult>;
  readonly poll: (
    client: ProviderClient,
    input: Input,
    operationId: string,
  ) => Promise<OperationObservation>;
}

const UNREADABLE =
  "This job's stored plan could not be read. Nothing was sent. Start it again from a new plan.";

type FinalStatus = "succeeded" | "failed";

/** Best effort: the journal's workflow row is closed when the job concludes. */
async function closeWorkflow(
  world: JobWorld,
  jobId: string,
  status: FinalStatus,
  code?: ErrorCode,
): Promise<void> {
  const workflowId = world.jobs.get(jobId)?.workflowId;
  if (workflowId === null || workflowId === undefined) return;
  try {
    await world.history.finishWorkflow(workflowId, status, code);
  } catch {
    // The job row is the record of truth; a journal hiccup must not unsettle it.
  }
}

/**
 * Settle a job after an error: `needs_verification` when a request was sent and
 * its outcome is not known, `failed` otherwise (nothing was sent, or the one
 * request that was attempted was refused before anything was applied).
 */
async function settleError(
  world: JobWorld,
  spec: OperationSpec<unknown>,
  job: Job,
  error: unknown,
  guarded: GuardedClient | null,
): Promise<void> {
  if (refusedBySettledStore(error)) {
    // `recordIntent` already moved the job to needs_verification (or the job is
    // no longer ours). Nothing was sent; say so.
    world.jobs.appendEvent(job.id, "warn", failureOf(error).message);
    await closeWorkflow(world, job.id, "failed", failureOf(error).code);
    return;
  }
  const failure = failureOf(error);
  const transition =
    guarded !== null && guarded.unresolvedSteps().length === 0
      ? world.jobs.finish(job.id, {
          status: "failed",
          message: failure.message,
          result: failure,
        })
      : world.jobs.settleFailure(job.id, {
          message: failure.message,
          result: failure,
        });
  const unverified = transition.applied
    ? transition.job.status === "needs_verification"
    : false;
  world.jobs.appendEvent(
    job.id,
    unverified ? "warn" : "error",
    unverified
      ? `${failure.message} The outcome is not confirmed; check your hosting account before starting another ${spec.kind === "backup-create" ? "backup" : spec.kind}.`
      : failure.message,
  );
  await closeWorkflow(world, job.id, "failed", failure.code);
}

async function observeSafely<Input>(
  spec: OperationSpec<Input>,
  client: ProviderClient,
  input: Input,
  operationId: string,
): Promise<OperationObservation | undefined> {
  try {
    return await spec.poll(client, input, operationId);
  } catch {
    // Could not check. Never "failed": the write may well have happened.
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Start phase                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Run the start phase of a claimed job. Never throws: every path ends in a
 * store transition (or leaves the job for the sweeper if the row is no longer
 * ours).
 */
export async function runOperationJob<Input>(
  world: JobWorld,
  spec: OperationSpec<Input>,
  job: Job,
  signal: AbortSignal,
): Promise<void> {
  const { jobs } = world;
  await withJobActor(actorOfJob(job), async () => {
    const input = spec.parse(job.input);
    if (input === undefined) {
      jobs.finish(job.id, {
        status: "failed",
        message: UNREADABLE,
        result: { code: "internal_error", message: UNREADABLE },
      });
      return;
    }
    jobs.setMessage(job.id, spec.messages.starting);
    jobs.appendEvent(job.id, "info", spec.messages.starting);
    let guarded: GuardedClient | null = null;
    try {
      const stale = await spec.verifyUnchanged(world, input);
      if (stale !== undefined) {
        // Nothing was sent: the plan is simply no longer valid.
        jobs.finish(job.id, {
          status: "failed",
          message: stale,
          result: { code: "conflict", message: stale },
        });
        jobs.appendEvent(job.id, "error", stale);
        return;
      }
      signal.throwIfAborted();
      const clients = await buildJobClients(world, job, spec.profileOf(input));
      guarded = clients.guarded;
      signal.throwIfAborted();
      const action = await spec.dispatch({
        world,
        clients,
        input,
        job,
        signal,
      });

      const operationId = action.operationId;
      if (
        operationId === undefined ||
        operationId === "" ||
        action.status >= 400
      ) {
        // Sent, but the provider gave nothing to verify it by: unconfirmed.
        const message = spec.messages.noOperation;
        jobs.settleFailure(job.id, {
          message,
          result: { code: "provider_error", message },
        });
        jobs.appendEvent(job.id, "warn", message);
        await closeWorkflow(world, job.id, "failed", "provider_error");
        return;
      }

      jobs.setMessage(job.id, spec.messages.accepted);
      jobs.appendEvent(job.id, "info", spec.messages.accepted);
      const first = await observeSafely(
        spec,
        clients.client,
        input,
        operationId,
      );
      await conclude(world, spec, job, first, "running");
    } catch (error) {
      await settleError(
        world,
        spec as OperationSpec<unknown>,
        job,
        abortError(signal, error),
        guarded,
      );
    }
  });
}

/** Apply one observation to a job that is `running`, `observing` or `needs_verification`. */
async function conclude<Input>(
  world: JobWorld,
  spec: OperationSpec<Input>,
  job: Job,
  observation: OperationObservation | undefined,
  from: "running" | "observing" | "needs_verification",
): Promise<void> {
  const { jobs } = world;
  const finish = async (
    status: FinalStatus,
    message: string,
    level: "ok" | "error",
  ): Promise<void> => {
    const result =
      status === "succeeded"
        ? { operationId: job.operationId ?? null }
        : { code: "provider_error", message };
    const transition =
      from === "needs_verification"
        ? jobs.resolveVerification(job.id, {
            outcome: status,
            message,
            resolvedBy: "provider",
            result,
          })
        : jobs.finish(job.id, { status, message, result });
    if (!transition.applied) return;
    jobs.appendEvent(job.id, level, message);
    await closeWorkflow(
      world,
      job.id,
      status,
      status === "failed" ? "provider_error" : undefined,
    );
  };

  if (observation?.state === "completed")
    return finish("succeeded", spec.messages.completed, "ok");
  if (observation?.state === "failed")
    return finish("failed", spec.messages.failed, "error");

  const message =
    observation?.state === "pending"
      ? spec.messages.pending
      : spec.messages.couldNotCheck;
  if (from === "running") {
    jobs.beginObserving(job.id, {
      deadlineAt: world.now() + spec.windowMs(world),
      firstPollAt: world.now() + observeDelayMs(0),
      message,
    });
    return;
  }
  jobs.recordPoll(job.id, { message });
}

/* -------------------------------------------------------------------------- */
/* Observe phase                                                               */
/* -------------------------------------------------------------------------- */

/**
 * One alarm-driven poll of an `observing` job, or of a `needs_verification` job
 * that has an operation id. Read-only: it can only move the job forward to a
 * verified outcome or leave it where it is with a later poll scheduled.
 */
export async function pollOperationJob<Input>(
  world: JobWorld,
  spec: OperationSpec<Input>,
  job: Job,
): Promise<void> {
  const from = job.status === "observing" ? "observing" : "needs_verification";
  await withJobActor(actorOfJob(job), async () => {
    const input = spec.parse(job.input);
    const operationId = job.operationId;
    if (input === undefined || operationId === null) {
      world.jobs.recordPoll(job.id, { message: spec.messages.couldNotCheck });
      return;
    }
    let observation: OperationObservation | undefined;
    try {
      const clients = await buildJobClients(world, job, spec.profileOf(input), {
        guard: false,
      });
      observation = await observeSafely(
        spec,
        clients.client,
        input,
        operationId,
      );
    } catch {
      // An unreadable profile or credential: keep the job as it is.
      observation = undefined;
    }
    await conclude(world, spec, job, observation, from);
  });
}
