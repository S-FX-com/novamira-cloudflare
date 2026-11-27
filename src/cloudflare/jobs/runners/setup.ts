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
 *    payload. The run id (this job's id) names every artefact the adapter
 *    places, so a later cleanup finds them by that id alone.
 *
 * An obligation is cleared only on EVIDENCE: the adapter reports, per artefact
 * kind, whether it never placed it or removed it and read it gone
 * (`raw.temporary` on a result, `details.temporary` on an error; see
 * `hosting/setup-run.ts`). No evidence, or `unverified`, and the obligation
 * stays; the alarm's cleanup retries it once the job is no longer running. It is
 * never dropped.
 *
 * Settling a failure is explicit here, not the push rule:
 *
 * - the adapter's own `details.placed` flag decides whether the request was
 *   refused before anything was sent (`false`: a plain `failed`, obligations
 *   cleared; a bad API key is "credential rejected", not "not confirmed");
 * - any other answer leaves the step unresolved: `needs_verification`, until the
 *   artefacts are verified gone and a READ proves the outcome (`settle.ts`),
 *   or an operator decides.
 */

import { CliError } from "../../../errors.js";
import type { ActionRequest } from "../../../hosting/client.js";
import {
  isClearingEvidence,
  parseTemporaryReport,
  placementOf,
  temporaryOf,
  type TemporaryReport,
} from "../../../hosting/setup-run.js";
import type { ProviderKind } from "../../../config/schema.js";
import { provisionNovamira } from "../../../provisioning/setup.js";
import { asRecord } from "../../../json.js";
import type { Job } from "../../do/stores/jobs.js";
import { withJobActor } from "../actor-context.js";
import { DispatchRefusedError, type GuardHooks } from "../guarded-client.js";
import { parseSetupJobInput } from "../payloads.js";
import { actorOfJob, type JobWorld } from "../world.js";
import { abortError, buildJobClients, failureOf } from "./common.js";
import { settleSetupByRead } from "./settle.js";

const STARTED = "Setup job started.";
const FINISHED = "Setup finished.";
const UNREADABLE =
  "This job's stored request could not be read. Nothing was sent. Start setup again.";
const CLEANUP_PENDING =
  "Some temporary setup files could not be confirmed removed. Novamira HQ keeps the obligation and retries it; nothing is forgotten.";
const NOT_CHANGED =
  "Nothing was changed on the site; update the credential of this hosting account and start setup again.";
const UNCONFIRMED =
  "The outcome of a step is not confirmed; check Plugins in WordPress before starting setup again. Novamira HQ removes any temporary files and, where the provider allows, checks the site by reading it; what it finds is recorded here.";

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
      // A WHM session exists only on the installer path: it is what that
      // path's uploads go through. Without the approval no session can open.
      return installer ? ["whm-session", "cpanel-installer"] : [];
    default:
      return [];
  }
}

/** The AAD context a cleanup payload is sealed under. */
export function cleanupContext(jobId: string, kind: string): string {
  return `job:${jobId}:${kind}`;
}

interface Placed {
  readonly id: string;
  readonly kind: string;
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
    let placed: Placed[] = [];
    let unresolved: () => readonly string[] = () => [];
    let requestSent: () => boolean = () => false;

    /** Clear every obligation whose artefact the adapter has accounted for. */
    const settleEvidence = (report: TemporaryReport | undefined): void => {
      const remaining: Placed[] = [];
      for (const entry of placed) {
        if (
          isClearingEvidence(
            (report as Record<string, unknown> | undefined)?.[entry.kind],
          )
        )
          ledger.clear(entry.id);
        else remaining.push(entry);
      }
      placed = remaining;
    };

