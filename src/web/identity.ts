// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * How a person is named on screen.
 *
 * Everything here is **display only**. A UPN and a name are mutable and not
 * unique, and the Entra object id is the identity (`actorKey`); a label never
 * decides who may do what, never keys a record, and is never trusted as an
 * identifier. Roles are not shown anywhere.
 */

import type { Actor } from "../cloudflare/actor.js";

/** The first block of a GUID: enough to tell two people apart in a list. */
export function shortOid(oid: string): string {
  return oid.slice(0, 8);
}

/** The signed-in user's label: UPN, else display name, else the short object id. */
export function actorLabel(actor: Pick<Actor, "upn" | "name" | "oid">): string {
  const upn = actor.upn?.trim();
  if (upn !== undefined && upn !== "") return upn;
  const name = actor.name?.trim();
  if (name !== undefined && name !== "") return name;
  return shortOid(actor.oid);
}

/** Who started a historical request: its UPN, else its short object id, else nobody. */
export function historyActorLabel(entry: {
  readonly actorOid?: string;
  readonly actorUpn?: string;
}): string | undefined {
  const upn = entry.actorUpn?.trim();
  if (upn !== undefined && upn !== "") return upn;
  return entry.actorOid === undefined || entry.actorOid === ""
    ? undefined
    : shortOid(entry.actorOid);
}
