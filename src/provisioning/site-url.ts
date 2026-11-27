// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one site-URL normalizer, ported from Go's `normalizeSiteURL` and
 * `normalizedSiteHost` in `internal/cli/hosting_novamira.go` — and made
 * considerably stricter on the way over.
 *
 * A URL leaves this module in three roles at once: it is the address HQ prints
 * in the `novamira auth login <url>` handoff, the base the compatibility
 * document is fetched from, and (through its bare host) the value written to
 * the site's `novamira_ai_abilities_domain` option. Getting it wrong therefore
 * does not produce a warning; it produces a command the operator pastes that
 * fails, or a domain lock that silently does not match.
 *
 * Go's normalizer accepted a query string, accepted userinfo, and never
 * compared the scheme against the loopback exception — all three of which
 * `novamira auth login` rejects. So the algorithm keeps Go's one genuine
 * convenience (a bare `example.com` is read as `https://example.com`) and
 * adopts the site CLI's strictness for everything else.
 *
 * **Hosted policy (DESIGN section 8).** HQ now runs as a multi-user service, and
 * the site URL is a destination its servers will contact. There is therefore no
 * plain-HTTP exception any more: no loopback http, no opt-in environment
 * variable. Only an https URL naming a public host is accepted; an IP address
 * (in any encoding), `localhost`, `.local`, `.internal` and the other reserved
 * names are refused, as is any port but 443, because those are exactly the
 * destinations the egress layer will not reach. There is no environment
 * argument any more; a deprecated three-argument overload remains only so the
 * callers that still pass `{}` compile, and it ignores that argument.
 *
 * Every rejection is `usage_error`. No rejection ever echoes the raw value: a
 * rejected URL may carry userinfo, and `details.url` is printed on stdout in
 * `--json` mode.
 */

import { CliError } from "../errors.js";
import { forbiddenHostReason, urlPort } from "../cloudflare/egress/hosts.js";

export interface NormalizedSite {
  /** `https://example.com` or `https://example.com/blog`. No trailing slash. */
  readonly siteUrl: string;
  /** `https://example.com`. */
  readonly origin: string;
  /** Bare hostname: port-stripped. */
  readonly host: string;
  /** Always `false`: plain HTTP is never accepted. Kept for existing callers. */
  readonly insecure: boolean;
}

/**
 * The environment record the desktop build read an opt-in from. It has no
 * effect and only types the legacy three-argument overload. (Not tagged
 * `@deprecated`: that would fail lint at every caller that still passes `{}`.)
 */
export interface InsecureHttpEnvironment {
  readonly NOVAMIRA_HQ_ALLOW_INSECURE_HTTP?: string | undefined;
}

/** Where the raw value came from; only used for the diagnostic. */
export type SiteUrlSource =
  "--url" | "wp option get home" | "provider primary domain";

/** `scheme://` followed by anything up to the `@` that ends the userinfo. */
const USERINFO = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@/;

/**
 * The form of a URL a diagnostic may print. `https://admin:hunter2@example.com`
 * is a credential, and this module's own rejection of it would otherwise echo
 * it through internal error handling before the output layer can redact it.
 * Userinfo is replaced before the value ever reaches a `CliError`, and no
 * caller of {@link invalid} is given the raw string to pass.
 */
function safeUrl(value: string): string {
  return value.replace(USERINFO, "$1[REDACTED]@");
}

/** `url` is the {@link safeUrl} form, never the operator's raw string. */
function invalid(
  message: string,
  url: string,
  source: SiteUrlSource,
): CliError {
  return new CliError("usage_error", message, {
    details: { flag: "--url", source, url },
  });
}

/**
 * Normalize a site URL to the exact form the site CLI accepts, and to the bare
 * host written to `novamira_ai_abilities_domain`.
 */
export function normalizeSiteUrl(
  raw: string,
  source: SiteUrlSource,
): NormalizedSite;
/**
 * Legacy form: the environment argument is ignored, because nothing in it can
 * relax the policy any more. Pass `(raw, source)`.
 */
export function normalizeSiteUrl(
  raw: string,
  environment: InsecureHttpEnvironment,
  source: SiteUrlSource,
): NormalizedSite;
export function normalizeSiteUrl(
  raw: string,
  second: InsecureHttpEnvironment | SiteUrlSource,
  third?: SiteUrlSource,
): NormalizedSite {
  const source: SiteUrlSource =
    typeof second === "string" ? second : (third ?? "--url");
  const trimmed = raw.trim();
  if (trimmed === "")
    throw invalid("The WordPress site URL is empty.", "", source);

  // Go's convenience, kept: `--url example.com` still means HTTPS.
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  // Everything below reports `printable`, never `raw` or `trimmed`: the
  // scheme-prefixed form is what HQ actually tried to parse, and it is the form
  // whose userinfo has been removed.
  const printable = safeUrl(candidate);

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw invalid(
      `The WordPress site URL ${printable} is not a valid URL.`,
      printable,
      source,
    );
  }

  if (url.protocol !== "https:")
    throw invalid(
      `The WordPress site URL ${printable} must use https. Plain HTTP is not supported.`,
      printable,
      source,
    );

  if (url.hostname === "")
    throw invalid(
      `The WordPress site URL ${printable} has no host.`,
      printable,
      source,
    );

  // Userinfo in a handoff URL is a credential in an argv the operator pastes,
  // so neither the message nor `details.url` may repeat it back.
  if (url.username !== "" || url.password !== "")
    throw invalid(
      "The WordPress site URL must not contain a username or password.",
      printable,
      source,
    );

  const forbidden = forbiddenHostReason(url.hostname);
  if (forbidden !== undefined)
    throw invalid(
      forbidden === "ip_literal"
        ? `The WordPress site URL ${printable} names an IP address. Use the site's host name: this service cannot reach IP-addressed sites.`
        : `The WordPress site URL ${printable} names a local, internal or reserved host. Use the site's public host name.`,
      printable,
      source,
    );

  if (urlPort(url) !== 443)
    throw invalid(
      `The WordPress site URL ${printable} uses a non-standard port. Only the default HTTPS port is supported.`,
      printable,
      source,
    );

  if (url.search !== "" || url.hash !== "")
    throw invalid(
      "The WordPress site URL must not contain a query string or a fragment.",
      printable,
      source,
    );

  const pathname = url.pathname.replace(/\/{2,}/g, "/").replace(/\/$/, "");
  const path = pathname === "" ? "/" : pathname;
  // `example.com.` is the same host; the handoff and the stored domain use the
  // plain spelling.
  const host = url.hostname.replace(/\.+$/, "");
  if (url.hostname !== host) url.hostname = host;

  return {
    siteUrl: path === "/" ? url.origin : `${url.origin}${path}`,
    origin: url.origin,
    host,
    insecure: false,
  };
}
