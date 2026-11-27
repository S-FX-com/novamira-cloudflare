// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The private protocol between the Worker and the Workspace Durable Object that
 * sits next to the signed actor headers.
 *
 * - The Workspace is the only place a session's *state* is known (idle,
 *   revoked, re-validation due, principal disabled). It answers a request it
 *   will not serve with a status plus ONE internal verdict header; the Worker
 *   reads the header (never a body), decides between a redirect and a JSON
 *   answer, and then strips every `x-hq-*` header, so nothing here ever reaches
 *   a browser.
 * - Only the Durable Object shell sets these headers. It removes any `x-hq-*`
 *   header the hosted dashboard or MCP handler may have produced, so an
 *   application bug cannot forge a verdict.
 */

/** Names the verdict of a refused session. */
export const AUTH_VERDICT_HEADER = "x-hq-auth-verdict";
/** The session's stored Entra `login_hint`, set with `reauthentication_required`. */
export const LOGIN_HINT_HEADER = "x-hq-login-hint";

export type AuthVerdict =
  /** Entra has not confirmed the account for 60 minutes: silent re-validation. */
  | "reauthentication_required"
  /** Unknown, expired, idle or revoked: sign in again. */
  | "session_invalid"
  /** An administrator disabled the principal. */
  | "principal_disabled"
  /**
   * The Workspace did not accept the Worker's signed actor (a bad secret, a
   * clock far out of step): a deployment bug, never the user's doing.
   */
  | "actor_rejected";

const VERDICTS: ReadonlySet<string> = new Set<AuthVerdict>([
  "reauthentication_required",
  "session_invalid",
  "principal_disabled",
  "actor_rejected",
]);

export function parseVerdict(value: string | null): AuthVerdict | null {
  return value !== null && VERDICTS.has(value) ? (value as AuthVerdict) : null;
}
