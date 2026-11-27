// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Working one cleanup obligation (DESIGN section 6).
 *
 * The ledger row was written before the temporary installer, helper or session
 * was placed, with an encrypted payload. This runs when the scheduler leases the
 * row (it is only due once its job is no longer `running`): decrypt, ask the
 * provider adapter to remove everything that run left, and clear the row ONLY
 * when the adapter resolves. Any rejection leaves the row for the next attempt
 * (30 s doubling to 15 min, forever): an uncleared obligation is never swept.
 *
 * The removal itself is provider code. A provider adapter that can do it
 * implements {@link SetupCleanupClient}; the engine's executors call it. A
 * client without it makes the attempt fail loudly (and visibly, on the job)
 * rather than pretend the site is clean.
 *
 * The client handed to the executor is wrapped by `guardCleanupClient`: the
 * call is classified (only HQ's own temporary artefact kinds, only this
 * obligation's run id), announced in the audit trail BEFORE it is sent, and
 * single-shot. An attempt that ends ambiguously leaves the obligation; the next
 * attempt starts with a read, never with a blind repeat.
 *
 * When the last obligation of a setup job is cleared and the job still waits
 * for verification, the job is settled by a READ (`settle.ts`).
 */

import { CliError } from "../../../errors.js";
import type { ProviderClient } from "../../../hosting/client.js";
import {
  CleanupNotAutomaticError,
  MANUAL_CLEANUP_RETRY_MS,
} from "../../../hosting/setup-run.js";
import { asRecord } from "../../../json.js";
import type { Obligation } from "../../do/stores/ledger.js";
import { guardCleanupClient } from "../guarded-client.js";
import type {
  CleanupExecutor,
  CleanupExecutors,
  CleanupPayload,
  JobWorld,
} from "../world.js";
import { cleanupContext } from "./setup.js";
import { SETTLE_QUIET_MS, settleSetupByRead } from "./settle.js";

/**
 * The optional capability a provider client offers so an abandoned setup can be
 * cleaned up. Idempotent. Resolve only once the artefacts of `runId` are
 * verified absent (a missing file counts as removed); reject otherwise.
 */
export interface SetupCleanupClient {
  cleanupSetupLeftovers(input: {
    readonly envId: string;
    readonly runId: string;
    readonly kind: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
}

export { MANUAL_CLEANUP_RETRY_MS };

/**
 * Thrown when a leftover cannot be removed by HQ at all (the provider adapter has
 * no cleanup hook, or nothing HQ may call finds the artefact). The obligation is
 * kept, the operator is told once, and the scheduler looks again only after
 * {@link MANUAL_CLEANUP_RETRY_MS} rather than waking the alarm every few minutes
 * for something no retry can fix. The operator ends it with the audited
 * `resolveCleanupObligation` action.
 */
export class ManualCleanupError extends CleanupNotAutomaticError {
  constructor(message: string) {
    super(message);
    this.name = "ManualCleanupError";
  }
}

export function isSetupCleanupClient(
  client: ProviderClient,
): client is ProviderClient & SetupCleanupClient {
  return (
    typeof (client as Partial<SetupCleanupClient>).cleanupSetupLeftovers ===
    "function"
  );
}

const viaProviderClient: CleanupExecutor = async ({
  client,
  payload,
  signal,
}) => {
  if (!isSetupCleanupClient(client))
    throw new ManualCleanupError(
      `Novamira HQ cannot remove the temporary setup files from ${client.provider} automatically. Check the site's wp-content (mu-plugins and plugins) for files named novamira-hq-setup-* and remove them.`,
    );
  await client.cleanupSetupLeftovers({
    envId: payload.envId,
    runId: payload.runId,
    kind: payload.kind,
    signal,
  });
};

/** One executor per kind of temporary artefact a setup can place. */
export const defaultCleanupExecutors: CleanupExecutors = {
  "hostinger-helper": viaProviderClient,
  "cpanel-installer": viaProviderClient,
  "whm-session": viaProviderClient,
};

function readPayload(value: unknown): CleanupPayload | undefined {
  const record = asRecord(value);
  if (
    typeof record?.runId !== "string" ||
    typeof record.envId !== "string" ||
    typeof record.profile !== "string" ||
    typeof record.kind !== "string"
  )
    return undefined;
  return {
    runId: record.runId,
    envId: record.envId,
    profile: record.profile,
    kind: record.kind,
  };
}

/** Thrown to put an obligation off without counting it as a failed removal. */
class QuietPeriodError extends CliError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super(
      "conflict",
      "The setup ended moments ago; its temporary files are cleaned up once the provider has had time to finish.",
    );
    this.name = "QuietPeriodError";
    this.retryAfterMs = retryAfterMs;
  }
}

export async function runCleanup(
  world: JobWorld,
  obligation: Obligation,
  signal: AbortSignal,
): Promise<void> {
  try {
    if (obligation.payload === null || obligation.jobId === null)
      throw new CliError(
        "internal_error",
        "The cleanup record has no payload to work from.",
      );
    const payload = readPayload(
      await world.sealer.open(
        cleanupContext(obligation.jobId, obligation.kind),
        obligation.payload,
      ),
    );
    if (payload === undefined)
      throw new CliError(
        "internal_error",
        "The cleanup payload could not be read.",
      );
    // The artefacts are named by the job's id; a payload that says otherwise is
    // not this obligation's.
    if (payload.runId !== obligation.jobId || payload.kind !== obligation.kind)
      throw new CliError(
        "internal_error",
        "The cleanup payload does not belong to this obligation.",
      );
    const executor = world.executors[obligation.kind];
    if (executor === undefined)
      throw new CliError(
        "provider_unsupported",
        `There is no cleanup for "${obligation.kind}".`,
      );
    const raw = await world.hosting.clientFromProfile(obligation.profile);
    signal.throwIfAborted();
    const client = guardCleanupClient(
      raw,
      { runId: payload.runId, kind: payload.kind },
      (kind) => {
        // The attempt is on record before the provider is asked.
        try {
          world.audit.append({
            actor: "system",
            kind: "cleanup.attempt",
            subject: obligation.profile,
            detail: {
              kind: obligation.kind,
              provider: obligation.provider,
              class: kind.allowed,
              step: kind.step,
              attempt: obligation.attempts + 1,
            },
          });
        } catch {
          // Diagnostics only: an audit hiccup must not block a removal.
        }
      },
    );
    await executor({ obligation, payload, client, signal });
  } catch (error) {
    if (obligation.attempts === 0 && obligation.jobId !== null) {
      world.jobs.appendEvent(
        obligation.jobId,
        "warn",
        error instanceof CleanupNotAutomaticError
          ? "Temporary setup files may still be on the site, and Novamira HQ cannot remove them by itself. Follow the instructions in the technical details, then mark this cleanup resolved."
          : "Temporary setup files may still be on the site. Novamira HQ will keep retrying their removal and shows any failure here.",
      );
      if (error instanceof CleanupNotAutomaticError)
        try {
          world.audit.append({
            actor: "system",
            kind: "cleanup.manual_required",
            subject: obligation.profile,
            detail: {
              kind: obligation.kind,
              provider: obligation.provider,
              obligation: obligation.id,
            },
          });
        } catch {
          // Diagnostics only.
        }
    }
    throw error;
  }
  // A setup that has just ended without a confirmed outcome may still have a
  // provider-side step finishing (a queued activation, an installer's last
  // request). The files are removed at once, but the removal is only BELIEVED,
  // and the job judged by a read, after a short quiet period: until then the
  // obligation stays and is looked at again (the adapter starts with a read, so
  // the second look costs nothing). This is a deferral, not a failure.
  const owner =
    obligation.jobId === null ? undefined : world.jobs.get(obligation.jobId);
  if (owner?.status === "needs_verification") {
    const wait = owner.updatedAt + SETTLE_QUIET_MS - world.now();
    if (wait > 0) throw new QuietPeriodError(wait);
  }
  // Verified removal: only now does the obligation go away.
  world.ledger.clear(obligation.id);
  try {
    world.audit.append({
      actor: "system",
      kind: "cleanup.cleared",
      subject: obligation.profile,
      detail: { kind: obligation.kind, provider: obligation.provider },
    });
  } catch {
    // A missing audit row never un-clears a verified removal.
  }
  world.jobs.appendEvent(
    obligation.jobId,
    "ok",
    "Temporary setup files were removed from the site.",
  );
  // The last obligation of a job that still waits for verification: prove the
  // outcome by a read. Never throws; never changes the cleared obligation.
  await settleSetupByRead(world, obligation.jobId, signal);
}
