// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The two Novamira-setup routes: `POST /_dashboard/setup/start` and the prefix
 * route `GET /_dashboard/setup/jobs/…`, which answers both the one-shot snapshot
 * and the progress stream.
 *
 * **What changed with the Durable Object.** The job no longer lives in this
 * process. `start` queues a durable job through the setup service and returns
 * at once; the alarm runs it. The stream therefore only *observes*: it is
 * **finite** (at most 25 s per response, see `job-stream.ts`) and re-arms
 * itself while the job is still going, so a setup that takes ten minutes, or
 * outlives a Durable Object eviction, keeps updating the page.
 *
 * Everything else is as before: the table checks the method and the token
 * before a handler runs, `?siteprofile=` and `?replace=` are gone with the
 * site-profile surface, the repaint is `patchPage`, an unknown job id is JSON
 * 404 rather than an event stream that never closes, and every handler catches
 * its own errors (an escaping throw would be rendered as a JSON envelope on an
 * SSE route). Each turns `asCliError(error).message` into a `danger` notice and
 * routes the `code` to `onDiagnostic`; `details` reach nothing.
 */

import { asCliError, CliError } from "../../errors.js";
import { patchPage } from "../patch.js";
import { readSignals, type DashboardRequest } from "../request.js";
import { jsonFailure, type DashboardResponse } from "../responses.js";
import type { RouteContext, RouteHandler } from "../routes.js";
import { parseSetup } from "../signals-input.js";
import { defaultDashboardSignals } from "../signals.js";
import type { SseStream } from "../sse.js";
import { PROVIDER_KINDS } from "../../config/schema.js";
import { cpanelFamily } from "../../hosting/types.js";
import { isActiveStatus } from "../views/job-progress.js";
import {
  renderSetupWork,
  renderSetupWorkBody,
  setupViewForJob,
  type SetupView,
} from "../views/setup.js";
import type { DashboardNotice } from "../views/types.js";
import type { SetupJobSnapshot } from "../services/setup-jobs.js";
import {
  actorOf,
  JOB_STREAM_MAX_MS,
  runJobStream,
  streamRev,
  type ActorRouteContext,
} from "./job-stream.js";

/** The prefix the job route is mounted on, and the one it strips. */
export const SETUP_JOBS_PREFIX = "/_dashboard/setup/jobs/";

/** How often an open progress stream re-reads the job (Go's one-second ticker). */
export const SETUP_POLL_MS = 1_000;

/* -------------------------------------------------------------------------- */
/* Shared                                                                     */
/* -------------------------------------------------------------------------- */

function trimmed(request: DashboardRequest, name: string): string {
  return (request.query.get(name) ?? "").trim();
}

/**
 * The view a request describes before any job is consulted: the four display
 * values the Sites page's Setup CTA puts on the link.
 */
function viewFromRequest(request: DashboardRequest): SetupView {
  return {
    profile: trimmed(request, "profile"),
    envId: trimmed(request, "env"),
    siteLabel: trimmed(request, "site"),
    envName: trimmed(request, "envname"),
    jobId: "",
    job: null,
  };
}

export async function patchSetupPage(
  context: RouteContext,
  stream: SseStream,
  setup: SetupView,
  notice: DashboardNotice,
): Promise<void> {
  const view = await context.loadConfigView();
  patchPage(stream, {
    page: "novamira-setup",
    notice,
    model: {
      view,
      notice,
      signals: defaultDashboardSignals(context.token, {
        firstProviderKind: PROVIDER_KINDS[0],
      }),
      setup,
    },
  });
}

function danger(message: string): DashboardNotice {
  return { level: "danger", message };
}

/* -------------------------------------------------------------------------- */
/* POST /_dashboard/setup/start                                               */
/* -------------------------------------------------------------------------- */

export function createSetupStartHandler(context: RouteContext): RouteHandler {
  return (request): DashboardResponse => ({
    kind: "sse",
    run: async (stream) => {
      const requested = viewFromRequest(request);
      try {
        const actor = actorOf(context);
        const setup = parseSetup(await readSignals(request));
        if (!setup.enableAiAbilities) {
          throw new CliError(
            "usage_error",
            "Approve enabling AI Abilities before starting setup. Nothing has been installed or changed.",
          );
        }
        // The approval is offered only on the page of a cPanel or WHM target,
        // so a stale ticked signal never reaches another provider's setup.
        const target = setup.allowTemporaryInstaller
          ? (await context.loadConfigView()).profiles.find(
              (profile) => profile.name === requested.profile,
            )
          : undefined;
        const cpanel =
          target?.provider !== undefined && cpanelFamily(target.provider);
        const { jobId } = await context.setupJobs.startFor(actor, {
          profile: requested.profile,
          envId: requested.envId,
          aiAbilities: setup.enableAiAbilities,
          ...(cpanel ? { temporaryInstaller: true } : {}),
        });
        const job = await context.setupJobs.getFor(actor, jobId);
        if (job === undefined) {
          throw new CliError(
            "internal_error",
            "The setup job was not found after it was started.",
          );
        }
        stream.patchSignals({ setup: { submitting: false } });
        await patchSetupPage(
          context,
          stream,
          setupViewForJob(job, {
            siteLabel: requested.siteLabel,
            envName: requested.envName,
          }),
          { level: "ok", message: "" },
        );
      } catch (error) {
        const cliError = asCliError(error);
        context.onDiagnostic?.("dashboard", {
          path: "/_dashboard/setup/start",
          code: cliError.code,
        });
        stream.patchSignals({ setup: { submitting: false } });
        await patchSetupPage(
          context,
          stream,
          requested,
          danger(cliError.message),
        );
      }
      stream.close();
    },
  });
}

