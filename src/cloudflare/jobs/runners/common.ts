// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pieces every runner shares: how a job gets its provider client, and how an
 * error becomes a stored outcome.
 */

import { asCliError, CliError, type ErrorCode } from "../../../errors.js";
import type { ProviderClient } from "../../../hosting/client.js";
import { historyClient } from "../../../history/client.js";
import type { Job, Transition } from "../../do/stores/jobs.js";
import { currentJobChannel } from "../actor-context.js";
import {
  DispatchRefusedError,
  guardProviderClient,
  type GuardedClient,
  type GuardHooks,
} from "../guarded-client.js";
import type { JobWorld } from "../world.js";

/** `historyClient`'s history parameter, whichever nominal type it declares. */
type HistoryParameter = Parameters<typeof historyClient>[2];

export interface JobClients {
  /** The undecorated client: reads that must not be journalled, cleanup. */
  readonly raw: ProviderClient;
  /** raw -> at-most-once guard (null for read-only use). */
  readonly guarded: GuardedClient | null;
  /**
   * What the flow calls. Every `action` goes: history intent (awaited) ->
   * job intent -> provider; every `operationStatus` updates the journal.
   */
  readonly client: ProviderClient;
}

/**
 * Build the client for one job.
 *
 * The order of the decorators is the protocol, so it is fixed here: the history
 * journal wraps the guard, which wraps the raw client. A dispatch therefore
 * runs `history.begin` (awaited), then `jobs.recordIntent`, then the provider.
 * A journal that is full or unreadable refuses before any intent exists, so
 * the job ends `failed` (nothing was sent) rather than holding its target in
 * `needs_verification`.
 */
export async function buildJobClients(
  world: JobWorld,
  job: Job,
  profile: string,
  options: { readonly guard: boolean; readonly hooks?: GuardHooks } = {
    guard: true,
  },
): Promise<JobClients> {
  const raw = await world.hosting.clientFromProfile(profile);
  const guarded = options.guard
    ? guardProviderClient(raw, world.jobs, job.id, options.hooks)
    : null;
  const client = historyClient(
    guarded ?? raw,
    profile,
    world.history as unknown as HistoryParameter,
    currentJobChannel,
  );
  return { raw, guarded, client };
}

/** What a failed job stores and shows: a code and a message, never `details`. */
export function failureOf(error: unknown): {
  readonly code: ErrorCode;
  readonly message: string;
} {
  const cli = asCliError(error);
  return { code: cli.code, message: cli.message };
}

/** The error to report when the alarm's deadline (or a cancellation) fired. */
export function abortError(signal: AbortSignal, fallback: unknown): unknown {
  if (!signal.aborted) return fallback;
  return signal.reason instanceof Error
    ? signal.reason
    : new CliError("timeout", "The job was stopped before it finished.");
}

/**
 * Whether the store already settled the job when it refused a dispatch.
 * `intent_without_operation` and `digest_mismatch` moved it to
 * `needs_verification` inside `recordIntent`; `not_running` means another
 * instance owns the row now.
 */
export function refusedBySettledStore(error: unknown): boolean {
  return error instanceof DispatchRefusedError;
}

export function applied(transition: Transition): boolean {
  return transition.applied;
}
