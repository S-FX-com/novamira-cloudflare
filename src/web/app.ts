// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard as a Web-standards app: `Request` in, `Response` out, no socket,
 * no `node:` module, no process-wide state.
 *
 * **What this replaces.** `server.ts` was a loopback `node:http` server: it
 * parsed `--listen`, refused to bind anywhere but 127.0.0.1, minted one
 * per-process mutation token, guarded `Host`/`Origin`/`Sec-Fetch-Site`, served
 * the static files and kept every service's state in closures. None of that
 * survives in a Durable Object: there is no listener, `Host`/`Origin`/
 * `Sec-Fetch-Site` are the Worker's to enforce before a request reaches here, the
 * token is the session's CSRF token (derived from the session id, verifiable by
 * any isolate), the assets are served by the Worker's assets binding, and
 * anything a request leaves behind must be in the injected stores.
 *
 * **Two layers.** {@link DashboardApp.dispatch} is the pure pipeline: a
 * {@link DashboardRequest} and the per-request {@link DashboardRequestContext}
 * in, a {@link DashboardResponse} out, so route logic is testable with object
 * literals. {@link DashboardApp.handle} is the thin Web adapter around it: it
 * builds the `DashboardRequest` from a `Request` (body capped *while read*),
 * links the client's disconnect to the request's `AbortSignal`, and turns the
 * response into a `Response` carrying the security headers.
 *
 * **Per-request context.** A Durable Object serves many requests interleaved at
 * every `await`, and each carries its own signed-in actor, CSRF token and abort
 * signal. `createRouteContext` builds the {@link RouteContext} for one request and
 * the route table is built from it, so a handler closes over *its* request and
 * there is no shared "current request" to leak one user's token into another's
 * page. The services that hold nothing per request (sites, saved pushes, hosting
 * tools) are built once.
 *
 * **What the app does not build.** The providers service, the setup-job service,
 * the push-execution service and the restore service belong to other parts of
 * the system and are injected.
 *
 * **Composition contract for the provider hook.** The inventory is a shared,
 * durable cache, and a provider edit must empty it *through the sites service*:
 * `sites.invalidate(change?)` bumps the epoch, drops the cached listings AND
 * drops the stored snapshots (`__all__`, and the named profile's own when
 * `change.profile` is given). Calling `inventory.invalidate()` directly is not
 * enough: it keeps every snapshot (they are the stale fallback), so after a
 * credential change `/sites` would paint the previous account's sites, and they
 * would come back as the "stale" listing whenever the new one failed. So the
 * order is: build `sites` with `createSitesService({store, hosting, inventory,
 * now})`; build the providers service with `onMutated: (change) =>
 * sites.invalidate(change)` (the current hook takes no argument: pass
 * `() => sites.invalidate()`); give the same `sites` to the push-execution
 * service's environment resolver; and pass it to this app as `sites`.
 *
 * **Guards that stay.** Every `/_dashboard/*` row requires the CSRF token, GET
 * included, in the `X-Novamira-Dashboard-Token` header (never the body, never a
 * URL), compared in constant time; a missing, short, long or wrong value is a
 * 403 with one fixed sentence and no details, and the received value is never
 * echoed or logged. The token must be non-trivial (`MIN_CSRF_TOKEN_LENGTH`), so a
 * context that somehow carries an empty one fails closed instead of matching an
 * empty header. A POST body is read (under its cap) *before* the handler runs, so
 * an oversized one is refused with a real 413 rather than after an event stream
 * has already committed a 200.
 */

import { actorKey, type Actor } from "../cloudflare/actor.js";
import type {
  DashboardAppPort,
  DashboardRequestContext,
} from "../cloudflare/workspace-port.js";
import type { HostingClientFactory } from "../hosting/factory.js";
import { asCliError, CliError } from "../errors.js";
import type { ConfigRepository, HistoryReader } from "../storage/ports.js";
import { constantTimeEqual } from "./constant-time.js";
import { DASHBOARD_TOKEN_HEADER } from "./expr.js";
import { html } from "./html.js";
import { httpsOrigin, httpsUrl } from "./public-url.js";
import {
  dashboardRequestFrom,
  isBodyTooLarge,
  type DashboardRequest,
} from "./request.js";
import { toWebResponse } from "./response-adapter.js";
import {
  htmlResponse,
  httpStatusFor,
  jsonFailure,
  SECURITY_HEADERS,
  type DashboardResponse,
} from "./responses.js";
import {
  createRouteTable,
  matchRoute,
  pageForPath,
  type Route,
  type RouteContext,
} from "./routes.js";
import type { AcknowledgementPort } from "./services/acknowledgements.js";
import {
  createHostingToolsService,
  type HostingToolsService,
} from "./services/hosting-tools.js";
import type { ProviderService } from "./services/providers.js";
import {
  createMemoryRemovalPlans,
  type ProviderRemovalPlans,
} from "./services/removal-plans.js";
import type { PushExecutionService } from "./services/push-execution.js";
import { createPushService, type PushService } from "./services/pushes.js";
import type { RestoreService } from "./services/restore.js";
import type { SetupJobService } from "./services/setup-jobs.js";
import {
  createSitesService,
  type InventoryPort,
  type SitesService,
} from "./services/sites.js";
import {
  environmentPushSupported,
  hostingProfileView,
  pushView,
  type ConfigView,
} from "./views/types.js";

