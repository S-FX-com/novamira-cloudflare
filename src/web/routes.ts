// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The route table: which paths exist, which methods they take, and which of
 * them require the mutation token.
 *
 * **What the Go did.** `routes()` (server.go:150-170) registered fifteen
 * `mux.HandleFunc` entries against `http.ServeMux` and a catch-all `"/"` whose
 * handler re-derived the page with `dashboardPath()` and
 * `currentDashboardPage()`. Method checking, authorization and the 404 were each
 * repeated inside every handler — `if r.Method != http.MethodPost { writeError(…)
 * }` appears a dozen times — so a handler that forgot the check simply did not
 * have one.
 *
 * **What HQ does instead.** The table is data. Method, path, and auth policy are
 * declared per row; the dispatcher in `app.ts` enforces all three before a
 * handler runs, so a handler cannot forget. A handler is a pure function from
 * {@link DashboardRequest} to {@link DashboardResponse} and never touches a
 * `Request`, a `Response` or a socket.
 *
 * **The table is built per request.** The context a handler closes over carries
 * the signed-in actor, that session's CSRF token and the request's abort signal
 * (`createRouteContext` in `app.ts`), and a Durable Object serves many requests
 * interleaved at every `await`, so there is no process-wide "current request" to
 * read them from. Building the table is a few dozen closures; anything a handler
 * factory keeps in its own closure therefore lives for one request only, and
 * state that must outlast one belongs in an injected service.
 *
 * **Deferred rows are declared, not stubbed.** {@link DEFERRED_ROUTES} lists the
 * paths a later phase will add, with the phase that owns them. They are *not*
 * registered: they 404 like any unknown path, because a stub returning invented
 * data is worse than an honest 404 — it looks like a working feature. The route
 * test asserts both that they 404 and that the list has not silently grown, so a
 * phase's diff is "move a row out of `DEFERRED_ROUTES` and into
 * `createRouteTable`". The list is empty and the dashboard's route surface is
 * complete.
 *
 * **Some paths are deleted for good.** `/_dashboard/sites/save` and
 * `/_dashboard/sites/remove` wrote WordPress site profiles, complete with an
 * Application Password, into Go's config. HQ has no site profiles and holds no
 * site credential. The hosted build also has no local-machine surface: the
 * site-connection, site-profile, Pro, Read Mode, AI-client setup, `.mcpb`
 * bundle, diagnostics, updates and settings routes all needed the developer's
 * own computer. The paths are absent from the table and from
 * `DEFERRED_ROUTES`, and the conventions test asserts they appear nowhere.
 *
 * **Every `/_dashboard/*` row is `token`, including the GETs.** Go left
 * `/_dashboard/sites` unauthenticated. That GET reaches live provider APIs, so a
 * cross-origin `<img>` or `<script>` could burn an operator's provider rate
 * limit, and its response is patched straight into the DOM. See `app.ts` for
 * the guard itself.
 *
 * That last rule is checked rather than remembered: {@link createRouteTable}
 * refuses to build a table containing a `/_dashboard/` row whose `auth` is not
 * `"token"`, whether the row is one of the shipped ones or comes in through
 * `extraRoutes`. Otherwise the invariant would hold only for as long as every
 * future author typed `auth: "token"`, which is exactly the per-handler
 * discipline this table exists to replace.
 *
 * **The token is on the context.** `patchPage` builds the root signal object,
 * which carries the token, so every handler that renders a page needs it. It is
 * a field on {@link RouteContext} rather than a second positional argument so
 * that a handler factory takes one thing. It is the session's CSRF token, not a
 * per-process secret: the Worker derives it from the session id and a signing
 * key, so any isolate can verify it.
 *
 * **Static assets are not a route.** `/assets/*` is served by the Worker from its
 * assets binding, after the session check; the dashboard app has no asset rows
 * and an `/assets/...` path that reaches it is an honest 404.
 */

