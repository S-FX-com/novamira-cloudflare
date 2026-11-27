// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker's request pipeline (DESIGN §2, §3).
 *
 * Everything is framework-free and dependency-injected so that it runs under
 * `node --test` against a fake Durable Object namespace and the mock Entra
 * (`createPipeline`), and in workerd through the per-isolate wrapper
 * (`createWorkerHandler`, composed in `src/cloudflare/worker.ts`).
 *
 * **Order of operations** for every request, none of which may be reordered:
 *
 * 1. `runGuards` (Host 421, then Origin / Fetch-Site): *first*, in front of
 *    every route and in front of the OAuth provider the integrator wraps this
 *    pipeline with (the library does not check `Host`).
 *    The one relaxation (`guardsFor`): a plain HTML form POST to one of the
 *    three form-post routes (`POST /auth/logout`, the two admin forms) from this
 *    same origin carries `Origin: null` whenever the page it was served on has
 *    `Referrer-Policy: no-referrer` (Fetch spec, "append a request Origin
 *    header"), which every page of this service has. Those, and only those,
 *    are accepted when the browser says `Sec-Fetch-Site: same-origin` and
 *    `Sec-Fetch-Mode: navigate`; the CSRF token still applies.
 * 2. The sign-in routes: `GET /auth/login`, `GET /auth/callback`,
 *    `GET /auth/signed-out` (the three anonymous ones, no Durable Object
 *    access) and `POST /auth/logout`. Logout verifies the session cookie's MAC
 *    and the session's CSRF token itself; with no valid cookie it ends nothing
 *    and sends the browser to the local signed-out page, so it cannot be used to
 *    sign anyone out of Microsoft.
 * 3. The reserved OAuth/MCP routes (`/.well-known/*`, `/oauth/*`,
 *    `/authorize`, `/mcp`): handed to the optional `protocol` seam; 404 until
 *    the MCP composition supplies one. **This is the one place the integrator
 *    adds them.**
 * 4. Everything else needs a session cookie whose MAC verifies, checked
 *    statelessly, so anonymous or forged traffic never wakes the Durable Object.
 *    No cookie: a navigation is redirected to `/auth/login?returnTo=`, anything
 *    else (fetch, SSE, Datastar) gets a `401` JSON, never a redirect body.
 * 5. Mutating `/_dashboard/*` requests must carry the session's CSRF token (a
 *    prefilter; the dashboard application checks it again).
 * 6. `/assets/*` is served here from the `ASSETS` binding (`assets.ts`).
 * 7. Anything else is forwarded to the Workspace Durable Object with the
 *    signed actor headers: every inbound `x-hq-*` header is stripped first, and
 *    `Cookie` and `Authorization` are never forwarded. The Durable Object's
 *    answer streams back unbuffered (SSE) and the request's cancellation
 *    follows the body stream.
 * 8. `finalizeResponse` runs on EVERY response (redirects, errors, assets, SSE):
 *    the security headers are set, any `x-hq-*` header is removed.
 *
 * **Failure hygiene.** An unexpected exception becomes a generic `500` with a
 * correlation id and *nothing* from the callee: no message, no stack, no header.
 * The class name of the error and the correlation id go to the injected log
 * sink, never to the client.
 */