/** The shortest CSRF token the app will accept as a secret. The real one is 64 hex characters. */
export const MIN_CSRF_TOKEN_LENGTH = 32;

const TOKEN_REJECTED = "The dashboard mutation token is missing or invalid.";

/* -------------------------------------------------------------------------- */
/* Dependencies                                                               */
/* -------------------------------------------------------------------------- */

export interface DashboardAppDependencies {
  /** Hosting profiles and saved pushes. */
  readonly config: ConfigRepository;
  /** The hosting history, read-only here. */
  readonly history: HistoryReader;
  readonly hosting: HostingClientFactory;
  /** The durable site inventory (`InventoryCache` satisfies it). */
  readonly inventory: InventoryPort;
  /** Per-user first-run acknowledgement (`AcknowledgementStore` satisfies it). */
  readonly acknowledgements: AcknowledgementPort;
  /** HQ's own version, shown on the About page and in the sidebar. */
  readonly version: string;
  /** The AGPL section 13 source link, shown on the About page. Must be `https:`. */
  readonly sourceUrl: string;
  /**
   * The deployment's public origin. When set, the How to use page states the MCP
   * endpoint (`<origin>/mcp`); when absent the page says nothing about MCP.
   */
  readonly publicOrigin?: string;
  /** The clock, for cache TTLs, check stamps and job timestamps. */
  readonly now: () => number;

  /** The provider-profile service. Injected; see the module comment for `onMutated`. */
  readonly providers: ProviderService;
  /**
   * The one-use confirmations of "Remove hosting account". Optional: the app
   * builds an in-isolate one (`createMemoryRemovalPlans`) once, when it is
   * created. A composition root that wants a plan to survive a Durable Object
   * eviction passes `createStoredRemovalPlans(runtime.confirmations)`.
   */
  readonly removalPlans?: ProviderRemovalPlans;
  /** The Novamira-setup job service. Injected. */
  readonly setupJobs: SetupJobService;
  /** The push planning/execution service. Injected. */
  readonly pushExecution: PushExecutionService;
  /** The backup create/restore service. Injected. */
  readonly restore: RestoreService;

  /**
   * An already-built sites service. The composition root needs one for the push
   * execution service's environment labels, and passing the same one here keeps
   * a single in-flight map; omitted, the app builds its own over `inventory`.
   */
  readonly sites?: SitesService;
  /** Seam: the setup progress stream's poll interval. */
  readonly setupPollMs?: number;
  /** Close any event stream that runs this long (a route may ask for less). Default: no limit. */
  readonly sseMaxDurationMs?: number;
  /**
   * Keep an event-stream handler alive after its response ends, so a client that
   * disconnects mid-save does not cut the work short. The Durable Object passes
   * `(work) => this.ctx.waitUntil(work)`. Optional; without it the platform may
   * cancel the handler's remaining work when the stream is dropped.
   */
  readonly waitUntil?: (work: Promise<void>) => void;
  /** Diagnostics sink: a code and a path, never a message body. */
  readonly onDiagnostic?: (label: string, payload: unknown) => void;
  /** Extra routes, for a contract test's guard cases. Production passes none. */
  readonly extraRoutes?: readonly Route[];
}

/** The dependencies plus the services this app builds itself. */
export interface DashboardAppServices extends DashboardAppDependencies {
  readonly removalPlans: ProviderRemovalPlans;
  readonly sites: SitesService;
  readonly pushes: PushService;
  readonly hostingTools: HostingToolsService;
}

export interface DashboardApp extends DashboardAppPort {
  /**
   * The pure pipeline: no `Request`, no `Response`. `context.signal` is what the
   * handlers see as their abort signal.
   */
  dispatch(
    request: DashboardRequest,
    context: DashboardRequestContext,
  ): Promise<DashboardResponse>;
  /** The sites service the app uses, so a composition root can share it. */
  readonly sites: SitesService;
}

