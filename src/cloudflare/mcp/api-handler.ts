// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The library's `apiHandler` for `/mcp`: the bridge from a library-verified
 * bearer token to the signed actor the Workspace Durable Object trusts.
 *
 * By the time this runs the library has already established that the token is
 * one it issued, unexpired, unrevoked and **bound to this resource**
 * (`https://<host>/mcp`). This handler then:
 *
 * 1. applies the MCP `Origin` allow-list (DNS-rebinding protection, `403`);
 * 2. builds the `Actor` (`channel: "mcp"`) from the verified token. Identity
 *    (`oid`, `tid`, display names) and the grant id come from the access
 *    token's props; the **scopes and the client id come from `ctx.auth`** (the
 *    verified token), never from props, because a token request may narrow a
 *    grant's scope and the library's own `ctx.auth` is what reflects that;
 * 3. strips every credential-bearing header (`Authorization`, `Cookie`,
 *    `Proxy-Authorization`) and every client-supplied `x-hq-*` header, signs the
 *    actor (`headersForActor`) and forwards the request to the Durable Object.
 *
 * The Durable Object verifies the signature and its 60-second freshness before
 * it trusts anything, then runs the `McpHandlerPort`; the MCP handler never
 * sees a bearer token.
 */

import { defaultClock, type Clock } from "../auth/encoding.js";
import type { AuthConfig } from "../auth/config.js";
import {
  headersForActor,
  normalizeActor,
  type Actor,
} from "../auth/session.js";
import { normalizeHqScopes } from "../../mcp/scopes.js";
import type { McpOAuthConfig } from "./config.js";
import { parseAccessTokenProps } from "./props.js";
import type { McpEnv, WorkspaceResolver } from "./types.js";

export interface McpApiDependencies {
  readonly auth: AuthConfig;
  readonly mcp: McpOAuthConfig;
  readonly workspace: WorkspaceResolver;
  readonly now?: Clock;
}

/** The slice of the library's per-request context this handler reads. */
interface VerifiedContext {
  readonly props?: unknown;
  readonly auth?: unknown;
}

interface VerifiedToken {
  readonly scope: readonly string[];
  readonly clientId: string;
  readonly userId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verifiedToken(value: unknown): VerifiedToken | null {
  if (!isRecord(value)) {
    return null;
  }
  const { scope, clientId, userId } = value;
  if (
    !Array.isArray(scope) ||
    typeof clientId !== "string" ||
    typeof userId !== "string"
  ) {
    return null;
  }
  return {
    scope: scope.filter((entry): entry is string => typeof entry === "string"),
    clientId,
    userId,
  };
}

/** Headers that must never reach the Durable Object. */
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];

function problem(
  status: number,
  error: string,
  description: string,
  extra?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({ error, error_description: description }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...extra,
      },
    },
  );
}

/**
 * The `Origin` rule shared by the Worker and the MCP handler: no `Origin`
 * (a non-browser client) passes; a present one must be an exact allowed origin.
 */
export function originAllowed(
  request: Request,
  allowedOrigins: readonly string[],
): boolean {
  const origin = request.headers.get("origin");
  return (
    origin === null || allowedOrigins.includes(origin.trim().toLowerCase())
  );
}

export function createMcpApiHandler(deps: McpApiDependencies): {
  fetch(request: Request, env: McpEnv, ctx: VerifiedContext): Promise<Response>;
} {
  const clock = deps.now ?? defaultClock;
  return {
    async fetch(request, env, ctx) {
      if (!originAllowed(request, deps.mcp.allowedOrigins)) {
        return problem(
          403,
          "forbidden",
          "The Origin of this request is not allowed.",
        );
      }
      const token = verifiedToken(ctx.auth);
      const props = parseAccessTokenProps(ctx.props);
      // Fail closed. The library guarantees these; a mismatch is a wiring bug
      // or a token minted by something other than this server's callback.
      if (token === null || props?.oid !== token.userId) {
        return problem(
          401,
          "invalid_token",
          "The access token cannot be used here.",
          {
            "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${deps.mcp.protectedResourceMetadataUrl}"`,
          },
        );
      }
      const actor: Actor = {
        channel: "mcp",
        oid: props.oid,
        tid: props.tid,
        ...(props.upn === undefined ? {} : { upn: props.upn }),
        ...(props.name === undefined ? {} : { name: props.name }),
        clientId: token.clientId,
        grantId: props.grantId,
        scopes: normalizeHqScopes(token.scope),
      };
      // `actorHeaders` would throw on a malformed actor (for example a client
      // id longer than the signed actor allows): refuse instead.
      if (normalizeActor(actor) === null) {
        return problem(
          401,
          "invalid_token",
          "The access token cannot be used here.",
          {
            "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${deps.mcp.protectedResourceMetadataUrl}"`,
          },
        );
      }

      const inbound = new Headers(request.headers);
      for (const name of CREDENTIAL_HEADERS) {
        inbound.delete(name);
      }
      const headers = await headersForActor(
        inbound,
        actor,
        clock(),
        deps.auth.sessionKey,
      );
      return deps.workspace(env).fetch(new Request(request, { headers }));
    },
  };
}
