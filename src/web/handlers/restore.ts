// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The backup routes: catalog, plan, apply, status and create-plan.
 *
 * `catalog` is a read-only listing; `plan` verifies the backup in the target's
 * own catalog and issues the one-use confirmation; `apply` consumes it and
 * **returns at once** with the queued job (the alarm sends the single provider
 * request and observes it); `status` only observes. `status` is a finite stream
 * that re-arms itself (see `job-stream.ts`): it reads the durable job row and
 * never contacts a provider. `apply` and `status` carry `operation=create` for a
 * "Create backup" job, because a confirmation of the other kind is burned by a
 * wrong guess.
 */

import { CliError } from "../../errors.js";
import type { JsonValue } from "../expr.js";
import type { RouteContext, RouteHandler } from "../routes.js";
import { readSignals } from "../request.js";
import { parseRestoreForm } from "../signals-input.js";
import { defaultDashboardSignals } from "../signals.js";
import { patchPage } from "../patch.js";
import type { SseStream } from "../sse.js";
import type { RestoreJob, RestoreTarget } from "../services/restore.js";
import { wantsStream } from "../views/job-progress.js";
import type { RestoreView } from "../views/restore.js";
import type { DashboardNotice } from "../views/types.js";
import {
  actorOf,
  JOB_STREAM_MAX_MS,
  runJobStream,
  streamRev,
} from "./job-stream.js";

/** How often an open progress stream re-reads the job. */
export const RESTORE_POLL_MS = 1_000;

/** Repaint the Sites page with one restore view. Shared with the operator-verdict route. */
export async function patchRestorePage(
  context: RouteContext,
  stream: SseStream,
  restore: RestoreView,
  signals: Readonly<Record<string, JsonValue>>,
  notice: DashboardNotice = { level: "neutral", message: "" },
): Promise<void> {
  let jobs: readonly RestoreJob[] = [];
  try {
    if (context.restore !== undefined)
      jobs = await context.restore.listJobs(actorOf(context));
  } catch {
    // The list is display only; a failure to read it must not hide the page.
  }
  patchPage(stream, {
    page: "sites",
    notice,
    model: {
      restore: { ...restore, jobs },
      view: await context.loadConfigView(),
      notice,
      signals: defaultDashboardSignals(context.token),
    },
    signals,
  });
}

/** What changes what the restore job page shows. */
function restoreSignature(job: RestoreJob): string {
  return JSON.stringify([
    job.status,
    job.message,
    job.finishedAt,
    job.operationId ?? null,
    job.events?.length ?? 0,
  ]);
}

function targetOf(request: { readonly query: URLSearchParams }): RestoreTarget {
  return {
    profile: request.query.get("profile") ?? "",
    site: request.query.get("site") ?? "",
    env: request.query.get("env") ?? "",
  };
}

export function createRestoreHandler(
  context: RouteContext,
  action: "catalog" | "plan" | "apply" | "status" | "create-plan",
): RouteHandler {
  const pollMs = context.setupPollMs ?? RESTORE_POLL_MS;
  return (request) => ({
    kind: "sse",
    run: async (stream) => {
      const target = targetOf(request);
      const operation =
        request.query.get("operation") === "create" ? "create" : "restore";
      let restore: RestoreView = { target, create: action === "create-plan" };
      let streamed = false;
      try {
        const service = context.restore;
        if (!service)
          throw new CliError("provider_unsupported", "Restore is unavailable.");
        const actor = actorOf(context);
        if (action === "status") {
          const id = request.query.get("job") ?? "";
          const first = await service.getJob(actor, id);
          if (!first) throw new CliError("not_found", "Restore job not found.");
          streamed = true;
          await runJobStream<RestoreJob>({
            signal: request.signal,
            rev: streamRev(request),
            now: context.now,
            pollMs,
            maxMs: JOB_STREAM_MAX_MS,
            read: () => service.getJob(actor, id),
            signature: restoreSignature,
            wantsStream: (job) =>
              wantsStream(job.status, job.operationId !== undefined),
            paint: (job, nextRev) =>
              patchRestorePage(
                context,
                stream,
                {
                  target: job.review,
                  job: { ...job, streamRev: nextRev },
                },
                { restoreForm: { submitting: false } },
              ),
          });
        } else {
          const signals = await readSignals(request);
          if (action === "create-plan")
            restore = {
              target,
              create: true,
              review: await service.planCreate(actor, target),
            };
          if (action === "catalog")
            restore = { target, catalog: await service.catalog(target) };
          if (action === "plan") {
            const form = parseRestoreForm(signals);
            restore = {
              target,
              review: await service.plan(
                actor,
                target,
                form.backupId,
                form.allContent,
                form.notifiedUserId,
              ),
            };
          }
          if (action === "apply") {
            // Returns at once: the job is queued and the alarm runs it.
            const job = await service.start(
              actor,
              request.query.get("confirmation") ?? "",
              operation,
            );
            restore = { target: job.review, job };
          }
        }
      } catch {
        restore = {
          target,
          create: action === "create-plan" || operation === "create",
          error:
            "The request could not be completed. Check the selected backup, acknowledgement and required fields. If you already confirmed a restore, check Activity and your hosting provider before trying again.",
        };
        streamed = false;
      }
      if (!request.signal.aborted && !streamed)
        await patchRestorePage(
          context,
          stream,
          restore,
          action === "catalog"
            ? {
                restoreForm: {
                  backupId: "",
                  notifiedUserId: "",
                  allContent: false,
                  submitting: false,
                },
              }
            : { restoreForm: { submitting: false } },
        );
      stream.close();
    },
  });
}