/* -------------------------------------------------------------------------- */
/* Services and the per-request context                                       */
/* -------------------------------------------------------------------------- */

/**
 * Validate the configuration and build the services that hold nothing per
 * request. Throws `config_error` for a source link or public origin that is not
 * a plain `https:` URL.
 */
export function createAppServices(
  dependencies: DashboardAppDependencies,
): DashboardAppServices {
  const sourceUrl = httpsUrl(dependencies.sourceUrl, "The source URL");
  const publicOrigin =
    dependencies.publicOrigin === undefined
      ? undefined
      : httpsOrigin(dependencies.publicOrigin, "The public origin");
  const sites =
    dependencies.sites ??
    createSitesService({
      store: dependencies.config,
      hosting: dependencies.hosting,
      inventory: dependencies.inventory,
      now: dependencies.now,
    });
  return {
    ...dependencies,
    sourceUrl,
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    // Built here, once, and never in `createRouteContext`: the context is built
    // per request and a plan kept in it would be gone before it is confirmed.
    removalPlans:
      dependencies.removalPlans ??
      createMemoryRemovalPlans({ now: dependencies.now }),
    sites,
    pushes: createPushService({
      store: dependencies.config,
      resolve: () => sites.envResolver(),
    }),
    hostingTools: createHostingToolsService(dependencies.hosting),
  };
}

/**
 * The {@link RouteContext} for one request. Every field a handler reads is here;
 * `token`, `actor` and `signal` are this request's own.
 */
export function createRouteContext(
  app: DashboardAppServices,
  request: DashboardRequestContext,
): RouteContext {
  const loadConfigView = async (): Promise<ConfigView> => {
    const document = await app.config.load();
    const profiles = Object.entries(document.hostingProfiles)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, profile]) =>
        hostingProfileView(name, profile, {
          lastCheckedMillis: app.providers.lastChecked(name),
        }),
      );
    // Built once per view, not once per path: it walks the warm inventory, and
    // a config with a dozen pushes would otherwise walk it a dozen times.
    const resolve = app.sites.envResolver();
    const pushViews = Object.values(document.pushes)
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((path) =>
        pushView(path, {
          resolve,
          supported: environmentPushSupported(
            document.hostingProfiles[path.hostingProfile]?.provider ?? "",
          ),
        }),
      );
    return { profiles, pushes: pushViews, version: app.version };
  };

  return {
    hostingTools: app.hostingTools,
    restore: app.restore,
    pushExecution: app.pushExecution,
    history: app.history,
    loadConfigView,
    version: app.version,
    token: request.csrfToken,
    actor: request.actor,
    signal: request.signal,
    now: app.now,
    providers: app.providers,
    removalPlans: app.removalPlans,
    sites: app.sites,
    pushes: app.pushes,
    setupJobs: app.setupJobs,
    acknowledgements: app.acknowledgements,
    sourceUrl: app.sourceUrl,
    ...(app.publicOrigin === undefined
      ? {}
      : { publicOrigin: app.publicOrigin }),
    ...(app.setupPollMs === undefined ? {} : { setupPollMs: app.setupPollMs }),
    ...(app.onDiagnostic === undefined
      ? {}
      : { onDiagnostic: app.onDiagnostic }),
    ...(app.extraRoutes === undefined ? {} : { extraRoutes: app.extraRoutes }),
  };
}

/* -------------------------------------------------------------------------- */
/* The app                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The signed-in member must be present and well formed before any handler is
 * built. The Durable Object verifies the actor from the Worker's signed headers
 * before the app runs, so a context without one is a deployment bug, never a
 * visitor: it fails closed (500) instead of running a handler as nobody. The
 * value is checked as `unknown` because it crosses a runtime boundary the type
 * system cannot see.
 */
function requireDashboardActor(actor: unknown): void {
  const candidate = (actor ?? undefined) as Partial<Actor> | undefined;
  if (
    typeof candidate !== "object" ||
    candidate.channel !== "dashboard" ||
    typeof candidate.tid !== "string" ||
    typeof candidate.oid !== "string"
  )
    throw unusableActor();
  try {
    actorKey({ tid: candidate.tid, oid: candidate.oid });
  } catch {
    throw unusableActor();
  }
}

function unusableActor(): CliError {
  return new CliError(
    "internal_error",
    "The dashboard request carries no usable signed-in user.",
  );
}

