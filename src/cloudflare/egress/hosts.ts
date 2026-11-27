// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The outbound URL policy (DESIGN section 8): which destinations a multi-tenant
 * Worker may be talked into contacting on a member's behalf.
 *
 * Everything here is decided from the **WHATWG-canonical** host, i.e. what
 * `new URL(...).hostname` yields, because that is the host a `fetch` will use.
 * The parser already folds every spelling of an IPv4 address (dotted, decimal
 * integer, hex, octal, short forms, percent-encoded, full-width digits, a
 * trailing dot) into dotted decimal and every IPv6 spelling into a bracketed
 * form, so one check on the canonical host covers them all. The validated URL's
 * own `href` is what gets fetched, so there is no parser differential between
 * the check and the request.
 *
 * What hostname policy cannot do: a public DNS name whose records point at a
 * private address (DNS rebinding). Workers resolve names on Cloudflare's side
 * and expose no resolver to this code, so that class is left to the platform;
 * the wildcard-IP services below are refused because they are the cheap way to
 * name a private address with a "public" name.
 */

import { CliError } from "../../errors.js";
import type { EgressPolicyOptions } from "./types.js";

export const DEFAULT_ALLOWED_PORTS: readonly number[] = Object.freeze([443]);

/** `host === suffix` or `host` ends in `.suffix`. */
const FORBIDDEN_SUFFIXES: readonly string[] = [
  "localhost",
  "local",
  "internal",
  "localdomain",
  // Wildcard-DNS services that turn an address into a "public" host name.
  "nip.io",
  "sslip.io",
  "xip.io",
  "traefik.me",
  "localtest.me",
  "lvh.me",
  "vcap.me",
  // Cloud metadata endpoints that are not under `.internal`.
  "metadata.goog",
  "metadata.tencentyun.com",
  "metadata.platformequinix.com",
];

const IPV4_DOTTED = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Whitespace, control characters and the URL delimiters have no place in a host. */
function hasUnsafeCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || "/?#@\\".includes(character))
      return true;
  }
  return false;
}

/** The canonical host of `host`, or `undefined` when it does not parse. */
function canonicalHostname(host: string): string | undefined {
  const trimmed = host.trim();
  if (trimmed === "" || hasUnsafeCharacter(trimmed)) return undefined;
  // A bare IPv6 literal needs brackets to survive URL parsing; `host:port` then
  // fails to parse, which is the right answer for a value that is not a host.
  const candidate =
    trimmed.includes(":") && !trimmed.startsWith("[")
      ? `[${trimmed}]`
      : trimmed;
  try {
    return new URL(`https://${candidate}/`).hostname;
  } catch {
    return undefined;
  }
}

/** The lower-case host without any trailing dots. */
function bareName(canonical: string): string {
  return canonical.toLowerCase().replace(/\.+$/, "");
}

/** Why `host` may never be contacted, or `undefined` when it may. */
export function forbiddenHostReason(
  host: string,
): "invalid_host" | "ip_literal" | "forbidden_host" | undefined {
  const canonical = canonicalHostname(host);
  if (canonical === undefined) return "invalid_host";
  if (canonical.startsWith("[")) return "ip_literal";
  const name = bareName(canonical);
  if (name === "") return "invalid_host";
  if (IPV4_DOTTED.test(name)) return "ip_literal";
  // A single label (`metadata`, `instance-data`, `intranet`) names a host the
  // resolver would complete from a search domain: never a public host.
  if (!name.includes(".")) return "forbidden_host";
  for (const suffix of FORBIDDEN_SUFFIXES)
    if (name === suffix || name.endsWith(`.${suffix}`)) return "forbidden_host";
  return undefined;
}

/**
 * True for anything a multi-tenant service must never be made to contact: an
 * IPv4 or IPv6 literal in any encoding, `localhost` and the reserved local
 * suffixes, cloud metadata names, single-label names, and anything that does
 * not parse as a host. A trailing dot never changes the answer.
 */
export function isForbiddenHostname(host: string): boolean {
  return forbiddenHostReason(host) !== undefined;
}

/* -------------------------------------------------------------------------- */
/* Allowed-host patterns                                                      */
/* -------------------------------------------------------------------------- */

interface HostPattern {
  readonly wildcard: boolean;
  /** The exact name, or the suffix after `*.`. */
  readonly name: string;
}