/* -------------------------------------------------------------------------- */
/* GET /_dashboard/setup/jobs/<id>[/stream]                                   */
/* -------------------------------------------------------------------------- */

interface JobPath {
  readonly id: string;
  readonly stream: boolean;
}

/**
 * Go's `setupJobPath` (`server.go:464-478`), ported exactly: strip the prefix,
 * trim `/`, an empty rest is a 404, a `/stream` suffix selects the stream, and a
 * remaining `/` — a nested path nobody serves — is a 404 rather than a lookup of
 * something that could never be an id.
 */
export function parseSetupJobPath(path: string): JobPath | undefined {
  let rest = path.startsWith(SETUP_JOBS_PREFIX)
    ? path.slice(SETUP_JOBS_PREFIX.length)
    : path;
  rest = rest.replace(/^\/+/, "").replace(/\/+$/, "");
  if (rest === "") return undefined;
  let stream = false;
  if (rest.endsWith("/stream")) {
    stream = true;
    rest = rest.slice(0, -"/stream".length);
  }
  if (rest === "" || rest.includes("/")) return undefined;
  return { id: rest, stream };
}

/** What changes what the setup page shows. */
function setupSignature(job: SetupJobSnapshot): string {
  return JSON.stringify([
    job.status,
    job.message,
    job.events.length,
    job.finishedAt,
    job.result === null,
    job.error?.message ?? null,
  ]);
}

export function createSetupJobHandler(context: RouteContext): RouteHandler {
  const pollMs = context.setupPollMs ?? SETUP_POLL_MS;
  return async (request): Promise<DashboardResponse> => {
    const parsed = parseSetupJobPath(request.path);
    if (parsed === undefined) {
      return jsonFailure(
        new CliError("not_found", "No such dashboard route."),
        404,
      );
    }
    // No signed-in user means no job is visible: the same 404 as an unknown id.
    const actor = (context as ActorRouteContext).actor;
    const known =
      actor === undefined
        ? undefined
        : await context.setupJobs.getFor(actor, parsed.id);
    if (actor === undefined || known === undefined) {
      return jsonFailure(
        new CliError("not_found", "Setup job not found."),
        404,
      );
    }

    if (!parsed.stream) {
      return {
        kind: "sse",
        run: (stream) => {
          stream.patchElements(renderSetupWork(setupViewForJob(known)), {
            selectorId: "setup-work",
            mode: "outer",
          });
          stream.close();
        },
      };
    }

    const rev = streamRev(request);
    return {
      kind: "sse",
      run: async (stream) => {
        try {
          await runJobStream<SetupJobSnapshot>({
            signal: request.signal,
            rev,
            now: context.now,
            pollMs,
            maxMs: JOB_STREAM_MAX_MS,
            read: () => context.setupJobs.getFor(actor, parsed.id),
            signature: setupSignature,
            wantsStream: (job) => isActiveStatus(job.status),
            paint: (job, nextRev) => {
              const view = { ...setupViewForJob(job), streamRev: nextRev };
              if (nextRev === rev && isActiveStatus(job.status)) {
                // **Inner**: the wrapper carries the `data-init` that opened
                // this stream, and re-sending it would restart the stream.
                stream.patchElements(renderSetupWorkBody(view), {
                  selectorId: "setup-work",
                  mode: "inner",
                });
              } else {
                // The re-armed (or settled) wrapper: **outer**, with the next
                // stream URL, or none once the job has stopped.
                stream.patchElements(renderSetupWork(view), {
                  selectorId: "setup-work",
                  mode: "outer",
                });
              }
            },
          });
        } catch (error) {
          const cliError = asCliError(error);
          context.onDiagnostic?.("dashboard", {
            path: request.path,
            code: cliError.code,
          });
        }
        stream.close();
      },
    };
  };
}
