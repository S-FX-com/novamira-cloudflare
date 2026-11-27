// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who a job runs for.
 *
 * A job started by the dashboard or an MCP tool runs later, inside an alarm,
 * where no request (and so no request actor) exists. The history journal stamps
 * the operator on every `begin`, and it does so through an injected getter, so
 * the runner puts the job's actor in an `AsyncLocalStorage` for the duration of
 * the job and the Durable Object's getter reads it back:
 *
 * ```ts
 * actor: () => currentJobActor() ?? requestActorOrUndefined()
 * ```
 *
 * `node:async_hooks` works in workerd (docs/hosted/PROBES.md) and the store is
 * only ever read within the same async chain that set it, so it never leaks
 * between two jobs that run concurrently in one isolate.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import type { Actor, ActorChannel } from "../actor.js";

const storage = new AsyncLocalStorage<Actor>();

/** Run `run` with `actor` as the current job actor. */
export function withJobActor<T>(actor: Actor, run: () => T): T {
  return storage.run(actor, run);
}

/** The actor of the job whose async chain this is, if any. */
export function currentJobActor(): Actor | undefined {
  return storage.getStore();
}

/** The journal channel of the current job (`dashboard` outside any job). */
export function currentJobChannel(): ActorChannel {
  return storage.getStore()?.channel ?? "dashboard";
}
