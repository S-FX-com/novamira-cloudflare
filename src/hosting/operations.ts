// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Polling for long-running provider operations, ported from Go's
 * `waitForOperationStatus` in `internal/cli/wp_install.go`.
 *
 * It is provider machinery — it takes a `ProviderClient` and a budget and
 * returns a provider status — shared by the provisioning service and the
 * dashboard's job runners.
 */

import { CliError } from "../errors.js";
import { redactAssociatedText } from "../output/redact.js";
import type { ProviderClient } from "./client.js";
import { redactOperationText, releaseOperationSecrets } from "./redaction.js";
import type { OperationStatus } from "./types.js";
// An intentional import cycle: `verified-action.ts` needs this module's polling
// and failure mapping, and the one-shot observer below needs its completion
// predicate. Both sides only call each other at run time, never at load time.
import { hasVerifiedCompletion } from "./verified-action.js";

export interface WaitForOperationOptions {
  readonly intervalSeconds: number;
  readonly timeoutSeconds: number;
  /** Injectable for deterministic tests; defaults to a real timer. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
  /** Injectable clock; defaults to `Date.now`. */
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

function realSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error("The operation was cancelled.");
}

async function sleepWithSignal(
  sleep: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) return sleep;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void sleep.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Go's `waitForOperationStatus`. Poll until the provider reports the operation
 * done or failed, or until the budget is spent.
 *
 * Go returned a bare `fmt.Errorf` for both failure modes; HQ separates them:
 * a zero interval is a `usage_error` (the user asked for a busy loop) and an
 * exhausted budget is `timeout`, which the taxonomy already marks retryable.
 * A *failed* operation is not an error here — it is returned, because several
 * callers inspect it before deciding whether to fail.
 */
export async function waitForOperationStatus(
  client: ProviderClient,
  operationId: string,
  options: WaitForOperationOptions,
): Promise<OperationStatus> {
  if (options.intervalSeconds <= 0) {
    throw new CliError(
      "usage_error",
      "--interval-seconds must be greater than zero.",
      { details: { flag: "--interval-seconds" } },
    );
  }
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutSeconds * 1000;
  const timedOut = (): CliError => {
    const safeOperationId = redactOperationText(
      client,
      operationId,
      operationId,
    );
    releaseOperationSecrets(client, operationId);
    return new CliError(
      "timeout",
      `Timed out waiting for operation ${safeOperationId}.`,
      {
        retryable: true,
        details: {
          operationId: safeOperationId,
          timeoutSeconds: options.timeoutSeconds,
        },
      },
    );
  };
  for (;;) {
    options.signal?.throwIfAborted();
    if (now() >= deadline) throw timedOut();
    const status = await client.operationStatus(operationId);
    options.signal?.throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) throw timedOut();
    if (status.done || status.failed) return status;
    const sleepMs = Math.min(options.intervalSeconds * 1000, remaining);
    await (options.sleep === undefined
      ? realSleep(sleepMs, options.signal)
      : sleepWithSignal(sleep(sleepMs), options.signal));
  }
}

/**
 * The error Go raised for an operation the provider reported as failed,
 * mapped onto `provider_error`.
 */
export function operationFailure(status: OperationStatus): CliError {
  const operationId = redactAssociatedText(status.operationId, status);
  return new CliError(
    "provider_error",
    redactAssociatedText(
      `Operation ${status.operationId} failed: ${status.message ?? "provider reported failure"}`,
      status,
    ),
    {
      details: {
        provider: status.provider,
        operationId,
        status: status.status,
      },
    },
  );
}

/**
 * What one read-only look at a provider operation shows. The resumable jobs
 * (DESIGN section 6) poll an accepted push or restore with this instead of
 * holding one process open for up to 24 hours: each call is a single
 * `operationStatus` read, never a re-send.
 *
 * `inconclusive` is deliberately not `failed`. A response about some other
 * operation, a synthetic `done` without evidence, or a state HQ cannot act on
 * says nothing about whether the provider applied the change, and telling an
 * operator it failed invites a second write over one that may have succeeded.
 */
export type OperationObservation =
  | { readonly state: "completed"; readonly status: OperationStatus }
  | { readonly state: "failed"; readonly status: OperationStatus }
  | { readonly state: "pending"; readonly status: OperationStatus }
  | {
      readonly state: "inconclusive";
      readonly reason: "unverified_response" | "unknown_state";
    };

/**
 * Read the provider's status for `operationId` once and classify it with the
 * same positive-evidence rule `waitForVerifiedAction` applies. A transport
 * failure rejects; the caller treats it as "could not check", never as "failed".
 */
export async function observeOperation(
  client: ProviderClient,
  operationId: string,
): Promise<OperationObservation> {
  let status: OperationStatus;
  try {
    status = await client.operationStatus(operationId);
  } catch (error) {
    // A synthetic operation id (Plesk, cPanel, WHM) whose receipt is unknown or
    // expired: nothing proves the action happened, so it is inconclusive, never
    // completed and never failed. Every other failure still rejects.
    if (
      error instanceof CliError &&
      error.code === "provider_unsupported" &&
      error.details?.receipt === "unknown"
    )
      return { state: "inconclusive", reason: "unknown_state" };
    throw error;
  }
  if (
    status.provider !== client.provider ||
    status.operationId !== operationId ||
    status.raw == null
  )
    return { state: "inconclusive", reason: "unverified_response" };
  if (hasVerifiedCompletion(status, client.provider, operationId))
    return { state: "completed", status };
  if (status.failed) return { state: "failed", status };
  // Neither completed nor failed, yet the provider says it is done or answered
  // outside 2xx: the answer does not describe a state we can act on.
  if (status.done || status.status < 200 || status.status >= 300)
    return { state: "inconclusive", reason: "unknown_state" };
  return { state: "pending", status };
}
