// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The first-run acknowledgement, per signed-in user.
 *
 * The desktop app kept one acknowledgement file per machine. Consent is personal,
 * so the hosted app keeps one record per `(user, version)` and the dashboard asks
 * for the *current user's*: every page gates on it, and
 * `POST /_dashboard/app/acknowledge` records it. Accepting never accepts for
 * anyone else, and a user who has not accepted sees the warning page whatever the
 * rest of the team has done.
 *
 * The runtime `AcknowledgementStore` satisfies {@link AcknowledgementPort}
 * structurally (`forUser`); nothing under `src/web/` imports the stores.
 */

import { actorKey, type Actor } from "../../cloudflare/actor.js";

/** What a route needs for one user. */
export interface AppAcknowledgement {
  accepted(): Promise<boolean>;
  accept(): Promise<void>;
}

/** The per-user acknowledgement source, closed over a user key by `forUser`. */
export interface AcknowledgementPort {
  forUser(userKey: string): AppAcknowledgement;
}

/**
 * The acknowledgement of one actor. The user key is the canonical `tid:oid`
 * identity key and nothing else (never a UPN, which is mutable and not unique).
 */
export function acknowledgementFor(
  port: AcknowledgementPort,
  actor: Actor,
): AppAcknowledgement {
  return port.forUser(actorKey(actor));
}
