// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { asCliError } from "../../errors.js";
import { patchPage, patchToast } from "../patch.js";
import type { RouteContext, RouteHandler } from "../routes.js";
import { acknowledgementFor } from "../services/acknowledgements.js";
import { defaultDashboardSignals } from "../signals.js";

/**
 * Record the signed-in user's acknowledgement and repaint the landing page.
 *
 * The record is the *actor's*: `acknowledgementFor` keys it by `tid:oid`, so one
 * user accepting does not accept for the rest of the team.
 */
export function createAcknowledgementHandler(
  context: RouteContext,
): RouteHandler {
  return () => ({
    kind: "sse",
    run: async (stream) => {
      try {
        await acknowledgementFor(
          context.acknowledgements,
          context.actor,
        ).accept();
        const view = await context.loadConfigView();
        const notice = {
          level: "neutral",
          message: "",
        } as const;
        patchPage(stream, {
          page: "providers",
          notice,
          model: {
            view,
            notice,
            signals: defaultDashboardSignals(context.token),
            providerOnboarding: true,
          },
        });
      } catch (error) {
        patchToast(stream, {
          level: "danger",
          message: asCliError(error).message,
        });
      }
      stream.close();
    },
  });
}
