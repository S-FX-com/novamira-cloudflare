// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the single alarm slot needs from the runtime stores.
 *
 * Only one `alarm()` runs at a time per Durable Object, so one coordinator owns
 * "what is due" for everything: job polls and heartbeats, cleanup obligations,
 * and expiry housekeeping. The scheduler loop calls {@link RuntimeMaintenance.sweep}
 * each pass and re-arms the alarm to {@link RuntimeMaintenance.nextWakeAt} in a
 * `finally`.
 *
 * **Housekeeping is coarse on purpose.** Expiry is *enforced on read* (a session,
 * a confirmation and an inventory entry all check their own deadline), so the
 * sweeps only reclaim space. They run at most once per `housekeepingIntervalMs`
 * (15 min), and the alarm is only armed for them when a row is actually
 * deletable, so an idle workspace with no live rows has no alarm at all.
 *
 * **Kill switch ordering** ({@link RuntimeMaintenance.killPrincipal}): the
 * principal is disabled FIRST, in one statement that every session and grant
 * check consults, so access is cut before the slower steps run. The remaining
 * steps are idempotent and independent (no nested transactions), so a crash
 * half-way leaves a safe state that a retry completes.
 */

import { SYSTEM_ACTOR_KEY, type Actor } from "../../actor.js";
import type { AuditLog } from "./audit.js";
import type { ConfirmationStore } from "./confirmations.js";
import type { InventoryCache } from "./inventory.js";
import type { JobStore, SweepResult } from "./jobs.js";
import type { CleanupLedger } from "./ledger.js";
import type { GrantIndex, Principal, PrincipalStore } from "./principals.js";
import type { OperationReceipts } from "./receipts.js";
import {
  earliest,
  type Clock,
  type RuntimeStoreOptions,
} from "./runtime-util.js";
import type { SessionStore } from "./sessions.js";

export interface MaintenanceDeps {
  readonly confirmations: ConfirmationStore;
  readonly jobs: JobStore;
  readonly ledger: CleanupLedger;
  readonly receipts: OperationReceipts;
  readonly inventory: InventoryCache;
  readonly sessions: SessionStore;
  readonly principals: PrincipalStore;
  readonly grants: GrantIndex;
  readonly audit: AuditLog;
}

export interface MaintenanceOptions {
  /** Minimum gap between housekeeping sweeps. */
  readonly housekeepingIntervalMs?: number;
}

export interface MaintenanceReport {
  readonly jobs: SweepResult;
  /** `true` when the coarse housekeeping sweeps also ran this call. */
  readonly housekeeping: boolean;
  readonly confirmations: number;
  readonly sessions: number;
  readonly grants: number;
  readonly receipts: number;
  readonly inventory: number;
  readonly audit: number;
}

export interface KillReport {
  readonly principal: Principal;
  readonly sessionsRevoked: number;
  readonly confirmationsDeleted: number;
  readonly queuedJobsFailed: readonly string[];
  /**
   * Every grant of this principal. The caller revokes each in the OAuth
   * library, then calls {@link GrantIndex.remove} per success; ids stay in the
   * index until then so a partial failure can be retried.
   */
  readonly grantIds: readonly string[];
}

export const HOUSEKEEPING_INTERVAL_MS = 15 * 60 * 1000;

export class RuntimeMaintenance {
  readonly #deps: MaintenanceDeps;
  readonly #now: Clock;
  readonly #interval: number;
  #lastHousekeeping: number;

  constructor(
    deps: MaintenanceDeps,
    options: RuntimeStoreOptions & MaintenanceOptions = {},
  ) {
    this.#deps = deps;
    this.#now = options.now ?? Date.now;
    this.#interval = options.housekeepingIntervalMs ?? HOUSEKEEPING_INTERVAL_MS;
    this.#lastHousekeeping = this.#now();
  }

  /**
   * Run the job sweeper every call, and the housekeeping sweeps when due (or
   * when `forceHousekeeping`). Safe to call at every scheduler pass.
   */
  sweep(
    options: { readonly forceHousekeeping?: boolean } = {},
  ): MaintenanceReport {
    const now = this.#now();
    const jobs = this.#deps.jobs.sweep(now);
    const housekeeping =
      options.forceHousekeeping === true ||
      now - this.#lastHousekeeping >= this.#interval;
    if (!housekeeping)
      return {
        jobs,
        housekeeping: false,
        confirmations: 0,
        sessions: 0,
        grants: 0,
        receipts: 0,
        inventory: 0,
        audit: 0,
      };
    this.#lastHousekeeping = now;
    return {
      jobs,
      housekeeping: true,
      confirmations: this.#deps.confirmations.sweepExpired(now),
      sessions: this.#deps.sessions.sweepExpired(now),
      grants: this.#deps.grants.sweepExpired(),
      receipts: this.#deps.receipts.sweepExpired(now),
      inventory: this.#deps.inventory.sweepExpired(now),
      audit: this.#deps.audit.prune(now),
    };
  }

  /**
   * The earliest time the alarm must fire, or `null` when nothing is due (no
   * alarm should be armed). Never earlier than now.
   */
  nextWakeAt(now: number = this.#now()): number | null {
    const housekeeping = earliest(
      this.#deps.confirmations.nextSweepAt(),
      this.#deps.sessions.nextSweepAt(),
      this.#deps.grants.nextSweepAt(),
      this.#deps.receipts.nextSweepAt(),
      this.#deps.inventory.nextSweepAt(),
      this.#deps.audit.nextSweepAt(),
    );
    const wake = earliest(
      this.#deps.jobs.nextWakeAt(now),
      this.#deps.ledger.nextDueAt(now),
      housekeeping === null
        ? null
        : Math.max(housekeeping, this.#lastHousekeeping + this.#interval),
    );
    return wake === null ? null : Math.max(wake, now);
  }

  /**
   * The admin kill switch. Order matters: disable first (cuts every session and
   * every mutating MCP tool at once), then revoke sessions, delete pending
   * confirmations, fail queued jobs, and finally list the grants for the OAuth
   * library to revoke. Writes one audit row.
   */
  killPrincipal(
    key: string,
    options: { readonly by: Actor | "system"; readonly reason?: string },
  ): KillReport {
    const principal = this.#deps.principals.disable(key, options.reason);
    const sessionsRevoked = this.#deps.sessions.revokeAllFor(
      key,
      "principal_disabled",
    );
    const confirmationsDeleted = this.#deps.confirmations.deleteForActor(key);
    const queuedJobsFailed = this.#deps.jobs.failQueuedFor(
      key,
      "The user who started this job was disabled before it began.",
    );
    const grantIds = this.#deps.grants
      .listFor(key)
      .map((grant) => grant.grantId);
    this.#deps.audit.append({
      actor: options.by,
      kind: "principal.disabled",
      subject: key,
      detail: {
        reason: options.reason ?? null,
        sessionsRevoked,
        confirmationsDeleted,
        queuedJobsFailed: queuedJobsFailed.length,
        grants: grantIds.length,
        by: options.by === "system" ? SYSTEM_ACTOR_KEY : options.by.oid,
      },
    });
    return {
      principal,
      sessionsRevoked,
      confirmationsDeleted,
      queuedJobsFailed,
      grantIds,
    };
  }
}
