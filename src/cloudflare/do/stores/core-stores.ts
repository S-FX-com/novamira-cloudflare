// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { BackendCredentialStore } from "../../../credentials/neutral.js";
import type { LockManager } from "../../../storage/ports.js";
import type { EnvelopeOptions } from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/key-ring.js";
import type { SqlStore } from "../sql.js";
import { SqlConfigRepository } from "./config.js";
import { bindWorkspace } from "./core-meta.js";
import type { ActorGetter, Clock } from "./core-types.js";
import { SqlCredentialBackend } from "./credentials.js";
import { SqlHistoryJournal } from "./history.js";
import { DoLockManager, type DoLockManagerOptions } from "./keyed-mutex.js";

/**
 * The four core stores of one Workspace Durable Object, wired together over one
 * database: named locks, encrypted credentials, configuration and history.
 *
 * Call it from the constructor once the migrations have run. Everything it
 * builds shares one lock manager, so request handlers and alarm-driven jobs
 * exclude each other on `hosting-profile:<name>` / `push:<name>`.
 */
export interface CoreStoresOptions extends EnvelopeOptions {
  readonly sql: SqlStore;
  readonly keyRing: KeyRing;
  readonly workspaceId: string;
  readonly actor?: ActorGetter;
  readonly now?: Clock;
  /** Replace the default in-isolate keyed mutex. */
  readonly locks?: LockManager;
  readonly lockOptions?: DoLockManagerOptions;
  readonly onWarning?: (message: string) => void;
  readonly newHistoryId?: () => string;
}

export interface CoreStores {
  readonly locks: LockManager;
  /** For the sealed, same-transaction secret writes of `config`. */
  readonly credentialBackend: SqlCredentialBackend;
  /** `BackendCredentialStore`: snapshots, transactions, rollback as on desktop. */
  readonly credentials: BackendCredentialStore;
  readonly config: SqlConfigRepository;
  readonly history: SqlHistoryJournal;
}

export function createCoreStores(options: CoreStoresOptions): CoreStores {
  const { sql, keyRing, workspaceId } = options;
  bindWorkspace(sql, workspaceId);
  const backendOptions = {
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.subtle === undefined ? {} : { subtle: options.subtle }),
  };
  const credentialBackend = new SqlCredentialBackend(
    sql,
    keyRing,
    workspaceId,
    backendOptions,
  );
  const locks =
    options.locks ??
    new DoLockManager({
      ...(options.now === undefined ? {} : { now: options.now }),
      ...options.lockOptions,
    });
  return {
    locks,
    credentialBackend,
    credentials: new BackendCredentialStore(
      credentialBackend,
      options.onWarning,
    ),
    config: new SqlConfigRepository(sql, locks, {
      workspaceId,
      credentials: credentialBackend,
      ...(options.actor === undefined ? {} : { actor: options.actor }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    history: new SqlHistoryJournal(sql, {
      ...(options.actor === undefined ? {} : { actor: options.actor }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.newHistoryId === undefined
        ? {}
        : { newId: options.newHistoryId }),
    }),
  };
}
