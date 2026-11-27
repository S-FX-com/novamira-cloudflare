// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The web layer's public surface.
 *
 * `src/web/` runs the hosting services — the config repository,
 * `HostingClientFactory`, `src/provisioning/` — with no command framework, no
 * child process and no `node:` module in the graph: it is a Web `Request` in and
 * a Web `Response` out, and makes provider requests and nothing else.
 *
 * Deliberately not re-exported: `unsafeRawHtml` (it has zero call sites outside
 * `html.ts` and should keep them), and every `@starfederation/datastar-sdk`
 * type (`sse.ts` is the one place the SDK is imported, and its wrapper is the
 * only shape that leaves).
 */

export {
  createAppServices,
  createDashboardApp,
  createRouteContext,
  MIN_CSRF_TOKEN_LENGTH,
  type DashboardApp,
  type DashboardAppDependencies,
  type DashboardAppServices,
} from "./app.js";

export { constantTimeEqual } from "./constant-time.js";
export {
  toWebResponse,
  type ResponseAdapterOptions,
} from "./response-adapter.js";

export {
  createRouteTable,
  matchRoute,
  pageForPath,
  DEFERRED_ROUTES,
  PAGE_ROUTE_PATHS,
  type DeferredRoute,
  type HttpMethod,
  type Route,
  type RouteAuth,
  type RouteContext,
  type RouteHandler,
  type RouteMatch,
} from "./routes.js";

export {
  htmlResponse,
  httpStatusFor,
  jsonFailure,
  jsonSuccess,
  HTML_CACHE_CONTROL,
  HTML_CONTENT_TYPE,
  JSON_CONTENT_TYPE,
  SECURITY_HEADERS,
  type DashboardResponse,
} from "./responses.js";

export {
  dashboardRequestFrom,
  isBodyTooLarge,
  readSignals,
  MAX_REQUEST_BODY_BYTES,
  type DashboardRequest,
} from "./request.js";

export {
  parsePushForm,
  parseProviderForm,
  parseSetup,
  parseSiteBrowser,
  readQuerySignals,
  MAX_QUERY_SIGNAL_BYTES,
  type PushFormInput,
  type ProviderFormInput,
  type SetupInput,
  type SiteBrowserInput,
} from "./signals-input.js";

export { patchPage, patchToast, type PagePatch } from "./patch.js";

export {
  createPushService,
  createProviderService,
  createMemoryRemovalPlans,
  createStoredRemovalPlans,
  createSetupJobService,
  acknowledgementFor,
  createSitesService,
  restrictToProfiles,
  SITES_CACHE_TTL_MS,
  type AcknowledgementPort,
  type AppAcknowledgement,
  type InventoryPort,
  type InventoryRecord,
  type PushService,
  type EnvResolution,
  type EnvResolver,
  type ProviderMutation,
  type ProviderRemovalPlan,
  type ProviderRemovalPlans,
  type ProviderService,
  type ProviderServiceOptions,
  type RemovalConfirmationStore,
  type SetupJobEvent,
  type SetupJobService,
  type SetupJobSnapshot,
  type SetupJobStatus,
  type SiteGroup,
  type SitesResult,
  type SitesService,
} from "./services/index.js";

export {
  connCellId,
  SSE_PATCH_FRAGMENTS,
  type ConnCellId,
  type PatchFragment,
  type PatchMode,
  type PatchSelectorId,
  type StaticPatchSelectorId,
} from "./patches.js";

export {
  streamSse,
  type SseHandler,
  type SsePatchTarget,
  type SseStream,
  type SseStreamOptions,
} from "./sse.js";

export {
  assertSignalPath,
  connCheckingSignal,
  defaultDashboardSignals,
  defaultPushFormSignals,
  defaultProviderFormSignals,
  dynamicSignalPath,
  providerDetailsSignal,
  toSignalRecord,
  ALL_PROFILES_SENTINEL,
  type DashboardSignals,
  type SignalPath,
} from "./signals.js";

export {
  renderDocument,
  renderMain,
  renderNav,
  renderNotice,
  renderSidebar,
  renderToast,
  type DocumentInput,
} from "./views/layout.js";

export { renderPageBody, type PageModel } from "./views/pages.js";

export { renderHowToUsePage } from "./views/how-to-use.js";

export {
  pageConnState,
  renderConnCell,
  renderProviderFlash,
  renderProviderForm,
  renderProvidersPage,
  renderProviderRow,
  renderProviderTable,
  type ProviderConnState,
  type ProvidersPageModel,
} from "./views/providers.js";

export {
  renderSitesPage,
  renderSitesResult,
  renderSitesStatus,
  type SitesResultView,
} from "./views/sites.js";

export {
  pushesStatusLine,
  pushScopeSummary,
  renderPushNewPage,
  renderPushesPage,
  type PushNewView,
  type WarmSitesView,
} from "./views/pushes.js";

export {
  humanizeSetupError,
  renderSetupPage,
  renderSetupWork,
  renderSetupWorkBody,
  setupViewForJob,
  type SetupView,
} from "./views/setup.js";

export {
  parseSetupJobPath,
  SETUP_JOBS_PREFIX,
  SETUP_POLL_MS,
} from "./handlers/setup.js";

export {
  pushView,
  environmentPushSupported,
  hostingProfileView,
  providerLabelFor,
  statusClass,
  DASHBOARD_PAGES,
  EMPTY_NOTICE,
  type ConfigView,
  type DashboardNotice,
  type DashboardPage,
  type PushView,
  type HostingProfileView,
  type NoticeLevel,
} from "./views/types.js";

export { renderHtml, type Html } from "./html.js";
