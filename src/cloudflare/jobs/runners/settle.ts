// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Settling a setup job that ended `needs_verification`, by READ.
 *
 * A provider-API setup can end in an outcome nobody saw (a timeout, a lost
 * answer, an interrupted run). Once every temporary artefact it may have placed
 * is verified gone (no cleanup obligation is left for the job), the alarm tries
 * to prove the outcome without sending anything: the provider's read-only look
 * at Novamira and the site's public readiness document (see
 * `provisioning/verify.ts`).
 *
 * - **succeeded** only when Novamira is proven active (positive evidence).
 * - **failed** only when the provider shows no Novamira plugin AND the site
 *   serves no readiness document AND the artefacts are cleared.
 * - anything else stays `needs_verification` with a precise note on the job,
 *   for an operator.
 *
 * It never runs a mutating step "to check" and never re-sends anything. It
 * never throws: a failed read is "could not check" and leaves the job as it is.
 */

import { asCliError } from "../../../errors.js";
import { verifyNovamiraByRead } from "../../../provisioning/verify.js";
import { parseSetupJobInput } from "../payloads.js";
import type { JobWorld } from "../world.js";

/**
 * How long after an unconfirmed setup ended HQ waits before it believes a
 * provider that shows nothing: the provider-side helper may still be finishing
 * a queued activation. Applied by the cleanup runner (an obligation of a job
 * that just ended is deferred), so by the time the last one clears it has passed.
 */
export const SETTLE_QUIET_MS = 2 * 60_000;

export type SettleOutcome =
  | { readonly outcome: "succeeded" | "failed" }
  | { readonly outcome: "unproven"; readonly message: string }
  | { readonly outcome: "not_waiting" };

export async function settleSetupByRead(
  world: JobWorld,
  jobId: string,
  signal: AbortSignal,
): Promise<SettleOutcome> {
  try {
    const job = world.jobs.get(jobId);
    if (job?.kind !== "setup" || job.status !== "needs_verification")
      return { outcome: "not_waiting" };
    const pending = world.ledger.listForJob(jobId);
    if (pending.length > 0)
      return {
        outcome: "unproven",
        message:
          "Temporary setup files are not yet confirmed removed; the outcome is checked once they are.",
      };
    const input = parseSetupJobInput(job.input);
    if (input === undefined)
      return {
        outcome: "unproven",
        message: "This job's stored request could not be read.",
      };

    const client = await world.hosting.clientFromProfile(input.profile);
    signal.throwIfAborted();
    const verdict = await verifyNovamiraByRead({
      client,
      hostingProfile: input.profile,
      envId: input.envId,
      aiAbilities: input.aiAbilities,
      fetch: world.fetch,
      signal,
    });
    signal.throwIfAborted();

    if (verdict.state === "unproven") {
      world.jobs.appendEvent(jobId, "warn", verdict.message);
      return { outcome: "unproven", message: verdict.message };
    }
    const succeeded = verdict.state === "active";
    const message = succeeded
      ? "Confirmed by a read after the run: Novamira is active on the site."
      : verdict.message;
    const transition = world.jobs.resolveVerification(jobId, {
      outcome: succeeded ? "succeeded" : "failed",
      message,
      resolvedBy: "provider",
      result: succeeded
        ? verdict.result
        : { code: "provider_error", message: verdict.message },
    });
    if (!transition.applied) return { outcome: "not_waiting" };
    world.jobs.appendEvent(jobId, succeeded ? "ok" : "error", message);
    try {
      world.audit.append({
        actor: "system",
        kind: "job.settled",
        subject: jobId,
        detail: {
          kind: "setup",
          outcome: succeeded ? "succeeded" : "failed",
          via: "read",
          profile: input.profile,
          target: input.envId,
        },
      });
    } catch {
      // The job row is the record of truth.
    }
    return { outcome: succeeded ? "succeeded" : "failed" };
  } catch (error) {
    // Could not check (a provider or network failure, or the alarm's deadline):
    // the job stays exactly as it was.
    return {
      outcome: "unproven",
      message: `The outcome could not be checked now (${asCliError(error).message}).`,
    };
  }
}