import {
  AuthConfigError,
  AuthDenied,
  beginLogin,
  completeLogin,
  createJwksCache,
  logout,
  newSessionId,
  parseAuthConfig,
  parseReturnTo,
  sessionClearCookie,
  sessionIdFromCookieHeader,
  signedOutPage,
  verifyCsrf,
  CSRF_HEADER,
  headersForActor,
  type AuthConfig,
  type AuthEnv,
  type AuthEvent,
  type AuthRouteDeps,
  type Actor as WireActor,
  type FetchLike,
  type JwksProvider,
} from "../auth/index.js";
import { errorPage } from "../auth/pages.js";
import { SESSION_COOKIE } from "../auth/cookies.js";
import { isLoginHint } from "../auth/entra.js";
import {
  defaultClock,
  defaultRandomBytes,
  type Bytes,
  type Clock,
  type RandomBytes,
} from "../auth/encoding.js";
import {
  ASSET_PREFIX,
  createAssetServer,
  type AssetsFetcher,
} from "../assets.js";
import {
  guardFailureResponse,
  isAnonymousRoute,
  isDashboardPath,
  runGuards,
  type GuardFailure,
  type GuardRequest,
} from "../http/guards.js";
import type { GrantAdmin } from "../mcp/types.js";
import type { WorkspaceRpc } from "../workspace-port.js";
import {
  ADMIN_FORM_PATHS,
  handleAdmin,
  type AdminSessionRpc,
} from "./admin.js";
import {
  AUTH_VERDICT_HEADER,
  LOGIN_HINT_HEADER,
  parseVerdict,
} from "./internal.js";
import {
  emit,
  errorName,
  noopSink,
  type LogEvent,
  type LogSink,
} from "./log.js";
import {
  finalizeOAuthResponse,
  finalizeResponse,
  jsonError,
  newCorrelationId,
  notFoundResponse,
  redirectResponse,
  serverErrorResponse,
  unavailableResponse,
} from "./responses.js";

/** What the Worker holds: the session/grant RPC, the admin session lookup and `fetch`. */
export interface WorkspaceStub extends WorkspaceRpc, AdminSessionRpc {
  fetch(request: Request): Promise<Response>;
}

/**
 * The seam for the OAuth/MCP composition: receives the reserved protocol
 * routes after the guards. `context` is whatever the Worker entry passed to the
 * pipeline (the Workers `env` and `ctx`).
 */
export type ProtocolHandler = (
  request: Request,
  context: unknown,
) => Promise<Response>;

export interface PipelineDeps {
  readonly config: AuthConfig;
  /** One cache per isolate: see `createWorkerHandler`. */
  readonly jwks: JwksProvider;
  readonly workspace: () => WorkspaceStub;
  readonly assets: AssetsFetcher;
  readonly protocol?: ProtocolHandler;
  /**
   * The administrator's kill-switch routes. Called for a request that has a
   * session cookie whose MAC verified; `null` means "not an admin request for
   * this caller": the pipeline then carries on as for any other path.
   */
  readonly admin?: (
    request: Request,
    pathname: string,
    sid: string,
  ) => Promise<Response | null>;
  /** Outbound fetch for the Entra calls (tests inject a mock; defaults to `fetch`). */
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly random?: RandomBytes;
  readonly log?: LogSink;
}

export type Pipeline = (
  request: Request,
  context?: unknown,
) => Promise<Response>;

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const SIGN_IN_PATHS: ReadonlySet<string> = new Set([
  "/auth/login",
  "/auth/callback",
  "/auth/signed-out",
]);

/** The path part of the MCP endpoint; the Durable Object also routes on it. */
function isMcpPath(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/mcp/");
}

/**
 * The reserved OAuth/MCP routes: the anonymous protocol routes of DESIGN §3
 * (derived from `ANONYMOUS_ROUTES`, so the two cannot drift) and the MCP
 * endpoint itself.
 */
export function isProtocolRoute(method: string, pathname: string): boolean {
  return (
    (isAnonymousRoute(method, pathname) && !SIGN_IN_PATHS.has(pathname)) ||
    isMcpPath(pathname)
  );
}

/**
 * Is this a top-level page load (as opposed to a fetch, an SSE stream or a
 * subresource)? Only those are redirected to sign in; everything else must see
 * a status code it can act on.
 */
export function isNavigation(request: Request, url: URL): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  if (isDashboardPath(url.pathname) || url.pathname.startsWith(ASSET_PREFIX)) {
    return false;
  }
  if (request.headers.get("datastar-request") !== null) {
    return false;
  }
  const mode = request.headers.get("sec-fetch-mode");
  if (mode !== null) {
    const dest = request.headers.get("sec-fetch-dest");
    return mode === "navigate" && (dest === null || dest === "document");
  }
  return (request.headers.get("accept") ?? "").includes("text/html");
}

