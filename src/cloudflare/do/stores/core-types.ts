// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The signed-in operator a write is attributed to. `oid` is the Entra object id
 * (the identity key); `upn` is display-only and never used to decide anything.
 */
export interface ActorIdentity {
  readonly oid: string;
  readonly upn?: string;
}

/**
 * Returns the actor of the request currently being served, or `undefined`
 * outside a request (an alarm, a migration). The Worker/DO layer supplies it,
 * typically from an `AsyncLocalStorage` holding the verified principal; the
 * stores only ever call it at write time.
 */
export type ActorGetter = () => ActorIdentity | undefined;

/** Epoch milliseconds. Injected so tests never depend on wall-clock time. */
export type Clock = () => number;
