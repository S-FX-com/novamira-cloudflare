// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The two `__Host-` cookies of the sign-in path and how they are written.
 *
 * The `__Host-` prefix makes a browser refuse the cookie unless it is
 * `Secure`, has `Path=/` and carries no `Domain`; the serialiser here always
 * writes exactly that, so a cookie can neither be set by a sibling subdomain
 * nor scoped wider than this origin. Clearing a `__Host-` cookie needs the same
 * attributes, which is why {@link clearCookie} repeats them.
 */

export const SESSION_COOKIE = "__Host-hq_session";
export const LOGIN_COOKIE = "__Host-hq_login";

const COOKIE_VALUE_PATTERN = /^[A-Za-z0-9._~-]*$/u;

function attributes(maxAgeSeconds: number): string {
  return `Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${String(maxAgeSeconds)}`;
}

/** A `Set-Cookie` value for one of the `__Host-` cookies. */
export function setCookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
): string {
  if (!name.startsWith("__Host-") || !COOKIE_VALUE_PATTERN.test(value)) {
    // Programmer error; the message names nothing from the input.
    throw new TypeError("Refusing to write a malformed cookie.");
  }
  const seconds = Math.max(0, Math.floor(maxAgeSeconds));
  return `${name}=${value}; ${attributes(seconds)}`;
}

/** A `Set-Cookie` value that deletes a `__Host-` cookie. */
export function clearCookie(name: string): string {
  if (!name.startsWith("__Host-")) {
    throw new TypeError("Refusing to clear a non-__Host- cookie.");
  }
  return `${name}=; ${attributes(0)}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/**
 * Read one cookie from a `Cookie` header.
 *
 * Returns `null` when the cookie is absent *or appears more than once*: two
 * cookies of one name mean something other than this server wrote one of them,
 * and which one a browser sends first is not something to trust.
 */
export function readCookie(header: string | null, name: string): string | null {
  if (header === null || header === "") {
    return null;
  }
  let found: string | null = null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    if (trimmed.slice(0, equals) !== name) {
      continue;
    }
    if (found !== null) {
      return null;
    }
    found = trimmed.slice(equals + 1);
  }
  return found;
}