import type { Actor } from "../cloudflare/actor.js";
import { PROVIDER_KINDS, isProviderKind } from "../config/schema.js";
import type { HistoryReader } from "../storage/ports.js";
import { createHostingToolsHandler } from "./handlers/hosting-tools.js";
import { createJobResolveHandler } from "./handlers/job-resolve.js";
import { createRestoreHandler } from "./handlers/restore.js";
import { CliError } from "../errors.js";
import { createAcknowledgementHandler } from "./handlers/acknowledgement.js";
import { actorLabel } from "./identity.js";
import { renderAcknowledgement } from "./views/acknowledgement.js";
import {
  createPushRemoveHandler,
  createPushSaveHandler,
  createPushExecutionHandler,
  createPushStatusHandler,
} from "./handlers/pushes.js";
import {
  createProviderRemoveHandler,
  createProviderSaveHandler,
  createProviderValidateHandler,
} from "./handlers/providers.js";
import {
  createSetupJobHandler,
  createSetupStartHandler,
  SETUP_JOBS_PREFIX,
} from "./handlers/setup.js";
import { createSitesHandler } from "./handlers/sites.js";
import { htmlResponse, type DashboardResponse } from "./responses.js";
import type { DashboardRequest } from "./request.js";
import { acknowledgementFor } from "./services/acknowledgements.js";
import type { AcknowledgementPort } from "./services/acknowledgements.js";
import type { PushService } from "./services/pushes.js";
import type { ProviderService } from "./services/providers.js";
import type { ProviderRemovalPlans } from "./services/removal-plans.js";
import type { SetupJobService } from "./services/setup-jobs.js";
import { restrictToProfiles, type SitesService } from "./services/sites.js";
import { defaultDashboardSignals, ALL_PROFILES_SENTINEL } from "./signals.js";
import { renderDocument } from "./views/layout.js";
import { renderPageBody, type PageModel } from "./views/pages.js";
import { JOB_RESOLVE_PATH } from "./views/job-progress.js";
import { setupViewForJob } from "./views/setup.js";
import {
  EMPTY_NOTICE,
  type ConfigView,
  type DashboardNotice,
  type DashboardPage,
} from "./views/types.js";

export type HttpMethod = "GET" | "HEAD" | "POST";

export type RouteAuth = "public" | "token";

export type RouteHandler = (
  request: DashboardRequest,
) => Promise<DashboardResponse> | DashboardResponse;

export interface Route {
  readonly method: HttpMethod;
  /** An exact path, or a prefix when `prefix` is true. */
  readonly path: string;
  readonly prefix?: boolean;
  readonly auth: RouteAuth;
  readonly handler: RouteHandler;
}

/**
 * The dashboard's per-request dependency record. `createRouteContext` in
 * `app.ts` builds one for every request.
 *
 * Keep it a flat list so a work package's diff does not collide with another's.
 * The field names are a contract with the handlers that read them.
 */