function authEventToLog(event: AuthEvent): LogEvent {
  switch (event.type) {
    case "login_started":
      return { event: "auth.login_started", silent: event.silent };
    case "login_succeeded":
      return {
        event: "auth.login_succeeded",
        principal: event.principalKey,
        silent: event.silent,
      };
    case "login_denied":
      return {
        event: "auth.login_denied",
        code: event.code,
        reason: event.reason,
        oauthError: event.diagnostics.oauthError ?? null,
        aadstsCodes: event.diagnostics.aadstsCodes?.join(",") ?? null,
        correlationId: event.diagnostics.correlationId ?? null,
        errorName: event.errorName ?? null,
      };
    case "silent_reauth_ended":
      return { event: "auth.silent_reauth_ended", cause: event.cause };
    case "logout":
      return { event: "auth.logout", hadSession: event.hadSession };
    case "session_destroy_failed":
      return {
        event: "auth.session_destroy_failed",
        errorName: event.errorName,
      };
  }
}

/**
 * The guards of {@link runGuards}, with the one documented relaxation: a
 * same-origin HTML form post to a form-post route arrives with `Origin: null`
 * (see the module comment) and is judged as if it carried no `Origin`. Anything
 * else with an `Origin` of `null`, and every cross-site request, is still
 * refused.
 */
export function guardsFor(
  request: GuardRequest,
  publicOrigin: string,
): GuardFailure | null {
  let pathname = "";
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return runGuards(request, publicOrigin);
  }
  const formPost =
    request.method === "POST" &&
    (pathname === "/auth/logout" || ADMIN_FORM_PATHS.includes(pathname)) &&
    request.headers.get("origin") === "null" &&
    request.headers.get("sec-fetch-site") === "same-origin" &&
    request.headers.get("sec-fetch-mode") === "navigate";
  if (!formPost) return runGuards(request, publicOrigin);
  return runGuards(
    {
      url: request.url,
      method: request.method,
      headers: {
        get: (name) =>
          name.toLowerCase() === "origin" ? null : request.headers.get(name),
      },
    },
    publicOrigin,
  );
}

/**
 * The request to hand to the Workspace stub: every inbound `x-hq-*` header
 * stripped, `Cookie` and `Authorization` never forwarded, the signed actor
 * headers added. The session path uses it, and so does the MCP composition for
 * the library-authenticated `/mcp` traffic (actor `channel: "mcp"`).
 */
export async function workspaceRequest(
  request: Request,
  actor: WireActor,
  key: Bytes,
  now: number,
): Promise<Request> {
  const inbound = new Headers(request.headers);
  // `headersForActor` strips x-hq-*; the credentials are ours to drop.
  inbound.delete("cookie");
  inbound.delete("authorization");
  const headers = await headersForActor(inbound, actor, now, key);
  return new Request(request, { headers });
}

