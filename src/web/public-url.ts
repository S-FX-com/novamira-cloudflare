// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The two operator-configured URLs the dashboard may print: the AGPL source link
 * and the deployment's public origin.
 *
 * Both are deployment configuration, not user input, but both end up in a page
 * that every signed-in user sees and one of them in an `href`. They are therefore
 * refused at construction, not at render time, unless they are plain `https:`
 * URLs: no other scheme (`javascript:`, `data:`, `http:`), no userinfo, no
 * whitespace or control characters, a real host.
 */

import { CliError } from "../errors.js";

// `\p{Cc}` covers C0 and C1 controls (NUL, tab, newline, DEL ...).
const FORBIDDEN = /[\s\p{Cc}]/u;

function parseHttps(value: string, name: string): URL {
  if (FORBIDDEN.test(value)) {
    throw new CliError(
      "config_error",
      `${name} must not contain whitespace or control characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliError(
      "config_error",
      `${name} must be an absolute https URL.`,
    );
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new CliError(
      "config_error",
      `${name} must be an https URL without credentials.`,
    );
  }
  return parsed;
}

/** A normalized `https:` URL (fragment dropped), or a `config_error`. */
export function httpsUrl(value: string, name: string): string {
  const parsed = parseHttps(value, name);
  parsed.hash = "";
  return parsed.href;
}

/** The origin of an `https:` URL that is nothing but an origin, or a `config_error`. */
export function httpsOrigin(value: string, name: string): string {
  const parsed = parseHttps(value, name);
  if (
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new CliError(
      "config_error",
      `${name} must be an origin such as https://hq.example, with no path.`,
    );
  }
  return parsed.origin;
}
