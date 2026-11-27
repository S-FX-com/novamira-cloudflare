// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Configuration of the MCP OAuth authorization server: the constants that fix
 * its URLs and lifetimes, and the parse of its two optional settings.
 *
 * The URLs derive from the same canonical public origin the dashboard uses
 * (`AuthConfig.origin`), so the issuer, the resource and the redirect URIs can
 * never disagree with the Host guard.
 */

/** The MCP endpoint, the OAuth resource and the library's `apiRoute`. */
export const MCP_RESOURCE_PATH = "/mcp";
export const OAUTH_AUTHORIZE_PATH = "/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
/** Dynamic client registration lives here when (and only if) an operator enables it. */
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const PROTECTED_RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource/mcp";
export const AUTHORIZATION_SERVER_METADATA_PATH =
  "/.well-known/oauth-authorization-server";

/** Access tokens are short: a revoked or offboarded user loses reads within this. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
/**
 * The absolute age of a grant: 30 days after the human consented, however
 * often it was refreshed. The library's `refreshTokenTTL` enforces it, and the
 * token-exchange callback re-checks it against the authorisation time kept in
 * the grant's encrypted props. `refreshTokenIdleTTL` is deliberately not used.
 */
export const GRANT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** The most a client-ID (a URL) may be: the signed actor refuses longer values. */
export const MAX_CLIENT_ID_CHARS = 256;

export interface McpOAuthConfig {
  /** Canonical public origin, no trailing slash. Also the OAuth issuer. */
  readonly origin: string;
  readonly issuer: string;
  /** The resource indicator and token audience: `{origin}/mcp`. */
  readonly resource: string;
  readonly protectedResourceMetadataUrl: string;
  /** Exact origins accepted in the `Origin` header of `/mcp` (always includes `origin`). */
  readonly allowedOrigins: readonly string[];
  /** Exact lower-case host names of trusted client-ID-metadata clients; empty = any public host. */
  readonly trustedClientHosts: readonly string[];
}

export interface McpOAuthEnv {
  readonly MCP_ALLOWED_ORIGINS?: string | undefined;
  readonly MCP_TRUSTED_CLIENT_HOSTS?: string | undefined;
}

export class McpConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      `Invalid MCP configuration (${String(problems.length)} problem${
        problems.length === 1 ? "" : "s"
      }):\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
    this.name = "McpConfigError";
    this.problems = Object.freeze([...problems]);
  }
}

const HOST_PATTERN =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

function splitList(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[,\s]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
  );
}

/**
 * Parse the optional MCP settings against the (already validated) public
 * origin. The error lists every problem and never a value.
 *
 * @throws {McpConfigError}
 */
export function parseMcpOAuthConfig(
  env: McpOAuthEnv,
  publicOrigin: string,
): McpOAuthConfig {
  const problems: string[] = [];
  const origins: string[] = [publicOrigin];
  for (const entry of splitList(env.MCP_ALLOWED_ORIGINS)) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      problems.push(
        "MCP_ALLOWED_ORIGINS must list origins such as https://example.com.",
      );
      break;
    }
    const secure = url.protocol === "https:";
    const loopback = url.protocol === "http:" && isLoopbackHost(url.hostname);
    if (url.origin !== entry || entry === "null" || !(secure || loopback)) {
      problems.push(
        "MCP_ALLOWED_ORIGINS entries must be canonical origins: https, or http on localhost; no path, no trailing slash.",
      );
      break;
    }
    if (!origins.includes(entry)) {
      origins.push(entry);
    }
  }

  const hosts: string[] = [];
  for (const entry of splitList(env.MCP_TRUSTED_CLIENT_HOSTS)) {
    const host = entry.toLowerCase();
    if (!HOST_PATTERN.test(host)) {
      problems.push(
        "MCP_TRUSTED_CLIENT_HOSTS must list DNS host names such as claude.ai (no scheme, no port, no wildcard).",
      );
      break;
    }
    if (!hosts.includes(host)) {
      hosts.push(host);
    }
  }

  if (problems.length > 0) {
    throw new McpConfigError(problems);
  }
  const origin = publicOrigin.replace(/\/+$/u, "");
  return Object.freeze({
    origin,
    issuer: origin,
    resource: `${origin}${MCP_RESOURCE_PATH}`,
    protectedResourceMetadataUrl: `${origin}${PROTECTED_RESOURCE_METADATA_PATH}`,
    allowedOrigins: Object.freeze(origins),
    trustedClientHosts: Object.freeze(hosts),
  });
}
