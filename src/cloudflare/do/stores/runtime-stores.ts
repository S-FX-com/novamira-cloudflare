// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * One call that builds every runtime store over one `SqlStore`, sharing a clock
 * and a random source, plus the maintenance coordinator. The Workspace Durable
 * Object calls this in its constructor (after `runMigrations`) and keeps the
 * result for the life of the instance.
 */

import type { SqlStore } from "../sql.js";
import { AcknowledgementStore } from "./acknowledgements.js";
import { AuditLog } from "./audit.js";
import { ConfirmationStore } from "./confirmations.js";
import { InventoryCache } from "./inventory.js";
import { JobStore, type JobStoreOptions } from "./jobs.js";
import { CleanupLedger } from "./ledger.js";
import { GrantIndex, PrincipalStore } from "./principals.js";
import { OperationReceipts } from "./receipts.js";
import {
  RuntimeMaintenance,
  type MaintenanceOptions,
} from "./runtime-maintenance.js";
import type { RuntimeStoreOptions } from "./runtime-util.js";
import { SessionStore, type SessionPolicy } from "./sessions.js";

export interface RuntimeStores {
  readonly confirmations: ConfirmationStore;
  readonly jobs: JobStore;
  readonly ledger: CleanupLedger;
  readonly receipts: OperationReceipts;
  readonly inventory: InventoryCache;
  readonly sessions: SessionStore;
  readonly principals: PrincipalStore;
  readonly grants: GrantIndex;
  readonly acknowledgements: AcknowledgementStore;
  readonly audit: AuditLog;
  readonly maintenance: RuntimeMaintenance;
}

export interface RuntimeStoresOptions extends RuntimeStoreOptions {
  readonly jobs?: Omit<JobStoreOptions, keyof RuntimeStoreOptions>;
  readonly sessionPolicy?: SessionPolicy;
  readonly maintenance?: MaintenanceOptions;
  readonly allowShortReceiptTtl?: boolean;
}

export function createRuntimeStores(
  sql: SqlStore,
  options: RuntimeStoresOptions = {},
): RuntimeStores {
  const shared: RuntimeStoreOptions = {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.random === undefined ? {} : { random: options.random }),
  };
  const confirmations = new ConfirmationStore(sql, shared);
  const jobs = new JobStore(sql, { ...shared, ...options.jobs });
  const ledger = new CleanupLedger(sql, shared);
  const receipts = new OperationReceipts(sql, {
    ...shared,
    ...(options.allowShortReceiptTtl === true ? { allowShortTtl: true } : {}),
  });
  const inventory = new InventoryCache(sql, shared);
  const sessions = new SessionStore(sql, {
    ...shared,
    ...(options.sessionPolicy === undefined
      ? {}
      : { policy: options.sessionPolicy }),
  });
  const principals = new PrincipalStore(sql, shared);
  const grants = new GrantIndex(sql, shared);
  const acknowledgements = new AcknowledgementStore(sql, shared);
  const audit = new AuditLog(sql, shared);
  const maintenance = new RuntimeMaintenance(
    {
      confirmations,
      jobs,
      ledger,
      receipts,
      inventory,
      sessions,
      principals,
      grants,
      audit,
    },
    { ...shared, ...options.maintenance },
  );
  return {
    confirmations,
    jobs,
    ledger,
    receipts,
    inventory,
    sessions,
    principals,
    grants,
    acknowledgements,
    audit,
    maintenance,
  };
}
