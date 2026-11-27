// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Workspace Durable Object, without the platform class (DESIGN §2, §4).
 *
 * This module is pure: it has no `cloudflare:workers` import, so `node --test`
 * drives it over `node:sqlite` with a fake alarm slot. `workspace.ts` is the
 * thin `class Workspace extends DurableObject` that wires `ctx` and `env` in.
 *
 * What the Durable Object does, and what it deliberately does not:
 *
 * - **Boot** (`bootWorkspace`, called under `blockConcurrencyWhile`): parse the
 *   auth configuration (for the session key), load the master-key ring, run the
 *   migrations, build the core and runtime stores, build the services, interrupt
 *   the jobs a dead predecessor left `running`, and arm the alarm if work is
 *   due. A boot failure does not throw (that would reset the object on every
 *   request): the handle answers `503` and refuses every RPC until a fix and a
 *   redeploy replace it.
 * - **`fetch`** is the only way dashboard and MCP traffic arrives. It verifies
 *   the signed actor headers first (a missing, stale, future or forged actor is
 *   `401`), then resolves the *session* from its own table: the Worker only
 *   proved the cookie's MAC. Idle 2 h, absolute 10 h, a re-validation due every
 *   60 min, revocation and a disabled principal are all decided here, and
 *   answered with one internal verdict header the Worker translates
 *   (`worker/internal.ts`). The handlers never see a cookie, an `Authorization`
 *   header or an `x-hq-*` header.
 * - **RPC** (`SessionRpc`, `GrantRpc` of `workspace-port.ts`) is session and
 *   grant bookkeeping with audit rows. The admin kill switch is the
 *   `killPrincipal` RPC only; no public route exists for it.
 * - **`alarm`** runs the engine, then the maintenance sweep, then re-arms the
 *   single alarm slot from what is due next, in a `finally`, never throwing, with
 *   a floor and an exponential backoff so a failing engine cannot spin.
 *
 * The dashboard application, the MCP handler and the job engine are plugged in
 * through `createServices` (the default answers `503` and runs nothing).
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { actorKey, parseActorKey, type Actor } from "./actor.js";
import {
  csrfTokenFor,
  isSessionId,
  parseAuthConfig,
  sessionIdDigest,
  verifyActorHeaders,
  type AuthConfig,
} from "./auth/index.js";
import { isLoginHint } from "./auth/entra.js";
import { CredentialCryptoError } from "./do/crypto/errors.js";
import { loadKeyRing, type KeyRing } from "./do/crypto/index.js";
import { MIGRATIONS } from "./do/migrations/index.js";
import { runMigrations, type Migration, type SqlStore } from "./do/sql.js";
import { createCoreStores, type CoreStores } from "./do/stores/core-stores.js";
import type { ActorIdentity } from "./do/stores/core-types.js";
import { currentJobActor } from "./jobs/actor-context.js";
import {
  createRuntimeStores,
  type RuntimeStores,
} from "./do/stores/runtime-stores.js";
import {
  earliest,
  randomBase64Url,
  type Clock,
} from "./do/stores/runtime-util.js";
import type { RandomBytes } from "./auth/encoding.js";
import { SESSION_TOUCH_INTERVAL_MS } from "./do/stores/sessions.js";
import { AuthConfigError } from "./auth/errors.js";
import { McpConfigError } from "./mcp/config.js";
import type {
  CreateSessionResult,
  DashboardAppPort,
  GrantRegistration,
  KillPrincipalReport,
  McpHandlerPort,
  RegisterGrantResult,
  WorkspaceRpc,
} from "./workspace-port.js";
import {
  AUTH_VERDICT_HEADER,
  LOGIN_HINT_HEADER,
  type AuthVerdict,
} from "./worker/internal.js";
import type { AdminSessionResult, AdminSessionRpc } from "./worker/admin.js";
import { emit, errorName, noopSink, type LogSink } from "./worker/log.js";
import { newCorrelationId, jsonError } from "./worker/responses.js";
import { WORKSPACE_ID } from "./worker/workspace-id.js";

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

/** An alarm is never armed closer than this to now: no hot loop on a stuck engine. */
export const ALARM_MIN_DELAY_MS = 50;
/** After a failed alarm run the next one waits `BASE * 2^(failures-1)`, capped. */
export const ALARM_BACKOFF_BASE_MS = 1_000;
export const ALARM_BACKOFF_MAX_MS = 5 * 60 * 1_000;
/** After this many failed runs in a row with nothing due, stop re-arming. */
export const ALARM_MAX_IDLE_RETRIES = 3;
/**
 * An engine that does not throw but keeps reporting work that is already
 * overdue (it is not making progress) would re-arm every `ALARM_MIN_DELAY_MS`.
 * After this many consecutive such runs the delay doubles per run, up to the cap.
 */
