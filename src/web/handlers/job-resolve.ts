// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `POST /_dashboard/jobs/resolve?job=<id>&outcome=succeeded|failed&kind=<kind>`:
 * an operator who checked the hosting provider records what they found for a
 * job stuck in `needs_verification`.
 *
 * It **sends nothing**. It only settles the job's record (and, for a push,
 * releases the destination the unconfirmed push was holding). The operations
 * layer enforces everything that matters: dashboard-only, valid only for a job
 * that is currently `needs_verification`, audit-logged with the actor. The page
 * gets the confirm step in the browser (`confirmThen`) before this is posted,
 * and the route table requires the session's CSRF token like every other
 * mutation.
 *
 * The repaint depends on what kind of job it was, so this handler dispatches on
 * `kind` to the service that owns it, which first checks that the job really is
 * of that kind (a push id sent as `kind=setup` is `not_found`, not a verdict).
 */

import { asCliError, CliError } from "../../errors.js";
import type { JobKindName } from "../../cloudflare/ops-port.js";
import { patchToast } from "../patch.js";
import type { RouteContext, RouteHandler } from "../routes.js";
import { setupViewForJob } from "../views/setup.js";
import { patchPushesPage } from "./pushes.js";
import { patchRestorePage } from "./restore.js";
import { patchSetupPage } from "./setup.js";
import { actorOf } from "./job-stream.js";

const KINDS: readonly JobKindName[] = [
  "setup",
  "push",
  "restore",
  "backup-create",
];

export function createJobResolveHandler(context: RouteContext): RouteHandler {
  return (request) => ({
    kind: "sse",
    run: async (stream) => {
      try {
        const id = request.query.get("job") ?? "";
        const outcome = request.query.get("outcome") ?? "";
        const kind = request.query.get("kind") ?? "";
        if (outcome !== "succeeded" && outcome !== "failed")
          throw new CliError(
            "usage_error",
            "The outcome must be succeeded or failed.",
          );
        const jobKind = KINDS.find((candidate) => candidate === kind);
        if (jobKind === undefined)
          throw new CliError("usage_error", "Unknown job kind.");
        const actor = actorOf(context);
        const notice = {
          level: outcome === "succeeded" ? ("ok" as const) : ("warn" as const),
          message:
            outcome === "succeeded"
              ? "Recorded: this completed at the hosting provider."
              : "Recorded: this did not happen at the hosting provider. You can start it again.",
        };
        if (jobKind === "push") {
          if (!context.pushExecution)
            throw new CliError(
              "provider_unsupported",
              "Pushes are unavailable.",
            );
          const job = await context.pushExecution.resolve(actor, id, outcome);
          await patchPushesPage(
            context,
            stream,
            notice,
            { pushForm: { submitting: false } },
            undefined,
            job,
          );
        } else if (jobKind === "setup") {
          const job = await context.setupJobs.resolveFor(actor, id, outcome);
          stream.patchSignals({ setup: { submitting: false } });
          await patchSetupPage(context, stream, setupViewForJob(job), notice);
        } else {
          if (!context.restore)
            throw new CliError(
              "provider_unsupported",
              "Restore is unavailable.",
            );
          const job = await context.restore.resolve(actor, id, outcome);
          await patchRestorePage(
            context,
            stream,
            {
              target: job.review,
              job,
              create: jobKind === "backup-create",
            },
            { restoreForm: { submitting: false } },
            notice,
          );
        }
      } catch (error) {
        const cliError = asCliError(error);
        context.onDiagnostic?.("dashboard", {
          path: "/_dashboard/jobs/resolve",
          code: cliError.code,
        });
        patchToast(stream, { level: "danger", message: cliError.message });
        stream.patchSignals({
          setup: { submitting: false },
          pushForm: { submitting: false },
          restoreForm: { submitting: false },
        });
      }
      stream.close();
    },
  });
}