export interface RouteContext {
  readonly hostingTools?: import("./services/hosting-tools.js").HostingToolsService;
  readonly restore?: import("./services/restore.js").RestoreService;
  readonly pushExecution?: import("./services/push-execution.js").PushExecutionService;
  readonly history: HistoryReader;
  /** Reads the configuration and projects it into the view model. */
  loadConfigView: () => Promise<ConfigView>;
  /** HQ's own version, as the About page and the sidebar pill show it. */
  readonly version: string;
  /**
   * This request's CSRF token: the session's, from the signed-in user's
   * `DashboardRequestContext.csrfToken`.
   *
   * Handlers need it because rendering a page means rendering the root
   * `data-signals` object, which is the token's one appearance in the
   * dashboard's output. A request to an `auth: "token"` route must send it back
   * in the `X-Novamira-Dashboard-Token` header.
   */
  readonly token: string;
  /** Who is acting. Verified by the Durable Object; display fields are labels only. */
  readonly actor: Actor;
  /** Aborts when the client disconnects or an event stream runs out of time. */
  readonly signal: AbortSignal;
  /** The clock, for check stamps and cache TTLs. */
  readonly now: () => number;
  /** Provider-profile mutation and the `lastChecked` map. */
  readonly providers: ProviderService;
  /**
   * The one-use confirmations of "Remove hosting account" reviews. State that
   * must outlive one request lives in a service like this one, never in a
   * handler factory's closure (the table is rebuilt per request).
   */
  readonly removalPlans: ProviderRemovalPlans;
  /** Provider site inventory and its five-minute cache. */
  readonly sites: SitesService;
  /** Saved-push validation and persistence. */
  readonly pushes: PushService;
  /** The Novamira-setup job registry and its `provisionNovamira` runner. */
  readonly setupJobs: SetupJobService;
  /** Per-user first-run acknowledgement; see {@link acknowledgementFor}. */
  readonly acknowledgements: AcknowledgementPort;
  /**
   * How long `/_dashboard/setup/jobs/<id>/stream` waits between renders, in
   * milliseconds. Defaults to Go's one second; a contract test shortens it so a
   * job that finishes between two ticks can be observed without waiting.
   */
  readonly setupPollMs?: number;
  /** The AGPL section 13 source link, shown on the About page. Always https. */
  readonly sourceUrl: string;
  /**
   * The deployment's public origin (`https://hq.example`), when known. The How
   * to use page states the MCP endpoint from it; without it the page says
   * nothing about MCP.
   */
  readonly publicOrigin?: string;
  /** Diagnostics sink. A handler routes an error `code` here, never to the page. */
  readonly onDiagnostic?: (label: string, payload: unknown) => void;
  /**
   * Extra rows, appended after the shipped ones. The only intended use is a
   * contract test that needs a route of its own to drive a guard with.
   * Production passes none.
   */
  readonly extraRoutes?: readonly Route[];
}

export interface DeferredRoute {
  readonly path: string;
  /** The batch that owns the row, for the route test's message. */
  readonly phase: string;
}

/**
 * The paths that exist but are not implemented yet, and who owns them.
 *
 * **It is empty, and that is the end state, not an omission.** 6b emptied it of
 * its own nine rows and the later phases of the rest. Every path the dashboard
 * answers is in {@link createRouteTable}; every path it does not answer is a
 * `404`.
 *
 * The mechanism stays because it is how a future phase declares intent: add a
 * row here, and the route conventions test asserts it `404`s and that the
 * shipped table has not silently grown a path nobody listed. A stub returning
 * invented data would be worse than an honest `404` — it looks like a working
 * feature. The test does **not** become vacuous with an empty list: it pins the
 * shipped table's exact method-and-path surface, so a new route has to be
 * declared in the contract document and in the test before it can ship.
 */
export const DEFERRED_ROUTES: readonly DeferredRoute[] = Object.freeze([]);

const PAGE_PATHS: Readonly<Record<string, DashboardPage>> = {
  "/about": "about",
  "/": "providers",
  "/providers": "providers",
  "/hosting-accounts": "providers",
  "/sites": "sites",
  "/how-to-use": "how-to-use",
  "/push": "pushes",
  "/backup-restore": "sites",
  "/backup-create": "sites",
  "/hosting-tools": "sites",
  "/push/new": "push-new",
  "/novamira-setup": "novamira-setup",
  "/history": "history",
  "/hosting-activity": "history",
};

/**
 * Go's `currentDashboardPage` (server.go:205-222). `/` starts from the
 * providers page id, then `pageHandler` resolves it to onboarding or Sites
 * after checking both inventories.
 */
export function pageForPath(path: string): DashboardPage | undefined {
  return Object.hasOwn(PAGE_PATHS, path) ? PAGE_PATHS[path] : undefined;
}

/** The paths a page is rendered for, in the order the route test walks them. */
export const PAGE_ROUTE_PATHS: readonly string[] = Object.freeze(
  Object.keys(PAGE_PATHS),
);

