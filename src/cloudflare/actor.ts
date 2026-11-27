// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who is acting.
 *
 * An actor is established by the Worker (Entra OIDC for the dashboard, the OAuth
 * library's grant for MCP) and handed to the Workspace Durable Object next to the
 * request. Nothing in this module trusts a client-supplied value: it only gives
 * the identity one canonical shape and one canonical key.
 *
 * **Identity is `tid:oid`**, lower-cased (DESIGN §3). `upn`, `name` and the like
 * are display-only labels and never an identity or authorisation input.
 */

export type ActorChannel = "dashboard" | "mcp";

export interface Actor {
  /** Entra object id of the human (GUID). */
  readonly oid: string;
  /** Entra directory (tenant) id. */
  readonly tid: string;
  /** Display only. Mutable and not unique; never an authorisation input. */
  readonly upn?: string;
  /** Display only. */
  readonly name?: string;
  readonly channel: ActorChannel;
  /** MCP: the OAuth client this request arrived through. */
  readonly clientId?: string;
  /** MCP: the OAuth grant this request arrived through. */
  readonly grantId?: string;
  /** MCP: the scopes the grant carries (`hq:read`, `hq:push`, ...). */
  readonly scopes?: readonly string[];
}

/** The actor recorded for work no human started (the alarm scheduler, sweeps). */
export const SYSTEM_ACTOR_KEY = "system";

const KEY_PART = /^[^\s:\p{Cc}]{1,128}$/u;

/**
 * The canonical identity key: `tid:oid`, lower-case. Throws on a part that is
 * empty, contains whitespace/control characters or the `:` separator, because
 * such a value can never be a real Entra identifier and would let two distinct
 * identities collide on one key.
 */
export function actorKey(identity: {
  readonly tid: string;
  readonly oid: string;
}): string {
  if (!KEY_PART.test(identity.tid) || !KEY_PART.test(identity.oid))
    throw new TypeError(
      "An actor needs a well-formed tenant id and object id.",
    );
  return `${identity.tid}:${identity.oid}`.toLowerCase();
}

/** Split a key produced by {@link actorKey}; `undefined` for anything else. */
export function parseActorKey(
  key: string,
): { readonly tid: string; readonly oid: string } | undefined {
  const parts = key.split(":");
  const [tid, oid] = parts;
  if (parts.length !== 2 || tid === undefined || oid === undefined)
    return undefined;
  if (!KEY_PART.test(tid) || !KEY_PART.test(oid)) return undefined;
  if (key !== key.toLowerCase()) return undefined;
  return { tid, oid };
}

/** The same value as {@link actorKey}; named for the principal tables. */
export const principalKey = actorKey;

/**
 * Compare two optional identifiers NULL-safely: `undefined`/`null` equal each
 * other and nothing else.
 */
export function sameOptional(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  return (left ?? null) === (right ?? null);
}
