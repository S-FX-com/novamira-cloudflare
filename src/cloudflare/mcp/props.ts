// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the OAuth library stores, encrypted, with a grant and with each access
 * token (its `props`).
 *
 * Two shapes, on purpose:
 *
 * - {@link GrantProps} live with the **grant** (and are what the refresh
 *   callback reads). They hold the human's identity, the time they consented
 *   and Entra's refresh token, the credential that lets every refresh re-check
 *   the account.
 * - {@link AccessTokenProps} are what each **access token** carries and what the
 *   `/mcp` handler receives as `ctx.props`. They never contain a credential: no
 *   refresh token, nothing to forward. The scopes and the client are not here
 *   either; they come from the verified token (`ctx.auth`), because a token
 *   request can narrow a grant's scope.
 */

import { isGuid } from "../auth/encoding.js";

export interface GrantProps {
  readonly v: 1;
  /** Lower-case tenant GUID. */
  readonly tid: string;
  /** Lower-case object GUID. Also the library's `userId`. */
  readonly oid: string;
  /** Display only. */
  readonly upn?: string;
  /** Display only. */
  readonly name?: string;
  /** When the human consented, epoch milliseconds. The 30-day clock starts here. */
  readonly authorizedAt: number;
  /** Entra's refresh token (rotated on every refresh). Never leaves the grant's props. */
  readonly entraRefreshToken: string;
  /** Injected at the authorization-code exchange: the library gives the handler no grant id. */
  readonly grantId?: string;
}

export interface AccessTokenProps {
  readonly v: 1;
  readonly tid: string;
  readonly oid: string;
  readonly upn?: string;
  readonly name?: string;
  readonly grantId: string;
  readonly authorizedAt: number;
}

const MAX_DISPLAY_CHARS = 256;
const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function display(value: unknown): string | undefined {
  return typeof value === "string" &&
    value !== "" &&
    value.length <= MAX_DISPLAY_CHARS
    ? value
    : undefined;
}

function identityOf(
  value: Record<string, unknown>,
): { tid: string; oid: string } | null {
  const { tid, oid } = value;
  if (typeof tid !== "string" || !isGuid(tid)) {
    return null;
  }
  if (typeof oid !== "string" || !isGuid(oid)) {
    return null;
  }
  return { tid: tid.toLowerCase(), oid: oid.toLowerCase() };
}

function displayOf(value: Record<string, unknown>): {
  upn?: string;
  name?: string;
} {
  const upn = display(value.upn);
  const name = display(value.name);
  return {
    ...(upn === undefined ? {} : { upn }),
    ...(name === undefined ? {} : { name }),
  };
}

/** Validate decrypted grant props; `null` for anything that is not one of ours. */
export function parseGrantProps(value: unknown): GrantProps | null {
  if (!isRecord(value) || value.v !== 1) {
    return null;
  }
  const identity = identityOf(value);
  const { authorizedAt, entraRefreshToken, grantId } = value;
  if (
    identity === null ||
    typeof authorizedAt !== "number" ||
    !Number.isSafeInteger(authorizedAt) ||
    authorizedAt <= 0 ||
    typeof entraRefreshToken !== "string" ||
    entraRefreshToken === ""
  ) {
    return null;
  }
  if (
    grantId !== undefined &&
    (typeof grantId !== "string" || !GRANT_ID_PATTERN.test(grantId))
  ) {
    return null;
  }
  return {
    v: 1,
    ...identity,
    ...displayOf(value),
    authorizedAt,
    entraRefreshToken,
    ...(grantId === undefined ? {} : { grantId }),
  };
}

/** Validate decrypted access-token props; `null` for anything that is not one of ours. */
export function parseAccessTokenProps(value: unknown): AccessTokenProps | null {
  if (!isRecord(value) || value.v !== 1) {
    return null;
  }
  const identity = identityOf(value);
  const { authorizedAt, grantId } = value;
  if (
    identity === null ||
    typeof grantId !== "string" ||
    !GRANT_ID_PATTERN.test(grantId) ||
    typeof authorizedAt !== "number" ||
    !Number.isSafeInteger(authorizedAt)
  ) {
    return null;
  }
  return {
    v: 1,
    ...identity,
    ...displayOf(value),
    grantId,
    authorizedAt,
  };
}

/** The credential-free projection of grant props that an access token carries. */
export function accessTokenPropsOf(
  props: GrantProps,
  grantId: string,
): AccessTokenProps {
  return {
    v: 1,
    tid: props.tid,
    oid: props.oid,
    ...(props.upn === undefined ? {} : { upn: props.upn }),
    ...(props.name === undefined ? {} : { name: props.name }),
    grantId,
    authorizedAt: props.authorizedAt,
  };
}