/**
 * A list the page shows for orientation only. A failure to read it must not
 * hide the page, so it is an empty list rather than an error.
 */
async function listBestEffort<T>(
  read: (() => Promise<readonly T[]>) | undefined,
): Promise<readonly T[]> {
  if (read === undefined) return [];
  try {
    return await read();
  } catch {
    return [];
  }
}

/**
 * The per-page extras, read from stored state only.
 *
 * Neither push page may trigger a provider call — Go's did not either
 * (`server.go:782`, `:931`) — so both of those are warm-inventory lookups plus
 * reads of the durable job rows, and the setup page is a lookup of one job. An
 * absent value is a state each renderer has words for, not a hole to fill with
 * invented data.
 *
 * Every job read names the signed-in member explicitly (`context.actor`): the
 * services keep no "current user".
 *
 * A returned `notice` is the page-load notice — currently only "Setup job not
 * found." — and reaches both the toast and the model. Everything else is a
 * `PageModel` field.
 */
async function pageExtras(
  context: RouteContext,
  page: DashboardPage,
  request: DashboardRequest,
): Promise<Partial<PageModel>> {
  const actor = context.actor;
  if (request.path === "/backup-restore" || request.path === "/backup-create") {
    const id = request.query.get("job");
    const job =
      id && context.restore
        ? await context.restore.getJob(actor, id)
        : undefined;
    const restore = context.restore;
    return {
      restore: {
        create:
          request.path === "/backup-create" &&
          (!job || job.review.operation === "create"),
        target: {
          profile: request.query.get("profile") ?? "",
          site: request.query.get("site") ?? "",
          env: request.query.get("env") ?? "",
        },
        ...(job ? { job } : {}),
        ...(id && !job
          ? {
              error:
                "This job is no longer available. Check Hosting history and the hosting provider before retrying.",
            }
          : {}),
        jobs: await listBestEffort(
          restore ? () => restore.listJobs(actor) : undefined,
        ),
      },
    };
  }
  if (page === "pushes") {
    const warm = context.sites.warm(ALL_PROFILES_SENTINEL, true);
    const jobId = request.query.get("job");
    const execution = context.pushExecution;
    const job =
      jobId && execution ? await execution.getJob(actor, jobId) : undefined;
    return {
      ...(job ? { pushJob: job } : {}),
      ...(jobId && !job
        ? {
            notice: {
              level: "warn" as const,
              message:
                "This job was not found in saved history. Check History and your hosting provider before retrying.",
            },
          }
        : {}),
      pushJobs: await listBestEffort(
        execution ? () => execution.listJobs(actor) : undefined,
      ),
      pushHistory: request.query.get("view") === "history",
      pushes: {
        groups: warm?.groups ?? [],
        cacheWarm: warm !== undefined,
      },
    };
  }
  if (page === "push-new") {
    const warm = context.sites.warm(ALL_PROFILES_SENTINEL, true);
    const profile = (request.query.get("profile") ?? "").trim();
    const siteId = (request.query.get("site") ?? "").trim();
    const site = context.sites.resolveSite(profile, siteId);
    const pleskGroup = warm?.groups.find(
      (group) => group.profile === profile && group.provider === "plesk",
    );
    const targetEnvs = pleskGroup
      ? pleskGroup.sites
          .flatMap((entry) => entry.environments ?? [])
          .filter((env) => env.id.startsWith("wp:"))
      : (site?.envs ?? []);
    const requestedSource = (request.query.get("source") ?? "").trim();
    const sourceEnvId = site?.envs.some(
      (environment) => environment.id === requestedSource,
    )
      ? requestedSource
      : "";
    const requestedTarget = (request.query.get("target") ?? "").trim();
    const targetEnvId =
      sourceEnvId !== "" &&
      requestedTarget !== sourceEnvId &&
      targetEnvs.some((environment) => environment.id === requestedTarget)
        ? requestedTarget
        : sourceEnvId !== "" && targetEnvs.length === 2
          ? (targetEnvs.find((environment) => environment.id !== sourceEnvId)
              ?.id ?? "")
          : "";
    return {
      pushes: { cacheWarm: warm !== undefined, groups: warm?.groups ?? [] },
      pushNew: {
        profile,
        siteId,
        // Go fell back to the raw site id so the page still names its target
        // when the cache is cold (`server.go:926`).
        siteLabel: site?.label ?? siteId,
        envs: site?.envs ?? [],
        targetEnvs,
        plesk: pleskGroup !== undefined,
        sourceEnvId,
        targetEnvId,
      },
    };
  }
  if (page === "novamira-setup") {
    return setupExtras(context, request);
  }
  return {};
}