export function createPipeline(deps: PipelineDeps): Pipeline {
  const { config } = deps;
  const now = deps.now ?? defaultClock;
  const random = deps.random ?? defaultRandomBytes;
  const sink = deps.log ?? noopSink;

  const authDeps: AuthRouteDeps = {
    config,
    jwks: deps.jwks,
    now,
    random,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    onEvent: (event) => {
      emit(sink, authEventToLog(event));
    },
    async createSession(principal, context) {
      const result = await deps.workspace().createSession({
        sid: newSessionId(random),
        identity: {
          tid: principal.tid,
          oid: principal.oid,
          ...(principal.upn === null ? {} : { upn: principal.upn }),
          ...(principal.name === null ? {} : { name: principal.name }),
          ...(principal.loginHint === null
            ? {}
            : { loginHint: principal.loginHint }),
          roles: [...principal.roles],
        },
        silent: context.silent,
        ...(context.previousSid === null
          ? {}
          : { previousSid: context.previousSid }),
      });
      if (!result.ok) {
        throw new AuthDenied("principal_disabled", "principal_disabled");
      }
      return { sid: result.sid, expiresAt: result.expiresAt };
    },
    async destroySession(sid) {
      return deps.workspace().destroySession(sid);
    },
  };

  /** Responses that came from the OAuth/MCP composition (see `dispatch`). */
  const oauthAnswers = new WeakSet<Response>();

  const serveAsset = createAssetServer({
    fetcher: deps.assets,
    origin: config.origin,
    onError: (kind) => {
      emit(sink, { event: "assets.error", kind });
    },
  });

  function loginLocation(
    url: URL,
    silent: boolean,
    hint: string | null,
  ): string {
    const params = new URLSearchParams();
    if (silent) {
      params.set("silent", "1");
    }
    const returnTo = parseReturnTo(`${url.pathname}${url.search}`);
    if (returnTo !== null) {
      params.set("returnTo", returnTo);
    }
    if (silent && hint !== null && isLoginHint(hint)) {
      params.set("login_hint", hint);
    }
    const query = params.toString();
    return `${config.origin}/auth/login${query === "" ? "" : `?${query}`}`;
  }

  function unauthenticated(request: Request, url: URL): Response {
    const stale = (request.headers.get("cookie") ?? "").includes(SESSION_COOKIE)
      ? [sessionClearCookie()]
      : [];
    if (isNavigation(request, url)) {
      return redirectResponse(loginLocation(url, false, null), 302, stale);
    }
    return jsonError(401, "unauthenticated", "Sign in required.", {
      headers: stale.length === 0 ? {} : { "Set-Cookie": stale[0] ?? "" },
    });
  }

  /** Translate the Durable Object's refusal of a session into what the browser sees. */
  function sessionRefusal(
    request: Request,
    url: URL,
    upstream: Response,
  ): Response | null {
    const verdict = parseVerdict(upstream.headers.get(AUTH_VERDICT_HEADER));
    if (verdict === null) {
      return null;
    }
    const hint = upstream.headers.get(LOGIN_HINT_HEADER);
    void upstream.body?.cancel().catch(() => undefined);
    const navigation = isNavigation(request, url);
    const clear = sessionClearCookie();
    switch (verdict) {
      case "reauthentication_required":
        // The cookie stays: the silent round trip extends this very session.
        return navigation
          ? redirectResponse(loginLocation(url, true, hint), 302)
          : jsonError(
              401,
              "reauthentication_required",
              "Your sign-in needs to be re-validated. Reload the page.",
            );
      case "session_invalid":
        return navigation
          ? redirectResponse(loginLocation(url, false, null), 302, [clear])
          : jsonError(401, "unauthenticated", "Sign in required.", {
              headers: { "Set-Cookie": clear },
            });
      case "actor_rejected":
        // The Worker just signed this actor; a rejection is our bug, not the
        // user's. Surfaces as the generic 500 with a correlation id.
        throw new Error("workspace_rejected_actor");
      case "principal_disabled":
        return navigation
          ? errorPage(
              new AuthDenied("principal_disabled", "principal_disabled"),
              {
                setCookies: [clear],
              },
            )
          : jsonError(403, "principal_disabled", "Access has been disabled.", {
              headers: { "Set-Cookie": clear },
            });
    }
  }

  async function forward(
    request: Request,
    url: URL,
    sid: string,
  ): Promise<Response> {
    const upstream = await deps
      .workspace()
      .fetch(
        await workspaceRequest(
          request,
          { channel: "session", sid },
          config.sessionKey,
          now(),
        ),
      );
    const refusal = sessionRefusal(request, url, upstream);
    if (refusal !== null) {
      return refusal;
    }
    // The Durable Object has no business setting cookies: the Worker owns them.
    const scrubbed = new Headers(upstream.headers);
    scrubbed.delete("set-cookie");
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: scrubbed,
    });
  }

  async function dispatch(
    request: Request,
    context: unknown,
  ): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    const failure = guardsFor(request, config.origin);
    if (failure !== null) {
      return guardFailureResponse(failure);
    }

    switch (`${request.method} ${pathname}`) {
      case "GET /auth/login":
        return beginLogin(request, authDeps);
      case "GET /auth/callback":
        return completeLogin(request, authDeps);
      case "GET /auth/signed-out":
        return signedOutPage();
      case "POST /auth/logout":
        return logout(request, authDeps);
    }

    if (isProtocolRoute(request.method, pathname)) {
      if (deps.protocol === undefined) return notFoundResponse();
      // The OAuth composition sets headers of its own (the consent page's CSP
      // and referrer policy): it is finalized by `finalizeOAuthResponse`.
      const answer = await deps.protocol(request, context);
      oauthAnswers.add(answer);
      return answer;
    }

    const sid = await sessionIdFromCookieHeader(
      request.headers.get("cookie"),
      config.sessionKey,
    );
    if (sid === null) {
      return unauthenticated(request, url);
    }

    if (isDashboardPath(pathname) && !SAFE_METHODS.has(request.method)) {
      const valid = await verifyCsrf(
        request.headers.get(CSRF_HEADER),
        sid,
        config.sessionKey,
      );
      if (!valid) {
        return jsonError(
          403,
          "csrf_invalid",
          "The request could not be verified.",
        );
      }
    }

    if (pathname.startsWith(ASSET_PREFIX)) {
      return serveAsset(request);
    }
    if (deps.admin !== undefined) {
      const answer = await deps.admin(request, pathname, sid);
      if (answer !== null) {
        return answer;
      }
    }
    return forward(request, url, sid);
  }

  return async function pipeline(
    request: Request,
    context?: unknown,
  ): Promise<Response> {
    try {
      const answer = await dispatch(request, context);
      return oauthAnswers.has(answer)
        ? finalizeOAuthResponse(answer)
        : finalizeResponse(answer);
    } catch (error) {
      const correlationId = newCorrelationId(random);
      emit(sink, {
        event: "pipeline.error",
        correlationId,
        errorName: errorName(error),
        method: request.method,
      });
      let navigation = false;
      try {
        navigation = isNavigation(request, new URL(request.url));
      } catch {
        // A request whose URL cannot be parsed gets the JSON form.
      }
      return finalizeResponse(serverErrorResponse(correlationId, navigation));
    }
  };
}

