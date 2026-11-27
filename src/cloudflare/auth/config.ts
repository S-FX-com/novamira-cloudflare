// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Validated configuration of the Entra sign-in path (DESIGN §3, §11).
 *
 * `parseAuthConfig` is a fail-fast gate: it validates every setting, collects
 * *all* problems, and throws one {@link AuthConfigError} that lists them. The
 * error names the setting and the rule, never a value, so a secret pasted into
 * the wrong variable cannot end up in a log or an error page.
 *
 * The Entra endpoints are derived from the tenant GUID and are not
 * configurable: tokens are validated against keys fetched from, and codes are
 * redeemed at, `https://login.microsoftonline.com/{tenant}/...` and nowhere
 * else. (Tests reach a mock IdP only through an injected `fetch`.)
 */

import { AuthConfigError } from "./errors.js";
import { base64Decode, isGuid, type Bytes } from "./encoding.js";

/** The one authority. Never `common`, never `organizations`, never overridable. */
export const ENTRA_AUTHORITY = "https://login.microsoftonline.com";

/** The Microsoft-account (consumer) tenant: never a valid S-FX tenant. */
const MSA_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";
const NIL_GUID = "00000000-0000-0000-0000-000000000000";

export const DEFAULT_ALLOWED_UPN_DOMAINS: readonly string[] = ["s-fx.com"];

export const LOGIN_CALLBACK_PATH = "/auth/callback";
export const MCP_UPSTREAM_CALLBACK_PATH = "/oauth/entra/callback";
export const SIGNED_OUT_PATH = "/auth/signed-out";

/**
 * The environment fields the auth path reads. Structural on purpose, so the
 * Worker's hand-written `Env` is assignable without this module importing it.
 */
export interface AuthEnv {
  readonly PUBLIC_ORIGIN?: string | undefined;
  readonly ENTRA_TENANT_ID?: string | undefined;
  readonly ENTRA_CLIENT_ID?: string | undefined;
  readonly ENTRA_CLIENT_SECRET?: string | undefined;
  readonly ALLOWED_UPN_DOMAINS?: string | undefined;
  readonly ENTRA_REQUIRE_ACCT?: string | undefined;
  readonly ENTRA_REQUIRED_ROLES?: string | undefined;
  readonly ADMIN_OIDS?: string | undefined;
  readonly SESSION_SIGNING_KEY?: string | undefined;
}

export interface EntraEndpoints {
  readonly authorize: string;
  readonly token: string;
  readonly jwks: string;
  readonly endSession: string;
}

export interface AuthConfig {
  /** Canonical origin, e.g. `https://hq.s-fx.com` (no trailing slash). */
  readonly origin: string;
  /** `URL.host` of the origin: what the `Host` header must equal. */
  readonly host: string;
  /** Lower-case tenant GUID. */
  readonly tenantId: string;
  /** Lower-case application (client) GUID: the expected `aud`. */
  readonly clientId: string;
  /** `https://login.microsoftonline.com/{tenantId}/v2.0`: the expected `iss`. */
  readonly issuer: string;
  readonly endpoints: EntraEndpoints;
  /** Dashboard sign-in redirect URI (`{origin}/auth/callback`). */
  readonly loginRedirectUri: string;
  /** MCP upstream redirect URI (`{origin}/oauth/entra/callback`). */
  readonly mcpRedirectUri: string;
  /** Registered post-logout redirect URI (`{origin}/auth/signed-out`). */
  readonly postLogoutRedirectUri: string;
  /** Lower-case domains without `@`; never empty. */
  readonly allowedUpnDomains: readonly string[];
  readonly requireAcct: boolean;
  /** Empty means "no role requirement". */
  readonly requiredRoles: readonly string[];
  /** Lower-case GUIDs; empty disables the admin routes. */
  readonly adminOids: readonly string[];
  /**
   * Secret material. **Non-enumerable** on the config object so that
   * `JSON.stringify`, `Object.keys`, `util.inspect` and `console.log(config)`
   * do not reveal it. Do not spread a config (`{...config}` drops them).
   */
  readonly clientSecret: string;
  readonly sessionKey: Bytes;
}