/**
 * Go's `setupViewFromRequest` (`server.go:959-983`), minus `?siteprofile=`
 * and `?replace=`, which went with the site-profile surface — and with them
 * the "running job only" branch, which existed solely to keep a replace from
 * attaching to a finished install.
 *
 * The precedence is Go's: an explicit `?job=` wins, then the latest job for
 * `(profile, env)`, then a fresh view built from the link's four values.
 */
async function setupExtras(
  context: RouteContext,
  request: DashboardRequest,
): Promise<Partial<PageModel>> {
  const query = (name: string): string =>
    (request.query.get(name) ?? "").trim();
  const profile = query("profile");
  const envId = query("env");
  const labels = { siteLabel: query("site"), envName: query("envname") };

  const jobId = query("job");
  if (jobId !== "") {
    const job = await context.setupJobs.getFor(context.actor, jobId);
    if (job === undefined) {
      const notice: DashboardNotice = {
        level: "danger",
        message: "Setup job not found.",
      };
      return {
        notice,
        setup: { profile, envId, ...labels, jobId, job: null },
      };
    }
    return { setup: setupViewForJob(job, labels) };
  }

  if (profile !== "" && envId !== "") {
    const job = await context.setupJobs.latestFor(
      context.actor,
      profile,
      envId,
    );
    if (job !== undefined) return { setup: setupViewForJob(job, labels) };
  }
  return { setup: { profile, envId, ...labels, jobId: "", job: null } };
}

