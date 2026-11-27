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
 */

import { CliError } from "../../../errors.js";
import type { ProviderClient } from "../../../hosting/client.js";
import { asRecord } from "../../../json.js";
import type { Obligation } from "../../do/stores/ledger.js";
import type {
  CleanupExecutor,
  CleanupExecutors,
  CleanupPayload,
  JobWorld,
} from "../world.js";
import { cleanupContext } from "./setup.js";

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

/** How long to leave an obligation alone when nothing can remove it automatically. */
export const MANUAL_CLEANUP_RETRY_MS = 24 * 60 * 60_000;

/**
 * Thrown when a leftover cannot be removed by HQ at all (the provider adapter has
 * no cleanup hook). The obligation is kept, the operator is told once, and the
 * scheduler looks again only after {@link MANUAL_CLEANUP_RETRY_MS} rather than
 * waking the alarm every few minutes for something no retry can fix.
 */
export class ManualCleanupError extends CliError {
  readonly retryAfterMs = MANUAL_CLEANUP_RETRY_MS;

  constructor(message: string) {
    super("provider_unsupported", message);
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
    const executor = world.executors[obligation.kind];
    if (executor === undefined)
      throw new CliError(
        "provider_unsupported",
        `There is no cleanup for "${obligation.kind}".`,
      );
    const client = await world.hosting.clientFromProfile(obligation.profile);
    signal.throwIfAborted();
    await executor({ obligation, payload, client, signal });
  } catch (error) {
    if (obligation.attempts === 0 && obligation.jobId !== null) {
      world.jobs.appendEvent(
        obligation.jobId,
        "warn",
        error instanceof ManualCleanupError
          ? "Temporary setup files may still be on the site, and Novamira HQ cannot remove them for this provider. Remove them by hand (see the technical details)."
          : "Temporary setup files may still be on the site. Novamira HQ will keep retrying their removal and shows any failure here.",
      );
      if (error instanceof ManualCleanupError)
        try {
          world.audit.append({
            actor: "system",
            kind: "cleanup.manual_required",
            subject: obligation.profile,
            detail: { kind: obligation.kind, provider: obligation.provider },
          });
        } catch {
          // Diagnostics only.
        }
    }
    throw error;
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
}
