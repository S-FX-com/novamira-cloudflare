// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker's composition: the dashboard pipeline, the OAuth provider for the
 * MCP endpoint, and the order they run in. `worker.ts` is only the module the
 * platform loads (the Durable Object class re-export, the log sink, the default
 * export); everything testable is here, with the platform bindings injected.
 *
 * ## Layer order (none of it may be reordered; tests pin each step)
 *
 * 1. **Guards, first, for everything** (`handler.guard`: Host 421, then Origin
 *    and Fetch-Site; a broken configuration answers the generic 503). The OAuth
 *    library checks nothing about `Host` (its metadata `issuer` follows the
 *    request), so this runs in front of it.
 * 2. **OAuth / MCP routes** (`/authorize`, `/oauth/*`, `/.well-known/*`,
 *    `/mcp`): `createMcpOAuthFront` is the OUTERMOST layer (Host again,
 *    anonymous rate limits, grant-index reconciliation), then the OAuth
 *    library, which answers `/oauth/token`, the discovery documents and `/mcp`
 *    (bearer token required: no valid token, no `apiHandler`, no Durable
 *    Object) itself, and hands everything else to its `defaultHandler`: our
 *    `/authorize` and `/oauth/entra/callback` handlers, a 404 for
 *    `/oauth/register` (dynamic registration is off), and for any other path
 *    the dashboard pipeline (`fallback`). The responses get the dashboard's
 *    security headers only where they carry none (`finalizeOAuthResponse`), so
 *    the consent page keeps its own `Content-Security-Policy` and
 *    `Referrer-Policy`.
 * 3. **Everything else** is the dashboard pipeline (`createWorkerHandler`): the
 *    sign-in routes, the session gate, the admin kill switch, the assets and the
 *    signed forward to the Workspace.
 *
 * **No loop.** The pipeline's `protocol` seam (the OAuth/MCP routes, should the
 * pipeline ever be called with one) goes to the OAuth front, and the provider's
 * `fallback` into the pipeline refuses a protocol route with a 404, so the two
 * cannot call each other forever.
 *
 * **Per isolate.** The handler (configuration, JWKS cache), the OAuth options,
 * the provider and the front are built once, on the first request that needs
 * them, and live as long as the isolate; a deployed version's `env` never
 * changes. A configuration that does not parse is remembered too: the OAuth
 * routes answer the generic 503 and the problems (names, never values) are
 * logged once.
 *
 * The `/mcp` bridge to the Workspace is `createMcpApiHandler` (inside the
 * options): it builds the `channel: "mcp"` actor from the library-verified token
 * (`oid`, `tid`, `clientId`, `grantId`, scopes, `upn`, `name`) and forwards the
 * signed request.
 */

import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";

import type { Actor as WireActor, FetchLike } from "../auth/index.js";
import type { Clock, RandomBytes } from "../auth/encoding.js";
import type { AssetsFetcher } from "../assets.js";
import type { Env } from "../env.js";
import {
  createMcpOAuthFront,
  createMcpOAuthOptions,
  parseMcpOAuthConfig,
  type McpEnv,
  type McpFetch,
  type McpOAuthEvent,
} from "../mcp/index.js";
import { AuthConfigError } from "../auth/errors.js";
import { McpConfigError } from "../mcp/config.js";
import type { GrantAdmin } from "../mcp/types.js";
import {
  emit,
  errorName,
  noopSink,
  type LogEvent,
  type LogSink,
  type LogValue,
} from "./log.js";
import {
  createWorkerHandler,
  isProtocolRoute,
  type WorkspaceStub,
} from "./pipeline.js";
import {
  finalizeOAuthResponse,
  finalizeResponse,
  newCorrelationId,
  notFoundResponse,
  serverErrorResponse,
  unavailableResponse,
} from "./responses.js";

export interface WorkerEntryOptions {
  /** The one Workspace stub (`idFromName("s-fx")`). */
  readonly workspace: (env: Env) => WorkspaceStub;
  readonly assets: (env: Env) => AssetsFetcher;
  readonly log?: LogSink;
  /** Test seams for the Entra calls and time. */
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly random?: RandomBytes;
}

export interface WorkerEntry {
  /** The Worker's `fetch`: guards, then the OAuth/MCP routes or the dashboard pipeline. */
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  /** The dashboard pipeline alone (guards included), as a plain async function. */
  handleRequest(
    request: Request,
    env: Env,
    ctx?: ExecutionContext,
  ): Promise<Response>;
  /** Host / Origin / Fetch-Site as a ready response (`null` = pass). */
  guard(request: Request, env: Env): Response | null;
  /** Forward an authenticated `/mcp` request with a signed `channel: "mcp"` actor. */
  forwardToWorkspace(
    request: Request,
    env: Env,
    actor: WireActor,
  ): Promise<Response>;
}

/** The paths the OAuth front owns (a prefix or an exact path). */
export function isOAuthRoute(pathname: string): boolean {
  return (
    pathname === "/authorize" ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/oauth/") ||
    pathname.startsWith("/.well-known/")
  );
}