function pageHandler(context: RouteContext, page: DashboardPage): RouteHandler {
  return async (request) => {
    const reviewNotice = request.query.get("review-notice") === "1";
    // Both reads are independent; run them together so a navigation does not
    // wait for one after the other.
    const [view, acknowledged] = await Promise.all([
      context.loadConfigView(),
      reviewNotice
        ? Promise.resolve(true)
        : acknowledgementFor(
            context.acknowledgements,
            context.actor,
          ).accepted(),
    ]);
    const identity = { label: actorLabel(context.actor) };
    if (reviewNotice || !acknowledged) {
      const signals = defaultDashboardSignals(context.token);
      return htmlResponse(
        renderDocument({
          page,
          view,
          signals,
          notice: EMPTY_NOTICE,
          identity,
          activeNav: false,
          body: renderAcknowledgement(reviewNotice),
        }),
      );
    }
    let renderedPage = page;
    let providerOnboarding = false;
    if (request.path === "/") {
      // First run: no hosting account is configured, so the landing page is
      // onboarding. Otherwise it is the Sites inventory.
      providerOnboarding = view.profiles.length === 0;
      if (!providerOnboarding) renderedPage = "sites";
    }
    // Go accepted `?new=host` and `?new=site`. The second opened the site
    // form, which no longer exists; an unknown value is ignored in silence
    // rather than turned into an error page, because the only way to send one
    // is a stale bookmark.
    const signals = defaultDashboardSignals(context.token, {
      openProviderForm: request.query.get("new") === "host",
      // Go's `defaultProviderFormSignals` preselected `providerKinds()[0]`,
      // so the provider `<select>`, the metadata expressions and the reset
      // expression all start on the same kind.
      firstProviderKind: PROVIDER_KINDS[0],
    });
    const extras = await pageExtras(context, renderedPage, request);
    if (request.path === "/hosting-tools") {
      const profile = request.query.get("profile") ?? "";
      const provider = view.profiles.find(
        (entry) => entry.name === profile,
      )?.provider;
      Object.assign(extras, {
        hostingTools: {
          target: {
            profile,
            site: request.query.get("site") ?? "",
            env: request.query.get("env") ?? "",
          },
          ...(provider && isProviderKind(provider) ? { provider } : {}),
        },
      });
    }
    // The extras go first so the three fields every page must have cannot be
    // overwritten by one, and so the notice reaching the toast and the notice
    // reaching the body are one value.
    const notice = extras.notice ?? EMPTY_NOTICE;
    // The stored snapshot may predate a removed or re-pointed hosting account;
    // only the accounts that exist now, with the provider they have now, show.
    const sitesSnapshot =
      renderedPage === "sites"
        ? restrictToProfiles(
            context.sites.snapshot(ALL_PROFILES_SENTINEL, true),
            new Map(view.profiles.map((entry) => [entry.name, entry.provider])),
          )
        : undefined;
    const model: PageModel = {
      ...(sitesSnapshot ? { sitesSnapshot } : {}),
      ...extras,
      view,
      notice,
      signals,
      providerOnboarding,
      sourceUrl: context.sourceUrl,
      ...(context.publicOrigin === undefined
        ? {}
        : { publicOrigin: context.publicOrigin }),
      ...(renderedPage === "history"
        ? {
            history: await context.history.list(),
            historyProfile: request.query.get("profile") ?? "",
          }
        : {}),
    };
    return htmlResponse(
      renderDocument({
        page: renderedPage,
        view,
        signals,
        notice,
        identity,
        activeNav: !providerOnboarding,
        body: renderPageBody(renderedPage, model),
      }),
    );
  };
}

/** Build the shipped table. */
export function createRouteTable(context: RouteContext): readonly Route[] {
  const routes: Route[] = [];
  for (const [path, page] of Object.entries(PAGE_PATHS)) {
    routes.push({
      method: "GET",
      path,
      auth: "public",
      handler: pageHandler(context, page),
    });
  }
  routes.push(
    {
      method: "GET",
      path: "/_dashboard/hosting-tools/run",
      auth: "token",
      handler: createHostingToolsHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/hosting-tools/run",
      auth: "token",
      handler: createHostingToolsHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/backups/create-plan",
      auth: "token",
      handler: createRestoreHandler(context, "create-plan"),
    },
    {
      method: "POST",
      path: "/_dashboard/backups/catalog",
      auth: "token",
      handler: createRestoreHandler(context, "catalog"),
    },
    {
      method: "POST",
      path: "/_dashboard/backups/plan",
      auth: "token",
      handler: createRestoreHandler(context, "plan"),
    },
    {
      method: "POST",
      path: "/_dashboard/backups/apply",
      auth: "token",
      handler: createRestoreHandler(context, "apply"),
    },
    {
      method: "GET",
      path: "/_dashboard/backups/status",
      auth: "token",
      handler: createRestoreHandler(context, "status"),
    },
    {
      method: "POST",
      path: "/_dashboard/app/acknowledge",
      auth: "token",
      handler: createAcknowledgementHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/pushes/plan",
      auth: "token",
      handler: createPushExecutionHandler(context, "plan"),
    },
    {
      method: "POST",
      path: "/_dashboard/pushes/apply",
      auth: "token",
      handler: createPushExecutionHandler(context, "apply"),
    },
    {
      method: "GET",
      path: "/_dashboard/pushes/status",
      auth: "token",
      handler: createPushStatusHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/providers/save",
      auth: "token",
      handler: createProviderSaveHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/providers/remove",
      auth: "token",
      handler: createProviderRemoveHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/providers/validate",
      auth: "token",
      handler: createProviderValidateHandler(context),
    },
    // Go left this one unauthenticated. It is a GET that reaches live provider
    // APIs and whose answer is patched into the DOM, so HQ guards it like every
    // other row under the prefix — and `requireTokenAuth` refuses to build the
    // table if a future edit forgets.
    {
      method: "GET",
      path: "/_dashboard/sites",
      auth: "token",
      handler: createSitesHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/pushes/save",
      auth: "token",
      handler: createPushSaveHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/pushes/remove",
      auth: "token",
      handler: createPushRemoveHandler(context),
    },
    {
      method: "POST",
      path: "/_dashboard/setup/start",
      auth: "token",
      handler: createSetupStartHandler(context),
    },
    // The operator's verdict for a job stuck in `needs_verification` ("It
    // completed" / "It did not happen"). It sends nothing to a provider: it only
    // settles the record. The needs-verification pages post to it.
    {
      method: "POST",
      path: JOB_RESOLVE_PATH,
      auth: "token",
      handler: createJobResolveHandler(context),
    },
    // The only prefix row. The job id is part of the path,
    // and so is the optional `/stream` suffix; `parseSetupJobPath` refuses
    // anything else under the prefix with a `404`, so `prefix: true` widens the
    // match without widening what is served.
    {
      method: "GET",
      path: SETUP_JOBS_PREFIX,
      prefix: true,
      auth: "token",
      handler: createSetupJobHandler(context),
    },
  );
  routes.push(...(context.extraRoutes ?? []));
  return Object.freeze(routes.map(requireTokenAuth));
}