export const ALARM_OVERDUE_GRACE_RUNS = 20;
export const ALARM_OVERDUE_MAX_MS = 30 * 1_000;
/** `fetch` re-checks that an alarm is armed when work is due at most this often. */
export const WATCHDOG_INTERVAL_MS = 60 * 1_000;
/** In-memory session-touch throttle entries kept before the table is pruned. */
const TOUCH_CACHE_MAX = 512;
/** A grant created before this was almost certainly given in seconds, not ms. */
const MIN_PLAUSIBLE_GRANT_MS = 100_000_000_000;

export function isMcpPath(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/mcp/");
}

/* -------------------------------------------------------------------------- */
/* Seams                                                                       */
/* -------------------------------------------------------------------------- */

export interface WorkspaceEngine {
  /** Run everything that is due: queued jobs, polls, cleanup. Must honour its own deadline. */
  runAlarm(): Promise<void>;
  /** The earliest time the engine needs the alarm, or `null`. */
  nextWakeAt(): number | null;
  /**
   * Called once at boot, BEFORE the shell's own `jobs.interruptOrphans()`: the
   * engine interrupts (and audits, `job.interrupted`) the running jobs a dead
   * instance left behind. Returns the ids it interrupted.
   */
  interruptOrphans(): readonly string[] | undefined;
  /**
   * The kill switch's job step: abort every job THIS instance is running for
   * `principalKey`. Optional so an engine that runs nothing needs no stub.
   */
  cancelJobsFor?(principalKey: string): readonly string[];
  /** The engine's operations surface; opaque to the shell. */
  readonly operations: unknown;
}

export interface WorkspaceServices {
  readonly dashboard: DashboardAppPort;
  readonly mcp: McpHandlerPort;
  readonly engine: WorkspaceEngine;
}

export interface WorkspaceServiceDeps {
  readonly sql: SqlStore;
  readonly core: CoreStores;
  readonly runtime: RuntimeStores;
  readonly keyRing: KeyRing;
  readonly workspaceId: string;
  readonly now: Clock;
  readonly random: RandomBytes;
  readonly log: LogSink;
  /** The Worker's bindings (non-secret settings such as `SOURCE_URL` are read from it). */
  readonly env: object;
  /** Ask for the alarm to run as soon as possible (after enqueueing a job). */
  readonly wake: () => Promise<void>;
  /** Keep work alive after a response ends (`ctx.waitUntil`); never throws. */
  readonly waitUntil: (work: Promise<unknown>) => void;
  /**
   * The actor of the request being served in this async chain (`undefined` in
   * an alarm). The core stores' actor getter reads the same context.
   */
  readonly currentActor: () => Actor | undefined;
  /** Run `run` with `actor` as the request actor (what `dashboard.handle` and `mcp.handle` run under). */
  readonly runAs: <T>(actor: Actor, run: () => Promise<T>) => Promise<T>;
}

export type CreateServices = (deps: WorkspaceServiceDeps) => WorkspaceServices;

function serviceUnavailable(): Response {
  return jsonError(
    503,
    "service_unavailable",
    "This part of the service is not available yet.",
    { retryable: true },
  );
}

/** The default services: both handlers answer 503, the engine does nothing. */
export const defaultCreateServices: CreateServices = () => ({
  dashboard: { handle: () => Promise.resolve(serviceUnavailable()) },
  mcp: { handle: () => Promise.resolve(serviceUnavailable()) },
  engine: {
    runAlarm: () => Promise.resolve(),
    nextWakeAt: () => null,
    interruptOrphans: () => undefined,
    operations: undefined,
  },
});