/* -------------------------------------------------------------------------- */
/* The per-isolate wrapper                                                     */
/* -------------------------------------------------------------------------- */

export interface WorkerHandlerOptions<E extends AuthEnv> {
  readonly workspace: (env: E) => WorkspaceStub;
  readonly assets: (env: E) => AssetsFetcher;
  /** The OAuth/MCP composition (see {@link ProtocolHandler}). */
  readonly protocol?: (
    request: Request,
    env: E,
    ctx: unknown,
  ) => Promise<Response>;
  /**
   * The OAuth library's grant administration, for the admin kill switch. Without
   * it the admin routes do not exist (every one is an ordinary 404).
   */
  readonly admin?: {
    readonly oauth: (env: E) => GrantAdmin;
  };
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly random?: RandomBytes;
  readonly log?: LogSink;
}

export type WorkerHandlerFunction<E extends AuthEnv> = (
  request: Request,
  env: E,
  ctx?: unknown,
) => Promise<Response>;

/**
 * The handler plus the two helpers the OAuth/MCP composition needs around it:
 *
 * - `guard(request, env)`: the Host / Origin / Fetch-Site guards as a ready
 *   response (`null` when the request passes). Call it FIRST, in front of
 *   `OAuthProvider.fetch`: the library answers `/oauth/token`,
 *   `/.well-known/*` and `/mcp` itself and does not check `Host`. A broken
 *   configuration answers the generic 503 here too.
 * - `workspaceRequest(request, env, actor)`: the signed request to hand to the
 *   Workspace stub for an authenticated `/mcp` call (actor `channel: "mcp"`).
 */