function parsePattern(pattern: string): HostPattern {
  const lowered = pattern.trim().toLowerCase();
  const wildcard = lowered.startsWith("*.");
  const name = wildcard ? lowered.slice(2) : lowered;
  // A pattern is a programming error, not user input: fail loudly.
  if (
    name === "" ||
    name.includes("*") ||
    name.endsWith(".") ||
    !/^[a-z0-9.-]+$/.test(name) ||
    (wildcard && !name.includes("."))
  )
    throw new CliError(
      "internal_error",
      "An outbound host pattern is invalid; it must be a host name or *.suffix with at least two labels.",
    );
  return { wildcard, name };
}

function matches(pattern: HostPattern, host: string): boolean {
  return pattern.wildcard
    ? host.endsWith(`.${pattern.name}`)
    : host === pattern.name;
}

/** Validate `patterns` once (throws on a malformed one) and return a matcher. */
export function compileHostPatterns(
  patterns: readonly string[],
): (host: string) => boolean {
  const compiled = patterns.map(parsePattern);
  return (host) => compiled.some((pattern) => matches(pattern, host));
}

/* -------------------------------------------------------------------------- */
/* URL validation                                                             */
/* -------------------------------------------------------------------------- */

export type BlockReason =
  | "invalid_url"
  | "scheme"
  | "userinfo"
  | "invalid_host"
  | "ip_literal"
  | "forbidden_host"
  | "host_not_allowed"
  | "port";

const BLOCK_MESSAGES: Readonly<Record<BlockReason, string>> = {
  invalid_url: "The outbound URL is not a valid URL.",
  scheme: "The outbound URL must use https.",
  userinfo: "The outbound URL must not contain a user name or password.",
  invalid_host: "The outbound URL has no usable host name.",
  ip_literal:
    "The outbound URL must name a host, not an IP address. IP-addressed servers are not supported on this deployment.",
  forbidden_host:
    "The outbound URL names a local, internal or reserved host, which is not allowed.",
  host_not_allowed: "The outbound URL names a host that is not allowed here.",
  port: "The outbound URL uses a port that is not allowed here.",
};

/** The error every refusal throws. It never echoes the raw input. */
export class OutboundUrlError extends CliError {
  readonly reason: BlockReason;
  readonly host: string | undefined;
  readonly port: number | undefined;

  constructor(reason: BlockReason, host?: string, port?: number) {
    super("usage_error", BLOCK_MESSAGES[reason], {
      details: {
        reason,
        ...(host === undefined ? {} : { host: host.slice(0, 253) }),
        ...(port === undefined ? {} : { port }),
      },
    });
    this.name = "OutboundUrlError";
    this.reason = reason;
    this.host = host;
    this.port = port;
  }
}

/** The effective port of an https URL (the parser drops the default). */
export function urlPort(url: URL): number {
  return url.port === "" ? 443 : Number(url.port);
}

/**
 * Validate an outbound URL and return the URL to fetch.
 *
 * https only; a host name is required (no IP literal in any encoding, no
 * `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.localdomain`, cloud
 * metadata name or trailing-dot spelling of any of them); no userinfo; the
 * port must be allowed (default 443); and when `allowedHosts` is given the host
 * must match one entry. The returned URL has trailing host dots removed, and
 * its `href` is the only string that should be handed to `fetch`.
 *
 * @throws OutboundUrlError (a `CliError`, code `usage_error`).
 */
export function validateOutboundUrl(
  input: string | URL,
  options: Pick<EgressPolicyOptions, "allowedHosts" | "allowedPorts"> = {},
): URL {
  let url: URL;
  try {
    url = new URL(typeof input === "string" ? input : input.href);
  } catch {
    throw new OutboundUrlError("invalid_url");
  }
  if (url.protocol !== "https:") throw new OutboundUrlError("scheme");
  if (url.username !== "" || url.password !== "")
    throw new OutboundUrlError("userinfo");

  const reason = forbiddenHostReason(url.hostname);
  const port = urlPort(url);
  if (reason !== undefined)
    throw new OutboundUrlError(
      reason,
      reason === "invalid_host" ? undefined : url.hostname,
      port,
    );

  const host = bareName(url.hostname);
  if (
    options.allowedHosts !== undefined &&
    !compileHostPatterns(options.allowedHosts)(host)
  )
    throw new OutboundUrlError("host_not_allowed", host, port);

  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  if (!allowedPorts.includes(port))
    throw new OutboundUrlError("port", host, port);

  if (url.hostname !== host) url.hostname = host;
  return url;
}