function scalar(value: unknown): LogValue | undefined {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return value;
  }
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value.join(" ");
  }
  return undefined;
}

/**
 * A flat, secret-free log record for an MCP OAuth event. The events are secret
 * free by contract (`test/cloudflare-mcp-no-leak`); only scalar fields and the
 * three named diagnostics are copied, never a nested object wholesale.
 */
export function oauthEventToLog(event: McpOAuthEvent): LogEvent {
  const fields: Record<string, LogValue | undefined> = {};
  for (const [name, value] of Object.entries(event)) {
    if (name === "type" || name === "diagnostics") continue;
    const flat = scalar(value);
    if (flat !== undefined) fields[name] = flat;
  }
  if (event.type === "upstream_denied") {
    fields.oauthError = event.diagnostics.oauthError ?? null;
    fields.aadstsCodes = event.diagnostics.aadstsCodes?.join(",") ?? null;
    fields.correlationId = event.diagnostics.correlationId ?? null;
  }
  return { event: `mcp.${event.type}`, ...fields };
}

interface Composed {
  readonly front: McpFetch;
  readonly oauth: (env: Env) => GrantAdmin;
}

export function createWorkerEntry(options: WorkerEntryOptions): WorkerEntry {
  const sink = options.log ?? noopSink;
  let composed: Composed | "failed" | undefined;

  // The dashboard pipeline. Its protocol seam and its admin routes reach the
  // OAuth composition lazily, because that is built from the handler's parts.
  const handler = createWorkerHandler<Env>({
    workspace: options.workspace,
    assets: options.assets,
    log: sink,
    admin: {
      oauth: (env) => {
        const parts = compose(env);
        if (parts === undefined) throw new Error("oauth_unavailable");
        return parts.oauth(env);
      },
    },
    protocol: (request, env, ctx) => rawOauthFront(request, env, ctx),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.random === undefined ? {} : { random: options.random }),
  });

  /** The pipeline as the provider's `fallback`: it never re-enters the OAuth front. */
  const fallback = (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> =>
    isProtocolRoute(request.method, new URL(request.url).pathname)
      ? Promise.resolve(notFoundResponse())
      : handler(request, env, ctx);

  function compose(env: Env): Composed | undefined {
    if (composed === "failed") return undefined;
    if (composed !== undefined) return composed;
    const parts = handler.parts(env);
    if (parts === undefined) {
      composed = "failed";
      return undefined;
    }
    try {
      const mcp = parseMcpOAuthConfig(env, parts.config.origin);
      const workspace = options.workspace;
      const onEvent = (event: McpOAuthEvent): void => {
        emit(sink, oauthEventToLog(event));
      };
      const providerOptions = createMcpOAuthOptions({
        auth: parts.config,
        mcp,
        jwks: parts.jwks,
        workspace,
        onEvent,
        fallback,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.random === undefined ? {} : { random: options.random }),
      });
      const provider = new OAuthProvider<McpEnv>(providerOptions);
      composed = {
        oauth: (e) => getOAuthApi(providerOptions, e),
        front: createMcpOAuthFront(provider, {
          mcp,
          workspace,
          onEvent,
          oauth: (e) => getOAuthApi(providerOptions, e),
          ...(options.now === undefined ? {} : { now: options.now }),
        }),
      };
      return composed;
    } catch (error) {
      emit(sink, {
        event: "mcp.config_invalid",
        errorName: errorName(error),
        problems:
          error instanceof McpConfigError || error instanceof AuthConfigError
            ? error.problems.join(" | ")
            : null,
      });
      composed = "failed";
      return undefined;
    }
  }

  async function rawOauthFront(
    request: Request,
    env: Env,
    ctx: unknown,
  ): Promise<Response> {
    const parts = compose(env);
    if (parts === undefined) return unavailableResponse(false);
    return parts.front(request, env, ctx as ExecutionContext);
  }

  async function oauthFront(
    request: Request,
    env: Env,
    ctx: unknown,
  ): Promise<Response> {
    return finalizeOAuthResponse(await rawOauthFront(request, env, ctx));
  }

  return {
    async fetch(request, env, ctx) {
      try {
        const blocked = handler.guard(request, env);
        if (blocked !== null) return blocked;
        if (isOAuthRoute(new URL(request.url).pathname)) {
          return await oauthFront(request, env, ctx);
        }
        return await handler(request, env, ctx);
      } catch (error) {
        const correlationId = newCorrelationId();
        emit(sink, {
          event: "worker.error",
          correlationId,
          errorName: errorName(error),
          method: request.method,
        });
        return finalizeResponse(serverErrorResponse(correlationId, false));
      }
    },

    handleRequest: (request, env, ctx) => handler(request, env, ctx),

    guard: (request, env) => handler.guard(request, env),

    async forwardToWorkspace(request, env, actor) {
      return options
        .workspace(env)
        .fetch(await handler.workspaceRequest(request, env, actor));
    },
  };
}
