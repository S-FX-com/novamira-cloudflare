// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Workspace Durable Object class: the thin platform shell around
 * `workspace-core.ts`. With `worker.ts`, one of the only two modules that import
 * `cloudflare:workers`.
 *
 * The constructor boots the core under `blockConcurrencyWhile` (migrations, key
 * ring, stores, services, orphan interruption, watchdog), which is the one
 * legitimate use of that API here: it never spans a provider call. Everything
 * else delegates.
 *
 * **What is reachable over RPC** is exactly the {@link WorkspaceRpc} methods
 * below, which only the Worker (the sole holder of a namespace binding) can
 * call. Nothing that carries authority beyond them is a method of this class:
 * the services seam is keyed by a `symbol` (symbols cannot be called over RPC)
 * and the `env` and `ctx` fields are the platform's protected ones.
 */

import { DurableObject } from "cloudflare:workers";

import { fromDurableObjectStorage } from "./do/sql.js";
import type { Env } from "./env.js";
import { createWorkspaceServices } from "./services.js";
import { logToRuntime } from "./worker/log.js";
import {
  bootWorkspace,
  type WorkspaceHandle,
  type WorkspaceServiceDeps,
  type WorkspaceServices,
} from "./workspace-core.js";
import type {
  CreateSessionResult,
  GrantRegistration,
  KillPrincipalReport,
  RegisterGrantResult,
  WorkspaceRpc,
} from "./workspace-port.js";
import type { Actor } from "./actor.js";
import type { AdminSessionResult, AdminSessionRpc } from "./worker/admin.js";

/**
 * Where the dashboard application, the MCP handler and the job engine are
 * plugged in. The production class composes the real services
 * (`createWorkspaceServices`, `services.ts`); a test subclasses the Workspace
 * and overrides this method, either with fakes or with
 * `createWorkspaceServices(deps, { baseFetch })` to fake only the platform edge.
 * It is keyed by a symbol so it can never be called over RPC, and it must not
 * be re-exported from the Worker's main module (workerd refuses any non-class,
 * non-function export).
 */
export const CREATE_SERVICES: unique symbol = Symbol(
  "novamira.hq.createServices",
);

export class Workspace
  extends DurableObject<Env>
  implements WorkspaceRpc, AdminSessionRpc
{
  #handle: WorkspaceHandle | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const storage = ctx.storage;
    void ctx.blockConcurrencyWhile(async () => {
      this.#handle = await bootWorkspace({
        storage: {
          sql: fromDurableObjectStorage(storage),
          getAlarm: () => storage.getAlarm(),
          setAlarm: (scheduledTime) => storage.setAlarm(scheduledTime),
        },
        env,
        log: logToRuntime,
        waitUntil: (work) => {
          // Keep-alive only: a rejection is the work's own business (it has
          // settled its job or its stream already).
          ctx.waitUntil(work.catch(() => undefined));
        },
        createServices: (deps) => this[CREATE_SERVICES](deps),
      });
    });
  }

  [CREATE_SERVICES](deps: WorkspaceServiceDeps): WorkspaceServices {
    return createWorkspaceServices(deps);
  }

  #core(): WorkspaceHandle {
    if (this.#handle === undefined) {
      // Unreachable: input is blocked until the boot callback finishes.
      throw new Error("workspace_unavailable");
    }
    return this.#handle;
  }

  override fetch(request: Request): Promise<Response> {
    return this.#core().fetch(request);
  }

  override alarm(): Promise<void> {
    return this.#core().alarm();
  }

  createSession(
    input: Parameters<WorkspaceRpc["createSession"]>[0],
  ): Promise<CreateSessionResult> {
    return this.#core().createSession(input);
  }

  destroySession(
    sid: string,
  ): Promise<{ readonly loginHint?: string } | undefined> {
    return this.#core().destroySession(sid);
  }

  resolveAdminSession(sid: string): Promise<AdminSessionResult> {
    return this.#core().resolveAdminSession(sid);
  }

  registerGrant(input: GrantRegistration): Promise<RegisterGrantResult> {
    return this.#core().registerGrant(input);
  }

  removeGrant(grantId: string): Promise<void> {
    return this.#core().removeGrant(grantId);
  }

  isGrantActive(input: {
    readonly grantId: string;
    readonly principalKey: string;
  }): Promise<boolean> {
    return this.#core().isGrantActive(input);
  }

  killPrincipal(input: {
    readonly principalKey: string;
    readonly by: Actor | "system";
    readonly reason?: string;
  }): Promise<KillPrincipalReport> {
    return this.#core().killPrincipal(input);
  }

  enablePrincipal(input: {
    readonly principalKey: string;
    readonly by: Actor | "system";
  }): Promise<void> {
    return this.#core().enablePrincipal(input);
  }
}