function requireToken(request: DashboardRequest, expected: string): boolean {
  const presented = request.headers[DASHBOARD_TOKEN_HEADER.toLowerCase()];
  // Both conditions fail closed before any comparison: an expected value that is
  // empty or short would otherwise be matched by an equally empty header.
  if (expected.length < MIN_CSRF_TOKEN_LENGTH) return false;
  if (presented === undefined || presented === "") return false;
  return constantTimeEqual(presented, expected);
}

export function createDashboardApp(
  dependencies: DashboardAppDependencies,
): DashboardApp {
  const app = createAppServices(dependencies);

  const errorResponse = (
    request: DashboardRequest,
    error: unknown,
  ): DashboardResponse => {
    const cliError = asCliError(error);
    const status = isBodyTooLarge(cliError)
      ? 413
      : httpStatusFor(cliError.code);
    app.onDiagnostic?.("dashboard", {
      method: request.method,
      path: request.path,
      code: cliError.code,
      status,
    });
    // A page path answers with a page: an operator who followed a link should
    // see the error, not a JSON blob. The code and message have already been
    // through `failureEnvelope`'s redaction on the JSON path; here they are the
    // only two things rendered, and both are escaped by the template.
    if (pageForPath(request.path) !== undefined) {
      return htmlResponse(
        html`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Novamira HQ</title><link rel="stylesheet" href="/assets/app.css"></head>
<body><main class="main"><section class="page"><h1>Something went wrong</h1><p>${cliError.code}</p><p>${cliError.message}</p></section></main></body>
</html>
`,
        status,
      );
    }
    return jsonFailure(cliError, status);
  };

  const dispatch = async (
    request: DashboardRequest,
    context: DashboardRequestContext,
  ): Promise<DashboardResponse> => {
    let table: readonly Route[];
    try {
      requireDashboardActor(context.actor);
      if (context.csrfToken.length < MIN_CSRF_TOKEN_LENGTH) {
        throw new CliError(
          "internal_error",
          "The dashboard request carries no usable CSRF token.",
        );
      }
      table = createRouteTable(createRouteContext(app, context));
    } catch (error) {
      return errorResponse(request, error);
    }

    const match = matchRoute(table, request.method, request.path);
    if (match === undefined) {
      return jsonFailure(
        new CliError("not_found", "No such dashboard route."),
        404,
      );
    }
    if ("allow" in match) {
      return jsonFailure(
        new CliError("usage_error", "That method is not allowed here."),
        405,
        { Allow: match.allow.join(", ") },
      );
    }
    if (
      match.route.auth === "token" &&
      !requireToken(request, context.csrfToken)
    ) {
      return jsonFailure(new CliError("usage_error", TOKEN_REJECTED), 403);
    }
    try {
      if (request.method === "POST") await request.body();
      return await match.route.handler(request);
    } catch (error) {
      return errorResponse(request, error);
    }
  };

  const handle = async (
    request: Request,
    context: DashboardRequestContext,
  ): Promise<Response> => {
    // The signal handlers see is ours, so the response stream can abort it when
    // the client goes away; the context's signal is linked into it.
    const aborted = new AbortController();
    if (context.signal.aborted) {
      aborted.abort();
    } else {
      context.signal.addEventListener(
        "abort",
        () => {
          aborted.abort();
        },
        { once: true },
      );
    }
    const dashboardRequest = dashboardRequestFrom(request, aborted.signal);
    const adapt = (result: DashboardResponse): Response =>
      toWebResponse(result, {
        method: dashboardRequest.method,
        signal: aborted.signal,
        abort: () => {
          aborted.abort();
        },
        ...(app.sseMaxDurationMs === undefined
          ? {}
          : { sseMaxDurationMs: app.sseMaxDurationMs }),
        ...(app.waitUntil === undefined ? {} : { waitUntil: app.waitUntil }),
        ...(app.onDiagnostic === undefined
          ? {}
          : { onDiagnostic: app.onDiagnostic }),
      });
    try {
      return adapt(
        await dispatch(dashboardRequest, {
          ...context,
          signal: aborted.signal,
        }),
      );
    } catch (error) {
      // `dispatch` answers for every handler failure, so reaching here means the
      // response itself could not be built (a view refused to render). Answer
      // with the failure envelope, and if even that cannot be built, with a
      // fixed body that cannot fail: the security headers still go out.
      try {
        return adapt(errorResponse(dashboardRequest, error));
      } catch {
        return new Response("Internal error\n", {
          status: 500,
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }
    }
  };

  return { dispatch, handle, sites: app.sites };
}
