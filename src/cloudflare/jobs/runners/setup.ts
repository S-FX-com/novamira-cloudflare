// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Novamira setup as an alarm-run job.
 *
 * `provisionNovamira` is called as-is, with two differences in what it is given:
 *
 * 1. Its provider client is `history -> at-most-once guard -> raw`. Every
 *    mutating request it makes (the plugin install, the activation, both
 *    AI-Abilities option writes, and the provider-API `setup-novamira` action
 *    that uploads a temporary installer or helper) records a job intent first.
 *    Provisioning never sees the job store. See `guarded-client.ts`.
 * 2. **Cleanup obligations are recorded before anything is placed.** Three
 *    providers put temporary executable code or a session on a customer's site
 *    inside that one `setup-novamira` request (the cPanel must-use installer,
 *    the Hostinger helper plugin, a WHM-created cPanel session). Before the
 *    request is sent, an obligation is written to the ledger with an encrypted
 *    payload. It is cleared only when the provider reports the removal
 *    verified (the adapter returns no cleanup warnings); in every other case
 *    (an error, a timeout, an interrupted run) it stays, and the alarm retries
 *    it once the job is no longer running. It is never dropped.
 *
 * Settling a failure is explicit here, not the push rule: `needs_verification`
 * only when a mutating request is still unresolved (it threw, or its operation
 * was never observed to finish); `failed` when every request that was sent is
 * known to have finished and a later step then failed, for example the
 * compatibility check after a completed install.
 */

import type { ActionRequest } from "../../../hosting/client.js";
import type { ProviderKind } from "../../../config/schema.js";
import { provisionNovamira } from "../../../provisioning/setup.js";
import { asRecord } from "../../../json.js";
import type { Job } from "../../do/stores/jobs.js";
import { withJobActor } from "../actor-context.js";
import { DispatchRefusedError, type GuardHooks } from "../guarded-client.js";
import { parseSetupJobInput } from "../payloads.js";
import { actorOfJob, type JobWorld } from "../world.js";
import { abortError, buildJobClients, failureOf } from "./common.js";

const STARTED = "Setup job started.";
const FINISHED = "Setup finished.";
const UNREADABLE =
  "This job's stored request could not be read. Nothing was sent. Start setup again.";
const CLEANUP_PENDING =
  "Some temporary setup files could not be confirmed removed. Novamira HQ keeps the obligation and retries it; nothing is forgotten.";

/** What a provider's `setup-novamira` action places on the site, by cleanup kind. */
export function placementKinds(
  provider: ProviderKind,
  request: Extract<ActionRequest, { kind: "setup-novamira" }>,
): readonly string[] {
  const installer = request.allowTemporaryInstaller === true;
  switch (provider) {
    case "hostinger":
      return ["hostinger-helper"];
    case "cpanel":
      return installer ? ["cpanel-installer"] : [];
    case "whm":
      return installer ? ["whm-session", "cpanel-installer"] : ["whm-session"];
    default:
      return [];
  }
}

/** The AAD context a cleanup payload is sealed under. */
export function cleanupContext(jobId: string, kind: string): string {
  return `job:${jobId}:${kind}`;
}

export async function runSetupJob(
  world: JobWorld,
  job: Job,
  signal: AbortSignal,
): Promise<void> {
  const { jobs, ledger } = world;
  await withJobActor(actorOfJob(job), async () => {
    const input = parseSetupJobInput(job.input);
    if (input === undefined) {
      jobs.finish(job.id, {
        status: "failed",
        message: UNREADABLE,
        result: { code: "internal_error", message: UNREADABLE },
      });
      return;
    }
    jobs.setMessage(job.id, STARTED);
    jobs.appendEvent(job.id, "info", STARTED);

    let provider: ProviderKind | undefined;
    let placed: string[] = [];
    let unresolved: () => readonly string[] = () => [];

    const hooks: GuardHooks = {
      async beforeMutation(_step, request) {
        if (request.kind !== "setup-novamira" || provider === undefined) return;
        for (const kind of placementKinds(provider, request)) {
          // Encrypted here, with the key ring, before the store ever sees it.
          const payload = await world.sealer.seal(
            cleanupContext(job.id, kind),
            { runId: job.id, envId: input.envId, profile: input.profile, kind },
          );
          placed.push(
            ledger.record({
              jobId: job.id,
              provider,
              kind,
              profile: input.profile,
              subject: input.envId,
              payload,
            }).id,
          );
        }
      },
      onRefused(_step, request) {
        // Refused before anything was sent: there is nothing to clean up.
        if (request.kind !== "setup-novamira") return;
        for (const id of placed) ledger.clear(id);
        placed = [];
      },
      afterMutation(_step, request, result) {
        if (request.kind !== "setup-novamira" || placed.length === 0) return;
        const warnings = asRecord(result.raw)?.warnings;
        const verified =
          result.status === 200 &&
          Array.isArray(warnings) &&
          warnings.length === 0;
        if (verified) {
          for (const id of placed) ledger.clear(id);
          placed = [];
        } else {
          jobs.appendEvent(job.id, "warn", CLEANUP_PENDING);
        }
      },
    };

    try {
      const clients = await buildJobClients(world, job, input.profile, {
        guard: true,
        hooks,
      });
      provider = clients.raw.provider;
      unresolved = () => clients.guarded?.unresolvedSteps() ?? [];
      signal.throwIfAborted();
      const result = await provisionNovamira(
        {
          client: clients.client,
          hostingProfile: input.profile,
          fetch: world.fetch,
          signal,
          report: (level, message) => {
            jobs.setMessage(job.id, message);
            jobs.appendEvent(job.id, level, message);
          },
        },
        {
          envId: input.envId,
          aiAbilities: input.aiAbilities,
          ...(input.temporaryInstaller === true
            ? { temporaryInstaller: true }
            : {}),
        },
      );
      jobs.finish(job.id, {
        status: "succeeded",
        message: FINISHED,
        result,
      });
      jobs.appendEvent(job.id, "ok", FINISHED);
    } catch (error) {
      const cause = abortError(signal, error);
      if (cause instanceof DispatchRefusedError) {
        // `recordIntent` already settled the job; nothing was sent.
        jobs.appendEvent(job.id, "warn", cause.message);
        return;
      }
      const failure = failureOf(cause);
      const status = unresolved().length > 0 ? "needs_verification" : "failed";
      jobs.finish(job.id, {
        status,
        message: failure.message,
        result: failure,
      });
      jobs.appendEvent(
        job.id,
        status === "failed" ? "error" : "warn",
        status === "failed"
          ? failure.message
          : `${failure.message} The outcome of a step is not confirmed; check Plugins in WordPress before starting setup again.`,
      );
    }
  });
}

/** Setup has nothing to observe: a `needs_verification` poll just waits a long time. */
export const SETUP_RECHECK_MS = 24 * 60 * 60_000;