/** The `/_dashboard/*` prefix everything mutating lives under. */
const GUARDED_PREFIX = "/_dashboard/";

/**
 * The one invariant the dispatcher cannot derive for itself.
 *
 * `matchRoute` and `dispatch` read the row's `auth`, so a `/_dashboard/` row
 * that forgot `auth: "token"` would simply be public and nothing would fail.
 * Here it is a build-time refusal instead: an unauthenticated guarded path is a
 * programming error, not a configuration.
 */
function requireTokenAuth(route: Route): Route {
  if (route.path.startsWith(GUARDED_PREFIX) && route.auth !== "token") {
    throw new CliError(
      "internal_error",
      `The dashboard route ${route.method} ${route.path} is under ${GUARDED_PREFIX} and must require the mutation token.`,
      { details: { path: route.path } },
    );
  }
  return route;
}

export type RouteMatch =
  { readonly route: Route } | { readonly allow: readonly string[] };

/**
 * Resolve a method and path against the table.
 *
 * `undefined` is "no such path" (404). An `allow` list is "that path exists,
 * that method does not" (405 plus an `Allow` header), which is the distinction
 * Go's per-handler `if r.Method != …` checks made by accident and inconsistently.
 *
 * A `HEAD` request is answered by the `GET` row of a **public** path — a page —
 * and by no other: a `token` row is an action (`GET /_dashboard/sites` reaches a
 * provider), and a header-only probe must never be able to trigger one. The
 * `Allow` list of a 405 says the same thing.
 */
export function matchRoute(
  table: readonly Route[],
  method: string,
  path: string,
): RouteMatch | undefined {
  const allow = new Set<string>();
  let headFallback: Route | undefined;
  for (const route of table) {
    const matches =
      route.prefix === true ? path.startsWith(route.path) : path === route.path;
    if (!matches) {
      continue;
    }
    if (route.method === method) {
      return { route };
    }
    if (route.method === "GET" && route.auth === "public") {
      headFallback ??= route;
      allow.add("HEAD");
    }
    allow.add(route.method);
  }
  if (method === "HEAD" && headFallback !== undefined) {
    return { route: headFallback };
  }
  if (allow.size === 0) {
    return undefined;
  }
  return { allow: [...allow].sort() };
}