const DOMAIN_PATTERN =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const ROLE_PATTERN = /^[A-Za-z0-9._:/-]{1,120}$/u;

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

function splitList(value: string): string[] {
  return value
    .split(/[,\s]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function parseOrigin(
  raw: string | undefined,
  problems: string[],
): { origin: string; host: string } | undefined {
  if (raw === undefined || raw.trim() === "") {
    problems.push("PUBLIC_ORIGIN is required (e.g. https://hq.example.com).");
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push("PUBLIC_ORIGIN must be a valid https origin.");
    return undefined;
  }
  if (url.protocol !== "https:") {
    problems.push("PUBLIC_ORIGIN must use https.");
    return undefined;
  }
  if (url.username !== "" || url.password !== "") {
    problems.push("PUBLIC_ORIGIN must not contain credentials.");
    return undefined;
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    problems.push(
      "PUBLIC_ORIGIN must be an origin only: no path, query or fragment.",
    );
    return undefined;
  }
  if (url.origin !== raw) {
    problems.push(
      "PUBLIC_ORIGIN must be written in canonical form: lower-case host, no trailing slash, no default port.",
    );
    return undefined;
  }
  const hostname = url.hostname;
  if (
    hostname.startsWith("[") ||
    /^\d+(?:\.\d+){3}$/u.test(hostname) ||
    !hostname.includes(".")
  ) {
    problems.push(
      "PUBLIC_ORIGIN must be a DNS host name with a registered domain, not an IP address or a single-label name.",
    );
    return undefined;
  }
  return { origin: url.origin, host: url.host };
}

function parseGuid(
  name: string,
  raw: string | undefined,
  problems: string[],
): string | undefined {
  if (raw === undefined || raw.trim() === "") {
    problems.push(`${name} is required.`);
    return undefined;
  }
  if (!isGuid(raw)) {
    problems.push(`${name} must be a GUID.`);
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === NIL_GUID) {
    problems.push(`${name} must not be the nil GUID.`);
    return undefined;
  }
  return lower;
}

function parseBoolean(
  name: string,
  raw: string | undefined,
  fallback: boolean,
  problems: string[],
): boolean {
  if (isBlank(raw)) {
    return fallback;
  }
  switch (raw?.trim().toLowerCase()) {
    case "true":
    case "1":
      return true;
    case "false":
    case "0":
      return false;
    default:
      problems.push(`${name} must be "true" or "false".`);
      return fallback;
  }
}

function hide(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, {
    value,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/**
 * Validate the environment and derive the auth configuration.
 *
 * @throws {AuthConfigError} listing every problem found (never a value).
 */
export function parseAuthConfig(env: AuthEnv): AuthConfig {
  const problems: string[] = [];

  const origin = parseOrigin(env.PUBLIC_ORIGIN, problems);
  const tenantId = parseGuid("ENTRA_TENANT_ID", env.ENTRA_TENANT_ID, problems);
  if (tenantId === MSA_TENANT_ID) {
    problems.push(
      "ENTRA_TENANT_ID must be the organisation's directory (tenant) ID, not the Microsoft-account tenant.",
    );
  }
  const clientId = parseGuid("ENTRA_CLIENT_ID", env.ENTRA_CLIENT_ID, problems);

  // Allowed UPN domains: a deny-only filter, so an empty list would be a
  // silent "allow nothing"/"allow everything" trap. Blank means the default.
  let allowedUpnDomains: string[] = [...DEFAULT_ALLOWED_UPN_DOMAINS];
  if (!isBlank(env.ALLOWED_UPN_DOMAINS)) {
    const parsed: string[] = [];
    for (const entry of splitList(env.ALLOWED_UPN_DOMAINS ?? "")) {
      const domain = entry.replace(/^@/u, "").toLowerCase();
      if (!DOMAIN_PATTERN.test(domain)) {
        problems.push(
          "ALLOWED_UPN_DOMAINS must be a comma-separated list of domain names (e.g. s-fx.com).",
        );
        parsed.length = 0;
        break;
      }
      if (!parsed.includes(domain)) {
        parsed.push(domain);
      }
    }
    if (parsed.length > 0) {
      allowedUpnDomains = parsed;
    }
  }

  const requireAcct = parseBoolean(
    "ENTRA_REQUIRE_ACCT",
    env.ENTRA_REQUIRE_ACCT,
    true,
    problems,
  );

  const requiredRoles: string[] = [];
  if (!isBlank(env.ENTRA_REQUIRED_ROLES)) {
    for (const role of splitList(env.ENTRA_REQUIRED_ROLES ?? "")) {
      if (!ROLE_PATTERN.test(role)) {
        problems.push(
          "ENTRA_REQUIRED_ROLES must be a comma-separated list of app role values (letters, digits, . _ : / -).",
        );
        requiredRoles.length = 0;
        break;
      }
      if (!requiredRoles.includes(role)) {
        requiredRoles.push(role);
      }
    }
  }

  const adminOids: string[] = [];
  if (!isBlank(env.ADMIN_OIDS)) {
    for (const oid of splitList(env.ADMIN_OIDS ?? "")) {
      if (!isGuid(oid)) {
        problems.push("ADMIN_OIDS must be a comma-separated list of GUIDs.");
        adminOids.length = 0;
        break;
      }
      const lower = oid.toLowerCase();
      if (!adminOids.includes(lower)) {
        adminOids.push(lower);
      }
    }
  }

  // Secrets: validated without ever echoing them or their length.
  let sessionKey: Bytes | undefined;
  const rawKey = env.SESSION_SIGNING_KEY;
  if (rawKey === undefined || rawKey === "") {
    problems.push("SESSION_SIGNING_KEY is required (a secret).");
  } else {
    const decoded = base64Decode(rawKey);
    if (decoded === null) {
      problems.push("SESSION_SIGNING_KEY must be base64.");
    } else if (decoded.length < 32) {
      problems.push("SESSION_SIGNING_KEY must decode to at least 32 bytes.");
    } else if (decoded.every((byte) => byte === decoded[0])) {
      problems.push(
        "SESSION_SIGNING_KEY must be random bytes, not a repeated single byte.",
      );
    } else {
      sessionKey = decoded;
    }
  }

  let clientSecret: string | undefined;
  const rawSecret = env.ENTRA_CLIENT_SECRET;
  if (rawSecret === undefined || rawSecret === "") {
    problems.push("ENTRA_CLIENT_SECRET is required (a secret).");
  } else if (rawSecret !== rawSecret.trim()) {
    problems.push(
      "ENTRA_CLIENT_SECRET must not have leading or trailing whitespace (check for a trailing newline when setting the secret).",
    );
  } else {
    clientSecret = rawSecret;
  }

  if (
    problems.length > 0 ||
    origin === undefined ||
    tenantId === undefined ||
    clientId === undefined ||
    sessionKey === undefined ||
    clientSecret === undefined
  ) {
    throw new AuthConfigError(problems);
  }

  const base = `${ENTRA_AUTHORITY}/${tenantId}`;
  const config = {
    origin: origin.origin,
    host: origin.host,
    tenantId,
    clientId,
    issuer: `${base}/v2.0`,
    endpoints: Object.freeze({
      authorize: `${base}/oauth2/v2.0/authorize`,
      token: `${base}/oauth2/v2.0/token`,
      jwks: `${base}/discovery/v2.0/keys`,
      endSession: `${base}/oauth2/v2.0/logout`,
    }),
    loginRedirectUri: `${origin.origin}${LOGIN_CALLBACK_PATH}`,
    mcpRedirectUri: `${origin.origin}${MCP_UPSTREAM_CALLBACK_PATH}`,
    postLogoutRedirectUri: `${origin.origin}${SIGNED_OUT_PATH}`,
    allowedUpnDomains: Object.freeze(allowedUpnDomains),
    requireAcct,
    requiredRoles: Object.freeze(requiredRoles),
    adminOids: Object.freeze(adminOids),
  };
  hide(config, "clientSecret", clientSecret);
  hide(config, "sessionKey", sessionKey);
  return Object.freeze(config) as AuthConfig;
}