/** The slot of the Durable Object's storage the shell needs. */
export interface WorkspaceStorage {
  readonly sql: SqlStore;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface WorkspaceCoreDeps {
  readonly storage: WorkspaceStorage;
  /** The Worker's bindings: only `SESSION_SIGNING_KEY`, the Entra settings and `MASTER_KEY_V<n>` are read. */
  readonly env: object;
  readonly now?: Clock;
  readonly random?: RandomBytes;
  readonly log?: LogSink;
  readonly createServices?: CreateServices;
  /** `ctx.waitUntil` of the Durable Object. Defaults to dropping the work (tests). */
  readonly waitUntil?: (work: Promise<unknown>) => void;
  readonly migrations?: readonly Migration[];
  /** Identifies this instance's job claims; random per instance by default. */
  readonly ownerToken?: string;
  readonly workspaceId?: string;
  readonly subtle?: SubtleCrypto;
}

/** What the thin class (and the tests) hold. */
export interface WorkspaceHandle extends WorkspaceRpc, AdminSessionRpc {
  fetch(request: Request): Promise<Response>;
  alarm(): Promise<void>;
  wake(): Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                        */
/* -------------------------------------------------------------------------- */

const UNAVAILABLE = "workspace_unavailable";

/**
 * A Workspace that failed to boot (bad configuration, missing or malformed
 * master key, a database of another workspace). It answers `503` and refuses
 * every RPC: nothing works without a verified boot, and the object is not reset
 * in a loop.
 */
class UnavailableWorkspace implements WorkspaceHandle {
  fetch(): Promise<Response> {
    return Promise.resolve(
      jsonError(503, "service_unavailable", "The service is not available.", {
        retryable: true,
      }),
    );
  }
  alarm(): Promise<void> {
    return Promise.resolve();
  }
  wake(): Promise<void> {
    return Promise.resolve();
  }
  createSession(): Promise<CreateSessionResult> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
  destroySession(): Promise<undefined> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
  registerGrant(): Promise<RegisterGrantResult> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
  removeGrant(): Promise<void> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
  isGrantActive(): Promise<boolean> {
    // Fail closed.
    return Promise.resolve(false);
  }
  resolveAdminSession(): Promise<AdminSessionResult> {
    // Fail closed: nobody is an administrator of a workspace that did not boot.
    return Promise.resolve({ ok: false });
  }
  killPrincipal(): Promise<KillPrincipalReport> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
  enablePrincipal(): Promise<void> {
    return Promise.reject(new Error(UNAVAILABLE));
  }
}

/**
 * Build the Workspace. Never throws: a failure is logged (a closed-set class
 * name, and the *names* of misconfigured settings, never a value) and the
 * returned handle is the unavailable one.
 */
export async function bootWorkspace(
  deps: WorkspaceCoreDeps,
): Promise<WorkspaceHandle> {
  try {
    return await WorkspaceCore.create(deps);
  } catch (error) {
    emit(deps.log, {
      event: "workspace.boot_failed",
      errorName: errorName(error),
      reason:
        error instanceof CredentialCryptoError
          ? error.reason
          : error instanceof AuthConfigError || error instanceof McpConfigError
            ? error.problems.join(" | ")
            : null,
    });
    return new UnavailableWorkspace();
  }
}

/* -------------------------------------------------------------------------- */
/* The core                                                                    */
/* -------------------------------------------------------------------------- */

interface WireActorFields {
  readonly channel: "session" | "mcp";
  readonly sid?: string | undefined;
  readonly oid?: string | undefined;
  readonly tid?: string | undefined;
  readonly upn?: string | undefined;
  readonly name?: string | undefined;
  readonly clientId?: string | undefined;
  readonly grantId?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
}

function verdictResponse(
  status: 401 | 403,
  verdict: AuthVerdict,
  message: string,
  hint?: string,
): Response {
  return jsonError(status, verdict, message, {
    headers: {
      [AUTH_VERDICT_HEADER]: verdict,
      ...(hint === undefined ? {} : { [LOGIN_HINT_HEADER]: hint }),
    },
  });
}

/** The Worker's signed actor was not accepted: tagged so the Worker answers a generic 500. */
function actorRejected(): Response {
  return jsonError(401, "actor_rejected", "Request rejected.", {
    headers: { [AUTH_VERDICT_HEADER]: "actor_rejected" },
  });
}

/** The request the handlers see: no cookie, no credentials, no `x-hq-*`. */
function cleanRequest(request: Request): Request {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (
      lower === "cookie" ||
      lower === "authorization" ||
      lower.startsWith("x-hq-")
    ) {
      headers.delete(name);
    }
  }
  return new Request(request, { headers });
}

/** Remove any `x-hq-*` header an application response carried (only the shell sets them). */
function scrubApplicationResponse(response: Response): Response {
  let tainted = false;
  for (const name of response.headers.keys()) {
    if (name.toLowerCase().startsWith("x-hq-")) {
      tainted = true;
      break;
    }
  }
  if (!tainted) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith("x-hq-")) {
      headers.delete(name);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

class WorkspaceCore implements WorkspaceHandle {
  readonly #storage: WorkspaceStorage;
  readonly #sql: SqlStore;
  readonly #config: AuthConfig;
  readonly #core: CoreStores;
  readonly #runtime: RuntimeStores;
  readonly #now: Clock;
  readonly #log: LogSink;
  /** The request's verified principal, read by the core stores for attribution. */
  readonly #actors: AsyncLocalStorage<Actor>;
  readonly #services: WorkspaceServices;
  readonly #touched = new Map<string, number>();
  #alarmRunning = false;
  #wakeRequested = false;
  #failures = 0;
  #overdueStreak = 0;
  #lastWatchdogAt = Number.NEGATIVE_INFINITY;

  private constructor(parts: {
    readonly storage: WorkspaceStorage;
    readonly config: AuthConfig;
    readonly core: CoreStores;
    readonly runtime: RuntimeStores;
    readonly now: Clock;
    readonly log: LogSink;
    readonly actors: AsyncLocalStorage<Actor>;
    readonly services: WorkspaceServices;
  }) {
    this.#storage = parts.storage;
    this.#sql = parts.storage.sql;
    this.#config = parts.config;
    this.#core = parts.core;
    this.#runtime = parts.runtime;
    this.#now = parts.now;
    this.#log = parts.log;
    this.#actors = parts.actors;
    this.#services = parts.services;
  }

  /** The stores, for tests and for the services seam. Not reachable over RPC. */
  get stores(): { readonly core: CoreStores; readonly runtime: RuntimeStores } {
    return { core: this.#core, runtime: this.#runtime };
  }

  static async create(deps: WorkspaceCoreDeps): Promise<WorkspaceCore> {
    const now = deps.now ?? Date.now;
    const log = deps.log ?? noopSink;
    const sql = deps.storage.sql;
    const workspaceId = deps.workspaceId ?? WORKSPACE_ID;
    const random: RandomBytes =
      deps.random ??
      ((length) => {
        const bytes = new Uint8Array(length);
        crypto.getRandomValues(bytes);
        return bytes;
      });

    const config = parseAuthConfig(deps.env);
    const keyRing = await loadKeyRing(deps.env, deps.subtle);
    runMigrations(sql, deps.migrations ?? MIGRATIONS, now);

    // ONE request-actor context. The core stores' actor getter, the MCP
    // handler's `runAs` and `deps.currentActor()` all read it. An alarm has no
    // request, so a job's own actor (`withJobActor`) takes precedence, which is
    // what lets the history journal attribute an alarm-run job to its starter.
    const actors = new AsyncLocalStorage<Actor>();
    const identityOf = (actor: Actor | undefined): ActorIdentity | undefined =>
      actor === undefined
        ? undefined
        : {
            oid: actor.oid,
            ...(actor.upn === undefined ? {} : { upn: actor.upn }),
          };
    const core = createCoreStores({
      sql,
      keyRing,
      workspaceId,
      actor: () => identityOf(currentJobActor() ?? actors.getStore()),
      now,
      random,
      ...(deps.subtle === undefined ? {} : { subtle: deps.subtle }),
      onWarning: () => {
        emit(log, { event: "workspace.store_warning" });
      },
    });
    const runtime = createRuntimeStores(sql, {
      now,
      random,
      jobs: { ownerToken: deps.ownerToken ?? randomBase64Url(16, random) },
    });
    // The services are built before the instance (they receive `wake`, which
    // needs it), so `wake` is late-bound.
    const waker: { wake: () => Promise<void> } = {
      wake: () => Promise.resolve(),
    };
    const services = (deps.createServices ?? defaultCreateServices)({
      sql,
      core,
      runtime,
      keyRing,
      workspaceId,
      now,
      random,
      log,
      env: deps.env,
      wake: () => waker.wake(),
      waitUntil: deps.waitUntil ?? (() => undefined),
      currentActor: () => actors.getStore(),
      runAs: (actor, run) => actors.run(actor, run),
    });
    const instance = new WorkspaceCore({
      storage: deps.storage,
      config,
      core,
      runtime,
      now,
      log,
      actors,
      services,
    });
    waker.wake = () => instance.wake();
    instance.recoverOrphans();
    await instance.ensureAlarm();
    return instance;
  }

  /* ------------------------------ helpers ------------------------------- */

  #audit(
    actor: Actor | "system",
    kind: string,
    subject?: string,
    detail?: unknown,
  ): void {
    try {
      this.#runtime.audit.append({
        actor,
        kind,
        ...(subject === undefined ? {} : { subject }),
        ...(detail === undefined ? {} : { detail }),
      });
    } catch (error) {
      emit(this.#log, {
        event: "audit.failed",
        kind,
        errorName: errorName(error),
      });
    }
  }

  #readHint(sidHash: string): string | undefined {
    const [row] = this.#sql
      .exec<{ login_hint: string }>(
        "SELECT login_hint FROM session_hints WHERE sid_hash = ?",
        sidHash,
      )
      .toArray();
    return row?.login_hint;
  }

  #writeHint(sidHash: string, hint: string | undefined): void {
    if (hint === undefined || !isLoginHint(hint)) {
      return;
    }
    this.#sql.exec(
      `INSERT INTO session_hints (sid_hash, login_hint, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (sid_hash) DO UPDATE SET login_hint = excluded.login_hint, updated_at = excluded.updated_at`,
      sidHash,
      hint,
      this.#now(),
    );
  }

  #deleteHint(sidHash: string): void {
    this.#sql.exec("DELETE FROM session_hints WHERE sid_hash = ?", sidHash);
  }

  /** Delete the hints whose session the store has already swept. */
  #pruneHints(): number {
    return this.#sql
      .exec(
        `DELETE FROM session_hints
         WHERE sid_hash NOT IN (SELECT sid_hash FROM sessions)
         RETURNING sid_hash`,
      )
      .toArray().length;
  }

  #touch(digest: string, now: number): void {
    const last = this.#touched.get(digest);
    if (
      last !== undefined &&
      now >= last &&
      now - last < SESSION_TOUCH_INTERVAL_MS
    ) {
      return;
    }
    this.#runtime.sessions.touch(digest, now);
    this.#touched.set(digest, now);
    if (this.#touched.size > TOUCH_CACHE_MAX) {
      for (const [key, at] of this.#touched) {
        if (now - at >= SESSION_TOUCH_INTERVAL_MS) {
          this.#touched.delete(key);
        }
      }
      if (this.#touched.size > TOUCH_CACHE_MAX) {
        this.#touched.clear();
      }
    }
  }

  #withActor<T>(actor: Actor, run: () => Promise<T>): Promise<T> {
    return this.#actors.run(actor, run);
  }

  /**
   * Boot-time recovery of the jobs a dead predecessor left `running`. The
   * ENGINE goes first: it interrupts them and writes one `job.interrupted`
   * audit row each. The shell's own pass afterwards only catches what an
   * engine that runs nothing (the default services) left, so nothing is
   * interrupted without a trace.
   */
  recoverOrphans(): void {
    let handled: readonly string[] = [];
    try {
      handled = this.#services.engine.interruptOrphans() ?? [];
    } catch (error) {
      emit(this.#log, {
        event: "workspace.engine_orphans_failed",
        errorName: errorName(error),
      });
    }
    for (const id of this.#runtime.jobs.interruptOrphans()) {
      this.#audit("system", "job.interrupted", id);
    }
    if (handled.length > 0) {
      emit(this.#log, {
        event: "workspace.orphans_interrupted",
        count: handled.length,
      });
    }
  }

  #grantActive(grantId: string, principalKey: string): boolean {
    try {
      const grant = this.#runtime.grants.get(grantId);
      if (grant?.principalKey !== principalKey) {
        return false;
      }
      const now = this.#now();
      if (grant.expiresAt !== null && grant.expiresAt <= now) {
        return false;
      }
      return this.#runtime.principals.isActive(principalKey, grant.createdAt);
    } catch {
      return false;
    }
  }

  /* -------------------------------- fetch -------------------------------- */

  async fetch(request: Request): Promise<Response> {
    try {
      const verification = await verifyActorHeaders(
        request.headers,
        this.#config.sessionKey,
        this.#now(),
      );
      if (!verification.ok) {
        emit(this.#log, {
          event: "workspace.actor_rejected",
          reason: verification.reason,
        });
        return actorRejected();
      }
      const wire: WireActorFields = verification.actor;
      const { pathname } = new URL(request.url);
      await this.#maybeWatchdog();
      const clean = cleanRequest(request);
      const mcpRoute = isMcpPath(pathname);
      if (wire.channel === "mcp") {
        return mcpRoute
          ? await this.#handleMcp(clean, wire)
          : jsonError(403, "wrong_channel", "Request rejected.");
      }
      return mcpRoute
        ? jsonError(403, "wrong_channel", "Request rejected.")
        : await this.#handleDashboard(clean, wire);
    } catch (error) {
      const correlationId = newCorrelationId();
      emit(this.#log, {
        event: "workspace.fetch_error",
        correlationId,
        errorName: errorName(error),
      });
      return jsonError(500, "internal_error", "Something went wrong.", {
        correlationId,
      });
    }
  }

  async #handleDashboard(
    request: Request,
    wire: WireActorFields,
  ): Promise<Response> {
    const sid = wire.sid;
    if (sid === undefined || !isSessionId(sid)) {
      return actorRejected();
    }
    const digest = await sessionIdDigest(sid);
    const now = this.#now();
    const verdict = this.#runtime.sessions.lookup(digest, now);
    if (!verdict.ok) {
      switch (verdict.reason) {
        case "revalidation_due":
          return verdictResponse(
            401,
            "reauthentication_required",
            "Your sign-in needs to be re-validated.",
            this.#readHint(digest),
          );
        case "principal_disabled":
          return verdictResponse(
            403,
            "principal_disabled",
            "Access has been disabled.",
          );
        default:
          return verdictResponse(401, "session_invalid", "Sign in required.");
      }
    }
    const identity = parseActorKey(verdict.session.principalKey);
    if (identity === undefined) {
      emit(this.#log, { event: "workspace.session_row_invalid" });
      return verdictResponse(401, "session_invalid", "Sign in required.");
    }
    this.#touch(digest, now);
    const csrfToken = await csrfTokenFor(sid, this.#config.sessionKey);
    const actor: Actor = {
      oid: identity.oid,
      tid: identity.tid,
      channel: "dashboard",
      ...(verdict.session.upn === null ? {} : { upn: verdict.session.upn }),
      ...(verdict.session.name === null ? {} : { name: verdict.session.name }),
    };
    const response = await this.#withActor(actor, () =>
      this.#services.dashboard.handle(request, {
        actor,
        csrfToken,
        signal: request.signal,
      }),
    );
    return scrubApplicationResponse(response);
  }

  async #handleMcp(request: Request, wire: WireActorFields): Promise<Response> {
    const { oid, tid, clientId, grantId, scopes } = wire;
    if (
      oid === undefined ||
      tid === undefined ||
      clientId === undefined ||
      grantId === undefined ||
      scopes === undefined
    ) {
      return actorRejected();
    }
    const principalKey = actorKey({ tid, oid });
    const grant = this.#runtime.grants.get(grantId);
    // Checked on EVERY request, strongly consistent: the OAuth library's token
    // may be valid for minutes after the kill switch or a disable.
    if (
      !this.#grantActive(grantId, principalKey) ||
      grant?.clientId !== clientId ||
      !scopes.every((scope) => grant.scopes.includes(scope))
    ) {
      return jsonError(
        401,
        "grant_inactive",
        "The authorization is no longer active.",
        {
          headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
        },
      );
    }
    const actor: Actor = {
      oid,
      tid,
      channel: "mcp",
      clientId,
      grantId,
      scopes: [...scopes],
      ...(wire.upn === undefined ? {} : { upn: wire.upn }),
      ...(wire.name === undefined ? {} : { name: wire.name }),
    };
    const response = await this.#withActor(actor, () =>
      this.#services.mcp.handle(request, { actor, signal: request.signal }),
    );
    return scrubApplicationResponse(response);
  }

  /* --------------------------------- RPC --------------------------------- */

  async createSession(input: {
    readonly sid: string;
    readonly identity: {
      readonly tid: string;
      readonly oid: string;
      readonly upn?: string;
      readonly name?: string;
      readonly loginHint?: string;
      readonly roles?: readonly string[];
    };
    readonly silent: boolean;
    readonly previousSid?: string;
  }): Promise<CreateSessionResult> {
    if (!isSessionId(input.sid)) {
      throw new TypeError("createSession needs a canonical session id.");
    }
    const key = actorKey(input.identity);
    const now = this.#now();
    const digest = await sessionIdDigest(input.sid);
    const previousSid =
      input.previousSid !== undefined && isSessionId(input.previousSid)
        ? input.previousSid
        : undefined;
    const previousDigest =
      previousSid === undefined
        ? undefined
        : await sessionIdDigest(previousSid);
    const display = {
      ...(input.identity.upn === undefined ? {} : { upn: input.identity.upn }),
      ...(input.identity.name === undefined
        ? {}
        : { name: input.identity.name }),
    };
    const actor: Actor = {
      oid: input.identity.oid.toLowerCase(),
      tid: input.identity.tid.toLowerCase(),
      channel: "dashboard",
      ...display,
    };
    const sessions = this.#runtime.sessions;

    // Silent re-validation keeps the SAME session and its ORIGINAL expiry.
    if (
      input.silent &&
      previousSid !== undefined &&
      previousDigest !== undefined
    ) {
      const previous = sessions.peek(previousDigest);
      if (previous?.principalKey === key) {
        const verdict = sessions.lookup(previousDigest, now);
        if (verdict.ok || verdict.reason === "revalidation_due") {
          const renewed = sessions.markRevalidated(
            previousDigest,
            {
              ...display,
              ...(input.identity.roles === undefined
                ? {}
                : { roles: input.identity.roles }),
            },
            now,
          );
          if (renewed !== undefined) {
            this.#writeHint(previousDigest, input.identity.loginHint);
            this.#audit(actor, "session.revalidated", key);
            return {
              ok: true,
              sid: previousSid,
              expiresAt: renewed.expiresAt,
            };
          }
        }
      }
    }

    // Anything else retires the previous session and issues a new one.
    if (previousDigest !== undefined) {
      sessions.revoke(previousDigest, "replaced");
      this.#deleteHint(previousDigest);
      this.#touched.delete(previousDigest);
    }
    const created = sessions.create({
      sidHash: digest,
      identity: {
        tid: input.identity.tid,
        oid: input.identity.oid,
        ...display,
      },
      ...(input.identity.roles === undefined
        ? {}
        : { roles: input.identity.roles }),
    });
    if (!created.ok) {
      this.#audit(actor, "login.refused", key, { reason: created.reason });
      return { ok: false, reason: created.reason };
    }
    this.#writeHint(digest, input.identity.loginHint);
    this.#audit(actor, "session.login", key, {
      silent: input.silent,
      replaced: previousDigest !== undefined,
    });
    return { ok: true, sid: input.sid, expiresAt: created.session.expiresAt };
  }

  /**
   * The identity behind a LIVE session, for the Worker's admin routes: the same
   * verdict the dashboard gets (unknown, expired, idle, revoked, disabled
   * principal and a due re-validation are all "not live"). It writes nothing:
   * not even the idle-timeout touch.
   */
  async resolveAdminSession(sid: string): Promise<AdminSessionResult> {
    if (!isSessionId(sid)) {
      return { ok: false };
    }
    const verdict = this.#runtime.sessions.lookup(
      await sessionIdDigest(sid),
      this.#now(),
    );
    if (!verdict.ok) {
      return { ok: false };
    }
    const identity = parseActorKey(verdict.session.principalKey);
    if (identity === undefined) {
      return { ok: false };
    }
    return {
      ok: true,
      actor: {
        tid: identity.tid,
        oid: identity.oid,
        ...(verdict.session.upn === null ? {} : { upn: verdict.session.upn }),
        ...(verdict.session.name === null
          ? {}
          : { name: verdict.session.name }),
      },
    };
  }

  async destroySession(
    sid: string,
  ): Promise<{ readonly loginHint?: string } | undefined> {
    if (!isSessionId(sid)) {
      return undefined;
    }
    const digest = await sessionIdDigest(sid);
    const session = this.#runtime.sessions.peek(digest);
    if (session === undefined) {
      return undefined;
    }
    const hint = this.#readHint(digest);
    const revoked = this.#runtime.sessions.revoke(digest, "signed_out");
    this.#deleteHint(digest);
    this.#touched.delete(digest);
    const identity = parseActorKey(session.principalKey);
    if (revoked && identity !== undefined) {
      this.#audit(
        {
          oid: identity.oid,
          tid: identity.tid,
          channel: "dashboard",
          ...(session.upn === null ? {} : { upn: session.upn }),
        },
        "session.logout",
        session.principalKey,
      );
    }
    return hint === undefined ? {} : { loginHint: hint };
  }

  registerGrant(input: GrantRegistration): Promise<RegisterGrantResult> {
    if (
      !Number.isSafeInteger(input.createdAt) ||
      input.createdAt < MIN_PLAUSIBLE_GRANT_MS
    ) {
      return Promise.reject(
        new TypeError("registerGrant needs createdAt in milliseconds."),
      );
    }
    const key = actorKey(input.identity);
    const display = {
      ...(input.identity.upn === undefined ? {} : { upn: input.identity.upn }),
      ...(input.identity.name === undefined
        ? {}
        : { name: input.identity.name }),
    };
    const result = this.#runtime.grants.add({
      identity: {
        tid: input.identity.tid,
        oid: input.identity.oid,
        ...display,
      },
      grantId: input.grantId,
      clientId: input.clientId,
      scopes: [...input.scopes],
      createdAt: input.createdAt,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    });
    const actor: Actor = {
      oid: input.identity.oid.toLowerCase(),
      tid: input.identity.tid.toLowerCase(),
      channel: "mcp",
      clientId: input.clientId,
      grantId: input.grantId,
      scopes: [...input.scopes],
      ...display,
    };
    if (result.ok) {
      this.#audit(actor, "grant.registered", key, {
        clientId: input.clientId,
        scopes: [...input.scopes],
      });
      return Promise.resolve({ ok: true });
    }
    this.#audit(actor, "grant.refused", key, {
      clientId: input.clientId,
      reason: result.reason,
    });
    return Promise.resolve({ ok: false, reason: result.reason });
  }

  removeGrant(grantId: string): Promise<void> {
    const grant = this.#runtime.grants.get(grantId);
    if (this.#runtime.grants.remove(grantId) && grant !== undefined) {
      this.#audit("system", "grant.removed", grant.principalKey, {
        clientId: grant.clientId,
      });
    }
    return Promise.resolve();
  }

  isGrantActive(input: {
    readonly grantId: string;
    readonly principalKey: string;
  }): Promise<boolean> {
    return Promise.resolve(
      this.#grantActive(input.grantId, input.principalKey.toLowerCase()),
    );
  }

  killPrincipal(input: {
    readonly principalKey: string;
    readonly by: Actor | "system";
    readonly reason?: string;
  }): Promise<KillPrincipalReport> {
    const key = input.principalKey.toLowerCase();
    if (parseActorKey(key) === undefined) {
      return Promise.reject(
        new TypeError("killPrincipal needs a canonical tid:oid principal key."),
      );
    }
    // Disable first (sessions, grants and mutating MCP tools are cut the
    // instant this returns), then abort the jobs this instance is running for
    // the principal: each runner settles its own job (`failed` when nothing was
    // sent, `needs_verification` once anything was). Nothing is re-sent.
    const report = this.#runtime.maintenance.killPrincipal(key, {
      by: input.by,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    let cancelled: readonly string[] = [];
    try {
      cancelled = this.#services.engine.cancelJobsFor?.(key) ?? [];
    } catch (error) {
      emit(this.#log, {
        event: "workspace.cancel_jobs_failed",
        errorName: errorName(error),
      });
    }
    if (cancelled.length > 0) {
      this.#audit(input.by, "principal.jobs_cancelled", key, {
        jobs: cancelled.length,
      });
    }
    return Promise.resolve({
      principalKey: key,
      sessionsRevoked: report.sessionsRevoked,
      confirmationsDeleted: report.confirmationsDeleted,
      queuedJobsFailed: report.queuedJobsFailed.length,
      runningJobsCancelled: cancelled.length,
      grantIds: report.grantIds,
    });
  }

  enablePrincipal(input: {
    readonly principalKey: string;
    readonly by: Actor | "system";
  }): Promise<void> {
    const key = input.principalKey.toLowerCase();
    if (parseActorKey(key) === undefined) {
      return Promise.reject(
        new TypeError(
          "enablePrincipal needs a canonical tid:oid principal key.",
        ),
      );
    }
    const principal = this.#runtime.principals.enable(key);
    this.#audit(input.by, "principal.enabled", key, {
      existed: principal !== undefined,
    });
    return Promise.resolve();
  }

  /* -------------------------------- alarm -------------------------------- */

  /** The earliest time anything needs the alarm, or `null`. Never throws. */
  #dueAt(now: number): number | null {
    let engine: number | null = null;
    try {
      engine = this.#services.engine.nextWakeAt();
    } catch {
      engine = now;
    }
    let maintenance: number | null = null;
    try {
      maintenance = this.#runtime.maintenance.nextWakeAt(now);
    } catch {
      maintenance = now;
    }
    return earliest(engine, maintenance);
  }

  async wake(): Promise<void> {
    this.#wakeRequested = true;
    // New work is progress: an overdue-streak slowdown does not apply to it.
    this.#overdueStreak = 0;
    if (this.#alarmRunning) {
      // The running alarm re-arms to "now" in its `finally`.
      return;
    }
    const at = this.#now();
    const current = await this.#storage.getAlarm();
    if (current === null || current > at) {
      await this.#storage.setAlarm(at);
    }
  }

  /**
   * The watchdog: if work is due and no alarm is armed, arm one. Runs at boot
   * and (throttled) from `fetch`, so a failed re-arm, a lost alarm after a
   * deploy, or an exhausted backoff cannot strand queued work. Never throws.
   */
  async ensureAlarm(): Promise<void> {
    if (this.#alarmRunning) {
      return;
    }
    try {
      if ((await this.#storage.getAlarm()) !== null) {
        return;
      }
      const now = this.#now();
      const due = this.#dueAt(now);
      if (due === null) {
        return;
      }
      await this.#storage.setAlarm(Math.max(due, now + ALARM_MIN_DELAY_MS));
      emit(this.#log, { event: "workspace.watchdog_armed" });
    } catch (error) {
      emit(this.#log, {
        event: "workspace.watchdog_failed",
        errorName: errorName(error),
      });
    }
  }

  async #maybeWatchdog(): Promise<void> {
    const now = this.#now();
    if (
      now >= this.#lastWatchdogAt &&
      now - this.#lastWatchdogAt < WATCHDOG_INTERVAL_MS
    ) {
      return;
    }
    this.#lastWatchdogAt = now;
    await this.ensureAlarm();
  }

  async alarm(): Promise<void> {
    this.#alarmRunning = true;
    this.#wakeRequested = false;
    let failed = false;
    try {
      try {
        await this.#services.engine.runAlarm();
      } catch (error) {
        failed = true;
        emit(this.#log, {
          event: "workspace.alarm_engine_failed",
          errorName: errorName(error),
        });
      }
      try {
        const report = this.#runtime.maintenance.sweep();
        if (report.housekeeping) {
          this.#pruneHints();
        }
      } catch (error) {
        failed = true;
        emit(this.#log, {
          event: "workspace.alarm_sweep_failed",
          errorName: errorName(error),
        });
      }
    } finally {
      this.#alarmRunning = false;
      await this.#rearm(failed);
    }
  }

  /** Re-arm the single alarm slot. Never throws. */
  async #rearm(failed: boolean): Promise<void> {
    try {
      this.#failures = failed ? this.#failures + 1 : 0;
      const now = this.#now();
      const reported = this.#dueAt(now);
      const due = earliest(reported, this.#wakeRequested ? now : null);
      // New work (`wake()`) is progress; work that stays overdue run after run is not.
      const overdue =
        !this.#wakeRequested &&
        reported !== null &&
        reported <= now + ALARM_MIN_DELAY_MS;
      this.#overdueStreak = overdue ? this.#overdueStreak + 1 : 0;
      let at: number;
      if (failed) {
        if (due === null && this.#failures > ALARM_MAX_IDLE_RETRIES) {
          // Nothing is due and the engine keeps failing: stop retrying. The
          // watchdog re-arms when work appears.
          return;
        }
        const backoff = Math.min(
          ALARM_BACKOFF_MAX_MS,
          ALARM_BACKOFF_BASE_MS * 2 ** (this.#failures - 1),
        );
        at = Math.max(due ?? now, now + backoff);
      } else {
        if (due === null) {
          return;
        }
        const excess = this.#overdueStreak - ALARM_OVERDUE_GRACE_RUNS;
        const delay =
          excess <= 0
            ? ALARM_MIN_DELAY_MS
            : Math.min(ALARM_OVERDUE_MAX_MS, ALARM_MIN_DELAY_MS * 2 ** excess);
        at = Math.max(due, now + delay);
      }
      await this.#storage.setAlarm(at);
    } catch (error) {
      emit(this.#log, {
        event: "workspace.alarm_rearm_failed",
        errorName: errorName(error),
      });
    }
  }
}