export type WorkerHandler<E extends AuthEnv> = WorkerHandlerFunction<E> & {
  guard(request: Request, env: E): Response | null;
  /**
   * The per-isolate configuration and JWKS cache the handler built (`undefined`
   * for a configuration that does not parse). The MCP composition takes its
   * parts from here, so the dashboard and the MCP token exchange share ONE JWKS
   * cache and ONE parse.
   */
  parts(
    env: E,
  ): { readonly config: AuthConfig; readonly jwks: JwksProvider } | undefined;
  workspaceRequest(
    request: Request,
    env: E,
    actor: WireActor,
  ): Promise<Request>;
};

/**
 * The plain `(request, env, ctx)` function the Worker entry exports, and the
 * integrator wraps as the OAuth provider's `defaultHandler`.
 *
 * Create **one** per isolate (module scope). The first request parses the
 * configuration (`parseAuthConfig`) and builds the one JWKS cache; both are then
 * reused for the isolate's life, because a deployed version's `env` never
 * changes. A configuration that does not parse is remembered too: every request
 * then answers a generic `503` and the problems (which name settings and rules,
 * never values) are logged once through the sink.
 */
export function createWorkerHandler<E extends AuthEnv>(
  options: WorkerHandlerOptions<E>,
): WorkerHandler<E> {
  const sink = options.log ?? noopSink;
  type Built =
    | {
        readonly pipeline: Pipeline;
        readonly config: AuthConfig;
        readonly jwks: JwksProvider;
      }
    | { readonly failed: true };
  let state: Built | undefined;

  function build(env: E): Built {
    let config: AuthConfig;
    try {
      config = parseAuthConfig(env);
    } catch (error) {
      emit(sink, {
        event: "config.invalid",
        errorName: errorName(error),
        problems:
          error instanceof AuthConfigError ? error.problems.join(" | ") : null,
      });
      return { failed: true };
    }
    const jwks = createJwksCache({
      tenantId: config.tenantId,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const protocol = options.protocol;
    const adminOptions = options.admin;
    return {
      config,
      jwks,
      pipeline: createPipeline({
        config,
        jwks,
        workspace: () => options.workspace(env),
        assets: options.assets(env),
        ...(adminOptions === undefined
          ? {}
          : {
              admin: (request: Request, pathname: string, sid: string) =>
                handleAdmin(request, pathname, sid, {
                  config,
                  workspace: () => options.workspace(env),
                  oauth: () => adminOptions.oauth(env),
                  log: sink,
                }),
            }),
        ...(protocol === undefined
          ? {}
          : {
              protocol: (request: Request, context: unknown) =>
                protocol(request, env, context),
            }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.random === undefined ? {} : { random: options.random }),
        log: sink,
      }),
    };
  }

  const now = options.now ?? defaultClock;

  async function handle(
    request: Request,
    env: E,
    ctx?: unknown,
  ): Promise<Response> {
    state ??= build(env);
    if ("failed" in state) {
      return finalizeResponse(unavailableResponse(prefersHtml(request)));
    }
    return state.pipeline(request, ctx);
  }

  return Object.assign(handle, {
    guard(request: Request, env: E): Response | null {
      state ??= build(env);
      if ("failed" in state) {
        return finalizeResponse(unavailableResponse(prefersHtml(request)));
      }
      const failure = guardsFor(request, state.config.origin);
      return failure === null
        ? null
        : finalizeResponse(guardFailureResponse(failure));
    },
    parts(env: E) {
      state ??= build(env);
      return "failed" in state
        ? undefined
        : { config: state.config, jwks: state.jwks };
    },
    workspaceRequest(
      request: Request,
      env: E,
      actor: WireActor,
    ): Promise<Request> {
      state ??= build(env);
      if ("failed" in state) {
        return Promise.reject(new Error("configuration_invalid"));
      }
      return workspaceRequest(request, actor, state.config.sessionKey, now());
    },
  });
}

function prefersHtml(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("text/html");
}