    const hooks: GuardHooks = {
      async beforeMutation(_step, request) {
        if (request.kind !== "setup-novamira" || provider === undefined) return;
        const kinds = placementKinds(provider, request);
        if (kinds.length === 0) return;
        // Every artefact is named by this job's id; a request that does not
        // carry it could place something nobody can find again.
        if (request.runId !== job.id)
          throw new CliError(
            "internal_error",
            "The setup request does not carry its job id, so its temporary files could not be found again. Nothing was sent.",
          );
        for (const kind of kinds) {
          // Encrypted here, with the key ring, before the store ever sees it.
          const payload = await world.sealer.seal(
            cleanupContext(job.id, kind),
            { runId: job.id, envId: input.envId, profile: input.profile, kind },
          );
          placed.push({
            id: ledger.record({
              jobId: job.id,
              provider,
              kind,
              profile: input.profile,
              subject: input.envId,
              payload,
            }).id,
            kind,
          });
        }
      },
      onRefused(_step, request) {
        // Refused before anything was sent: there is nothing to clean up.
        if (request.kind !== "setup-novamira") return;
        for (const entry of placed) ledger.clear(entry.id);
        placed = [];
      },
      onError(_step, request, error) {
        // The request ended in an error that may follow a placement: only what
        // the adapter itself verified gone (or never placed) is let go.
        if (request.kind !== "setup-novamira" || placed.length === 0) return;
        settleEvidence(temporaryOf(error));
      },
      afterMutation(_step, request, result) {
        if (request.kind !== "setup-novamira" || placed.length === 0) return;
        const verified =
          result.status === 200
            ? parseTemporaryReport(asRecord(result.raw)?.temporary)
            : undefined;
        settleEvidence(verified);
        if (placed.length > 0)
          jobs.appendEvent(job.id, "warn", CLEANUP_PENDING);
      },
    };

    try {
      const clients = await buildJobClients(world, job, input.profile, {
        guard: true,
        hooks,
      });
      provider = clients.raw.provider;
      unresolved = () => clients.guarded?.unresolvedSteps() ?? [];
      requestSent = () =>
        (clients.guarded?.dispatchedSteps() ?? []).some(
          (entry) => entry.step === "setup-novamira",
        );
      signal.throwIfAborted();
      const result = await provisionNovamira(
        {
          client: clients.client,
          hostingProfile: input.profile,
          fetch: world.fetch,
          signal,
          runId: job.id,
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
        // `recordIntent` already settled the job; nothing was sent. The
        // obligations were recorded before that refusal, for artefacts that were
        // never placed: ending them here keeps a phantom operator task out of
        // the ledger. (Only when the setup request itself never went out.)
        if (!requestSent()) {
          for (const entry of placed) ledger.clear(entry.id);
          placed = [];
        }
        jobs.appendEvent(job.id, "warn", cause.message);
        return;
      }
      const failure = failureOf(cause);
      const status = unresolved().length > 0 ? "needs_verification" : "failed";
      // A rejected credential before anything was sent is a plain failure with
      // a plain instruction; after a placement it is just one more unknown.
      const rejected =
        status === "failed" &&
        failure.code === "credential_invalid" &&
        placementOf(error) === false;
      const message = rejected
        ? `${failure.message} ${NOT_CHANGED}`
        : failure.message;
      jobs.finish(job.id, {
        status,
        message,
        result: rejected ? { ...failure, message } : failure,
      });
      jobs.appendEvent(
        job.id,
        status === "failed" ? "error" : "warn",
        status === "failed" ? message : `${failure.message} ${UNCONFIRMED}`,
      );
      // When the adapter itself accounted for every temporary artefact there is
      // nothing left to wait for: try to prove the outcome by reading now. With
      // obligations left, the alarm's cleanup settles it once they are cleared.
      if (
        status === "needs_verification" &&
        placed.length === 0 &&
        !signal.aborted
      )
        await settleSetupByRead(world, job.id, signal);
    }
  });
}

/** Setup has nothing to observe: a `needs_verification` poll just waits a long time. */
export const SETUP_RECHECK_MS = 24 * 60 * 60_000;
