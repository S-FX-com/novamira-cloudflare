// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The composition root of the Workspace Durable Object: the real service layer
 * (egress policy, hosting client factories, job engine, dashboard application,
 * MCP handler) plugged into the `[CREATE_SERVICES]` seam of `workspace.ts`.
 *
 * `createWorkspaceServices(deps, options?)` runs **once per Durable Object
 * instance** (the shell calls the seam once, inside `blockConcurrencyWhile`), so
 * everything built here is a per-instance singleton: the provider token cache,
 * the egress concurrency budgets, the sites service, the MCP rate limiter.
 *
 * ## Wiring decisions (each one is pinned by `test/cloudflare-composition-*`)
 *
 * **Fetch.** The platform `fetch` is reached ONLY through a free-function
 * closure (`(input, init) => fetch(input, init)`; workerd throws `Illegal
 * invocation` when the global is called as a method of another object, so it is
 * never stored and called as `obj.fetch(...)`). The raw closure is handed to the
 * hosting factory, which wraps it itself, once per provider kind, in the egress
 * policy (`createProviderFetch` for the API client, `createTransferFetch` for the
 * plugin archive, the provider upload host and a member's site) and audits
 * through `options.audit`. Wrapping it here as well would double the
 * concurrency limiter and every audit event, so it is not. Only the provisioning
 * seam is wrapped here (`createSiteFetch`). `options.baseFetch` replaces the
 * platform edge for tests: the real guard, client, adapters, stores and engine
 * all run above it.
 *
 * **Two hosting factories, one token cache.** The job engine composes
 * `historyClient(guard(raw))` itself (history.begin awaited, then the
 * at-most-once intent, then the provider), so it gets an UNDECORATED factory: a
 * decorated one would journal every request twice. The dashboard and MCP get a
 * factory decorated with the history journal for their own provider reads and
 * actions (cache clear, logs, validation), the way `src/web/server.ts` composed
 * it. Both share ONE `ProviderTokenCache` and one durable receipt store, so a
 * token exchanged by one client is reused by the next whichever factory built it.
 * (Each factory keeps its own per-kind concurrency budget, so a kind can have up
 * to two budgets in flight; the bound is still finite.) The decorated factory's
 * journal channel follows the actor: a job's own actor, else the request's.
 *
 * **Credentials** are `stored` references only: the resolver reads the core
 * credential store and nothing else (no environment, no file), and the factory
 * is given no environment.
 *
 * **Sites.** ONE sites service, on `runtime.inventory`, is shared by the
 * dashboard app and the saved-push service's environment-label resolver. The
 * providers service invalidates THROUGH it (`onMutated` -> `sites.invalidate`):
 * invalidating the inventory directly would keep the snapshots, so after a
 * credential change `/sites` would paint the old account's sites.
 *
 * **Actor.** The core stores' actor getter (history `begin`, config
 * `created_by`) is `currentJobActor() ?? requestActor()`: an alarm-run job has no
 * request, so its own actor wins. The request actor is the Workspace shell's
 * `AsyncLocalStorage` around `dashboard.handle` / `mcp.handle`; `deps.runAs` (the
 * MCP handler's `runAs`) and `deps.currentActor` read the same context.
 *
 * **Alarm.** `engine.runAlarm` is the job engine's, plus the history sweep:
 * `SqlHistoryJournal.sweepStaleRunning` is not driven by the engine, and a
 * Durable Object that was evicted mid-job leaves its journal workflow `running`
 * forever (which retention never evicts, so enough of them wedge the 500-row
 * mutation block). The sweep runs at boot and around every alarm, throttled,
 * never throwing. A workflow is LIVE (never swept) while a job of this
 * workspace in `queued`, `running` or `observing` carries its id: a restore or
 * push keeps its workflow `running` through a 24 h observation. The sweep is
 * deliberately not part of `nextWakeAt`: it never arms an alarm of its own, and
 * a stuck workflow is found by the next boot or the next alarm for any reason.
 *
 * **Kill switch.** The Workspace's `killPrincipal` disables first and then calls
 * `engine.cancelJobsFor(principalKey)`, which aborts the running jobs of that
 * principal (each runner settles its own job; nothing is re-sent).
 * `engine.interruptOrphans()` runs at boot before the shell's own pass, so its
 * `job.interrupted` audit rows are written.
 *
 * **Dashboard.** `sourceUrl` is `env.SOURCE_URL`, else {@link DEFAULT_SOURCE_URL}
 * (the value of wrangler.jsonc's `SOURCE_URL`, pinned by a test); `publicOrigin`
 * is the validated `PUBLIC_ORIGIN`; `waitUntil` is `ctx.waitUntil`, so a client
 * that disconnects mid-save does not abandon the work; the app-wide SSE ceiling
 * is ten minutes, above the 310 s provider timeout (a time-limit close aborts
 * `request.signal`, so it must never cut a mutation short).
 *
 * **MCP.** `grants.isGrantActive` is the strongly consistent check (grant in the
 * index, same principal, not expired, `principals.isActive(key, grant.createdAt)`);
 * `allowedOrigins` is `mcp.allowedOrigins`, the SAME list the Worker's bridge
 * uses; tool calls are rate limited per grant (`DEFAULT_TOOL_LIMITS`).
 *
 * **Audit.** Egress events carry host, port and outcome only. The audit table
 * keeps 20,000 rows (newest win) and also holds the kill-switch evidence, so
 * routine events must not crowd it: blocked and failed egress and every
 * non-read or failed MCP tool call get their own row (rate limited), while
 * successful egress and successful reads are COUNTED and written as a summary
 * row every few minutes (and at the end of each alarm). A write that fails is
 * logged and dropped, never thrown into a request.
 */

import { currentJobActor } from "./jobs/actor-context.js";
import { actorKey, type Actor } from "./actor.js";
import { parseAuthConfig } from "./auth/config.js";
import { createSiteFetch, type EgressEvent } from "./egress/index.js";
import { createDoReceiptStore } from "./do/receipt-store.js";
import type { Clock } from "./do/stores/runtime-util.js";
import { createJobEngine } from "./jobs/engine.js";
import { parseMcpOAuthConfig } from "./mcp/config.js";
import { emit, errorName, type LogEvent } from "./worker/log.js";
import type {
  WorkspaceEngine,
  WorkspaceServiceDeps,
  WorkspaceServices,
} from "./workspace-core.js";
import {
  createCredentialResolver,
  type CredentialResolver,
} from "../credentials/resolve.js";
import {
  createHostingClientFactory,
  type HostingClientFactory,
  type HostingClientFactoryOptions,
  type ProviderRegistry,
} from "../hosting/factory.js";
import { PROVIDER_REGISTRY } from "../hosting/providers/index.js";
import { ProviderTokenCache } from "../hosting/token-cache.js";
import { historyClient } from "../history/client.js";
import type { HistoryChannel } from "../history/entry.js";
import { createMcpHandler, type McpHandlerEvent } from "../mcp/handler.js";
import { DEFAULT_TOOL_LIMITS, createRateLimiter } from "../mcp/rate-limit.js";
import type { HttpFetch } from "../provisioning/http.js";
import { VERSION } from "../version.js";
import { createDashboardApp } from "../web/app.js";
import { createProviderService } from "../web/services/providers.js";
import { createPushExecutionService } from "../web/services/push-execution.js";
import { createRestoreService } from "../web/services/restore.js";
import { createSetupJobService } from "../web/services/setup-jobs.js";
import { createSitesService } from "../web/services/sites.js";

/**
 * The AGPL section 13 source link shown on the About page when `SOURCE_URL` is
 * not set. It equals wrangler.jsonc's `vars.SOURCE_URL` (a test pins that).
 */
export const DEFAULT_SOURCE_URL =
  "https://github.com/s-fx-com/novamira-cloudflare";

/** Closes any event stream that runs this long: above the 310 s provider timeout. */
export const DASHBOARD_SSE_MAX_MS = 10 * 60 * 1000;

/** A journal workflow with no fresh row for this long, and no live job, is swept. */
export const HISTORY_STALE_AFTER_MS = 30 * 60 * 1000;
/** The history sweep runs at most this often (boot excepted). */
export const HISTORY_SWEEP_MIN_INTERVAL_MS = 60 * 1000;
/** Routine audit events are summarised this often. */
export const AUDIT_SUMMARY_INTERVAL_MS = 5 * 60 * 1000;

/** Individually audited egress refusals and failures: at most this many per window. */
const EGRESS_ROWS_PER_WINDOW = 60;
const EGRESS_WINDOW_MS = 10 * 60 * 1000;
/** Distinct summary keys kept in memory before the oldest summary is flushed. */
const SUMMARY_MAX_KEYS = 64;

export interface WorkspaceServiceOptions {
  /**
   * The platform edge. Default: a free-function closure over the global
   * `fetch`. Tests inject a fake HERE and keep everything above it real.
   */
  readonly baseFetch?: typeof fetch;
  /** Provider constructors. Default: every real adapter. */
  readonly registry?: ProviderRegistry;
  /** Default: `env.SOURCE_URL`, then {@link DEFAULT_SOURCE_URL}. */
  readonly sourceUrl?: string;
  /** Default: HQ's version. */
  readonly version?: string;
  /** Engine test seams (fake time, caps, deadline). */
  readonly engine?: Partial<
    Pick<
      Parameters<typeof createJobEngine>[0],
      | "sleep"
      | "caps"
      | "deadlineMs"
      | "tickMs"
      | "heartbeatMs"
      | "graceMs"
      | "claimMarginMs"
      | "observeWindowMs"
      | "executors"
    >
  >;
  /** Hosting factory test seams (retry, timeouts). */
  readonly http?: HostingClientFactoryOptions["http"];
  readonly historySweep?: {
    readonly maxAgeMs?: number;
    readonly minIntervalMs?: number;
  };
  readonly sseMaxDurationMs?: number;
  /** Replace the dashboard's `setupPollMs` (tests). */
  readonly setupPollMs?: number;
}

/** What the composition exposes beyond the seam, for tests and diagnostics. */
export interface WorkspaceComposition extends WorkspaceServices {
  readonly parts: {
    /** The factory the job engine uses: NOT decorated. */
    readonly engineHosting: HostingClientFactory;
    /** The factory the dashboard and MCP use: history-decorated. */
    readonly hosting: HostingClientFactory;
    readonly resolver: CredentialResolver;
    readonly tokenCache: ProviderTokenCache;
    /** The guarded fetch handed to provisioning (any public https host on 443). */
    readonly siteFetch: HttpFetch;
    readonly sweepHistory: (force?: boolean) => Promise<number>;
    readonly flushAudit: () => void;
  };
}

/* -------------------------------------------------------------------------- */
/* Audit helpers                                                               */
/* -------------------------------------------------------------------------- */

interface Summary {
  readonly kind: string;
  readonly detail: Readonly<Record<string, string | number>>;
  count: number;
}

/**
 * Counts routine events and writes them as one summary row per distinct detail
 * every {@link AUDIT_SUMMARY_INTERVAL_MS}. Per instance and in memory: an
 * eviction loses at most one interval of counts, never a refusal or a mutation
 * (those are written individually).
 */
function createSummaries(
  write: (kind: string, detail: Record<string, unknown>) => void,
  now: Clock,
): { count(kind: string, detail: Summary["detail"]): void; flush(): void } {
  const summaries = new Map<string, Summary>();
  let last = now();
  const flush = (): void => {
    last = now();
    const pending = [...summaries.values()];
    summaries.clear();
    for (const summary of pending) {
      write(summary.kind, { ...summary.detail, count: summary.count });
    }
  };
  return {
    count(kind, detail) {
      const key = `${kind}\u0000${JSON.stringify(detail)}`;
      const existing = summaries.get(key);
      if (existing === undefined) {
        if (summaries.size >= SUMMARY_MAX_KEYS) flush();
        summaries.set(key, { kind, detail, count: 1 });
      } else {
        existing.count += 1;
      }
      if (now() - last >= AUDIT_SUMMARY_INTERVAL_MS) flush();
    },
    flush,
  };
}

/* -------------------------------------------------------------------------- */
/* The composition                                                             */
/* -------------------------------------------------------------------------- */

export function createWorkspaceServices(
  deps: WorkspaceServiceDeps,
  options: WorkspaceServiceOptions = {},
): WorkspaceComposition {
  const { core, runtime, now, log } = deps;
  const auth = parseAuthConfig(deps.env);
  const mcp = parseMcpOAuthConfig(deps.env, auth.origin);
  const sourceUrl =
    options.sourceUrl ??
    (typeof (deps.env as { SOURCE_URL?: unknown }).SOURCE_URL === "string" &&
    (deps.env as { SOURCE_URL: string }).SOURCE_URL !== ""
      ? (deps.env as { SOURCE_URL: string }).SOURCE_URL
      : DEFAULT_SOURCE_URL);
  const version = options.version ?? VERSION;

  /* ---- audit ------------------------------------------------------------- */

  const appendAudit = (
    actor: Actor | "system",
    kind: string,
    subject?: string,
    detail?: unknown,
  ): void => {
    try {
      runtime.audit.append({
        actor,
        kind,
        ...(subject === undefined ? {} : { subject }),
        ...(detail === undefined ? {} : { detail }),
      });
    } catch (error) {
      emit(log, {
        event: "audit.failed",
        kind,
        errorName: errorName(error),
      });
    }
  };
  const summaries = createSummaries((kind, detail) => {
    appendAudit("system", kind, undefined, detail);
  }, now);

  let egressWindowStart = now();
  let egressRows = 0;
  const onEgress = (event: EgressEvent): void => {
    if (event.outcome === "ok") {
      summaries.count("egress.summary", {
        purpose: event.purpose,
        host: event.host,
        port: event.port,
      });
      return;
    }
    const at = now();
    if (at - egressWindowStart >= EGRESS_WINDOW_MS || at < egressWindowStart) {
      egressWindowStart = at;
      egressRows = 0;
    }
    if (egressRows >= EGRESS_ROWS_PER_WINDOW) return;
    egressRows += 1;
    appendAudit("system", `egress.${event.outcome}`, event.host, {
      purpose: event.purpose,
      port: event.port,
      ...(event.status === undefined ? {} : { status: event.status }),
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    });
  };

  /* ---- fetch and hosting ------------------------------------------------- */

  // A free-function closure, resolved at call time: never `obj.fetch(...)`.
  const baseFetch: typeof fetch =
    options.baseFetch === undefined
      ? (input, init) => fetch(input, init)
      : (
          (injected) => (input, init) =>
            injected(input, init)
        )(options.baseFetch);

  // Provisioning's seam: any public https host on 443, nothing else. (The
  // factory wraps its own provider and transfer fetches; see the header.)
  const siteFetch: HttpFetch = createSiteFetch<HttpFetch>(
    (input, init) => baseFetch(input, init),
    { audit: onEgress },
  );

  const tokenCache = new ProviderTokenCache();
  const receipts = createDoReceiptStore(runtime.receipts);
  const resolver = createCredentialResolver({ store: core.credentials });
  const registry = options.registry ?? PROVIDER_REGISTRY;
  const common: HostingClientFactoryOptions = {
    store: core.config,
    registry,
    resolver,
    receipts,
    tokenCache,
    audit: onEgress,
    transferFetch: baseFetch,
    http: {
      ...options.http,
      fetch: baseFetch,
      onDiagnostic: (diagnostic) => {
        if (diagnostic.phase !== "failure") return;
        emit(log, {
          event: "http.failure",
          method: diagnostic.method,
          origin: diagnostic.origin,
          attempt: diagnostic.attempt,
          status: diagnostic.status ?? null,
          code: diagnostic.code ?? null,
          cause: diagnostic.cause ?? null,
        });
      },
    },
  };
  const channel = (): HistoryChannel =>
    currentJobActor()?.channel ?? deps.currentActor()?.channel ?? "dashboard";
  const engineHosting = createHostingClientFactory(common);
  const hosting = createHostingClientFactory({
    ...common,
    decorateClient: (client, profile) =>
      historyClient(client, profile, core.history, channel),
  });

  /* ---- engine ------------------------------------------------------------ */

  const engine = createJobEngine({
    config: core.config,
    hosting: engineHosting,
    stores: {
      confirmations: runtime.confirmations,
      jobs: runtime.jobs,
      principals: runtime.principals,
      grants: runtime.grants,
      audit: runtime.audit,
      history: core.history,
      ledger: runtime.ledger,
      maintenance: runtime.maintenance,
    },
    fetch: siteFetch,
    keyRing: deps.keyRing,
    workspaceId: deps.workspaceId,
    wake: () => {
      // The engine's port is synchronous; the shell's is a promise.
      deps.wake().catch((error: unknown) => {
        emit(log, {
          event: "engine.wake_failed",
          errorName: errorName(error),
        });
      });
    },
    now,
    random: deps.random,
    onError: (where, error) => {
      emit(log, {
        event: "engine.error",
        where,
        errorName: errorName(error),
      });
    },
    ...options.engine,
  });

  /* ---- history sweep ----------------------------------------------------- */

  const sweepMaxAge = options.historySweep?.maxAgeMs ?? HISTORY_STALE_AFTER_MS;
  const sweepEvery =
    options.historySweep?.minIntervalMs ?? HISTORY_SWEEP_MIN_INTERVAL_MS;
  let lastSweep = Number.NEGATIVE_INFINITY;
  const sweepHistory = async (force = false): Promise<number> => {
    const at = now();
    if (!force && at >= lastSweep && at - lastSweep < sweepEvery) return 0;
    lastSweep = at;
    try {
      // Live = a job that can still be working on (or observing) the workflow.
      const live = new Set<string>();
      for (const job of runtime.jobs.list({
        status: ["queued", "running", "observing"],
        limit: 500,
      })) {
        if (job.workflowId !== null) live.add(job.workflowId);
      }
      const result = await core.history.sweepStaleRunning(at, sweepMaxAge, {
        isLive: (workflowId) => live.has(workflowId),
      });
      if (result.workflowIds.length > 0) {
        appendAudit("system", "history.swept", undefined, {
          workflows: result.workflowIds.length,
          entries: result.entries,
        });
      }
      return result.workflowIds.length;
    } catch (error) {
      emit(log, { event: "history.sweep_failed", errorName: errorName(error) });
      return 0;
    }
  };

  const workspaceEngine: WorkspaceEngine = {
    operations: engine.operations,
    interruptOrphans() {
      const interrupted = engine.interruptOrphans();
      // Synchronous part runs now; the (already resolved) promise is dropped.
      void sweepHistory(true);
      return interrupted;
    },
    cancelJobsFor: (principalKey) => engine.cancelJobsFor(principalKey),
    nextWakeAt: () => engine.nextWakeAt(),
    async runAlarm() {
      await sweepHistory();
      try {
        await engine.runAlarm();
      } finally {
        await sweepHistory();
        summaries.flush();
      }
    },
  };

  /* ---- dashboard --------------------------------------------------------- */

  const sites = createSitesService({
    store: core.config,
    hosting,
    inventory: runtime.inventory,
    now,
  });
  const providers = createProviderService({
    store: core.config,
    hosting,
    credentials: () => Promise.resolve(core.credentials),
    // Through the sites service (NOT `inventory.invalidate()`, which keeps the
    // snapshots). Accepts the change a newer providers service may pass.
    onMutated: (change?: { readonly profile?: string }) => {
      sites.invalidate(change);
    },
  });
  const setupJobs = createSetupJobService({ operations: engine.operations });
  const pushExecution = createPushExecutionService({
    operations: engine.operations,
    config: core.config,
  });
  const restore = createRestoreService({
    operations: engine.operations,
    hosting,
  });
  const dashboard = createDashboardApp({
    config: core.config,
    history: core.history,
    hosting,
    inventory: runtime.inventory,
    acknowledgements: runtime.acknowledgements,
    version,
    sourceUrl,
    publicOrigin: auth.origin,
    now,
    providers,
    setupJobs,
    pushExecution,
    restore,
    sites,
    sseMaxDurationMs: options.sseMaxDurationMs ?? DASHBOARD_SSE_MAX_MS,
    waitUntil: (work) => {
      deps.waitUntil(work);
    },
    ...(options.setupPollMs === undefined
      ? {}
      : { setupPollMs: options.setupPollMs }),
    onDiagnostic: (label, payload) => {
      const record =
        typeof payload === "object" && payload !== null
          ? (payload as Record<string, unknown>)
          : {};
      // The code and status only: a path can carry an identifier.
      const event: LogEvent = {
        event: "dashboard.diagnostic",
        label,
        ...(typeof record.code === "string" ? { code: record.code } : {}),
        ...(typeof record.status === "number" ? { status: record.status } : {}),
        ...(typeof record.method === "string" ? { method: record.method } : {}),
      };
      emit(log, event);
    },
  });

  /* ---- MCP --------------------------------------------------------------- */

  const grantActive = (actor: Actor): boolean => {
    try {
      if (actor.grantId === undefined) return false;
      const key = actorKey(actor);
      const grant = runtime.grants.get(actor.grantId);
      if (grant?.principalKey !== key) return false;
      if (grant.expiresAt !== null && grant.expiresAt <= now()) return false;
      return runtime.principals.isActive(key, grant.createdAt);
    } catch {
      return false;
    }
  };
  const onMcpEvent = (event: McpHandlerEvent): void => {
    if (event.type === "internal_error") {
      appendAudit("system", "mcp.internal_error", undefined, {
        errorName: event.errorName,
      });
      return;
    }
    if (event.outcome === "ok" && event.scope === "hq:read") {
      summaries.count("mcp.read_summary", {
        oid: event.oid,
        clientId: event.clientId,
        tool: event.tool,
      });
      return;
    }
    let actor: Actor;
    try {
      actor = {
        oid: event.oid,
        tid: event.tid,
        channel: "mcp",
        clientId: event.clientId,
        grantId: event.grantId,
      };
      actorKey(actor);
    } catch {
      return;
    }
    appendAudit(actor, "mcp.tool_call", event.tool, {
      scope: event.scope,
      outcome: event.outcome,
      ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
    });
  };
  const mcpHandler = createMcpHandler({
    history: core.history,
    store: core.config,
    hosting,
    ops: engine.operations,
    version,
    publicOrigin: auth.origin,
    allowedOrigins: mcp.allowedOrigins,
    grants: { isGrantActive: (actor) => Promise.resolve(grantActive(actor)) },
    runAs: deps.runAs,
    toolRateLimiter: createRateLimiter({ rules: DEFAULT_TOOL_LIMITS, now }),
    onEvent: onMcpEvent,
  });

  return {
    dashboard,
    mcp: mcpHandler,
    engine: workspaceEngine,
    parts: {
      engineHosting,
      hosting,
      resolver,
      tokenCache,
      siteFetch,
      sweepHistory,
      flushAudit: () => {
        summaries.flush();
      },
    },
  };
}
