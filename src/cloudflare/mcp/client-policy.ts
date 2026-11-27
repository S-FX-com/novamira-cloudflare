// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A conservative pre-check of the `client_id` of an anonymous authorization
 * request, applied before the OAuth library sees it.
 *
 * Why: with client-ID metadata documents (CIMD) the `client_id` is a URL, and
 * the library **fetches it** from the Worker on an anonymous request. The
 * library validates the URL's shape (https, a path, no userinfo, no dot
 * segments) and `global_fetch_strictly_public` keeps the fetch off private
 * networks, but neither narrows *which* public hosts an anonymous caller can make
 * this Worker contact. This pre-check shrinks that surface: https only, a real
 * DNS name (no IP literal, no single label, no reserved suffix), the default
 * port, a bounded length (the signed actor refuses a longer client id), and,
 * when `MCP_TRUSTED_CLIENT_HOSTS` is set, an exact host allow-list.
 *
 * It is a pre-check, not the egress guard. It does not cover the metadata
 * fetch the library makes at the token endpoint (reachable anonymously with a
 * URL `client_id`; rate-limited by `front.ts`), the redirects a metadata host
 * answers with (the library uses `fetch`'s default `redirect: "follow"`; the
 * destination is still subject to `global_fetch_strictly_public`), or DNS that
 * resolves a public name to a private address (also that flag's job). See the
 * module doc of `options.ts` for the residual risk and the post-deploy check.
 */

import { MAX_CLIENT_ID_CHARS } from "./config.js";

export type ClientIdVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "missing"
        | "repeated"
        | "too_long"
        | "malformed"
        | "not_https"
        | "bad_host"
        | "has_port"
        | "has_userinfo"
        | "host_not_trusted";
    };

const HOST_PATTERN =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const RESERVED_SUFFIXES: readonly string[] = [
  ".local",
  ".localhost",
  ".localdomain",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".arpa",
  ".onion",
  ".invalid",
  ".test",
  ".example",
];
/** A value with a URL scheme: `scheme:` followed by anything. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
/** The shape of a non-URL client id (a pre-registered one). */
const PLAIN_CLIENT_ID = /^[A-Za-z0-9._~-]{1,128}$/u;

export interface ClientIdPolicy {
  readonly trustedClientHosts: readonly string[];
}

/**
 * Check the `client_id` query parameter(s) of an authorization request.
 * `values` is `searchParams.getAll("client_id")`.
 */
export function checkClientId(
  values: readonly string[],
  policy: ClientIdPolicy,
): ClientIdVerdict {
  if (values.length === 0) {
    return { ok: false, reason: "missing" };
  }
  if (values.length > 1) {
    return { ok: false, reason: "repeated" };
  }
  const clientId = values[0] ?? "";
  if (clientId === "") {
    return { ok: false, reason: "missing" };
  }
  if (clientId.length > MAX_CLIENT_ID_CHARS) {
    return { ok: false, reason: "too_long" };
  }
  if (!SCHEME.test(clientId)) {
    return PLAIN_CLIENT_ID.test(clientId)
      ? { ok: true }
      : { ok: false, reason: "malformed" };
  }
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "not_https" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "has_userinfo" };
  }
  if (url.port !== "") {
    return { ok: false, reason: "has_port" };
  }
  const host = url.hostname.toLowerCase();
  if (
    !HOST_PATTERN.test(host) ||
    RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return { ok: false, reason: "bad_host" };
  }
  if (
    policy.trustedClientHosts.length > 0 &&
    !policy.trustedClientHosts.includes(host)
  ) {
    return { ok: false, reason: "host_not_trusted" };
  }
  return { ok: true };
}
