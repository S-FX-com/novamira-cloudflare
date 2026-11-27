// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BackendCredentialStore,
  requireCredentialId,
  type CredentialBackend,
  type CredentialDiagnostic,
} from "../../../credentials/neutral.js";
import { CliError } from "../../../errors.js";
import {
  decryptCredential,
  encryptCredential,
  type EncryptedRecord,
  type EnvelopeOptions,
} from "../crypto/envelope.js";
import type { KeyRing } from "../crypto/key-ring.js";
import { blob, recordFromRow } from "../crypto/sql-blob.js";
import type { SqlStore } from "../sql.js";
import { settle } from "./core-sync.js";
import type { Clock } from "./core-types.js";

/**
 * Credential records encrypted with AES-256-GCM into the `credentials` table,
 * behind the same `CredentialBackend` seam the desktop keychain backends use.
 * Wrapped by `BackendCredentialStore`, so snapshots, transactions and rollback
 * behave exactly as they do on desktop.
 *
 * Two invariants carry the rollback semantics:
 *
 * - **`read` returns `undefined` only for a row that does not exist.** Every
 *   other outcome that is not a successful decrypt (tampering, a wrong or
 *   retired key version, a truncated record, a storage error) THROWS. The
 *   store turns a throw into the `unknown` prior state, which a rollback never
 *   acts on, and `undefined` into `absent`, which a rollback deletes.
 * - **Encrypt first, write second.** Encryption is asynchronous; the SQL write
 *   is a single synchronous statement issued after it, with no `await` between
 *   the two, so a Durable Object input gate cannot open inside the write.
 */

/** An encrypted credential ready to be written by a synchronous statement. */
export interface SealedCredential {
  readonly id: string;
  readonly record: EncryptedRecord;
}

export interface SqlCredentialBackendOptions extends EnvelopeOptions {
  readonly now?: Clock;
}

function storageFailure(cause: unknown): CliError {
  return new CliError(
    "integration_unavailable",
    "The credential store could not be reached.",
    { cause },
  );
}

export class SqlCredentialBackend implements CredentialBackend {
  readonly #sql: SqlStore;
  readonly #keyRing: KeyRing;
  readonly #workspaceId: string;
  readonly #now: Clock;
  readonly #envelope: EnvelopeOptions;

  constructor(
    sql: SqlStore,
    keyRing: KeyRing,
    workspaceId: string,
    options: SqlCredentialBackendOptions = {},
  ) {
    this.#sql = sql;
    this.#keyRing = keyRing;
    this.#workspaceId = workspaceId;
    this.#now = options.now ?? Date.now;
    this.#envelope = {
      ...(options.random === undefined ? {} : { random: options.random }),
      ...(options.subtle === undefined ? {} : { subtle: options.subtle }),
    };
  }

  async read(account: string): Promise<string | undefined> {
    const id = requireCredentialId(account);
    let rows;
    try {
      rows = this.#sql
        .exec<{
          key_version: number;
          record_version: number;
          iv: ArrayBuffer;
          ciphertext: ArrayBuffer;
        }>(
          "SELECT key_version, record_version, iv, ciphertext FROM credentials WHERE id = ?",
          id,
        )
        .toArray();
    } catch (cause) {
      throw storageFailure(cause);
    }
    const [row] = rows;
    if (row === undefined) return undefined;
    // Every failure from here on throws; see the class comment.
    return decryptCredential(
      this.#keyRing,
      { workspaceId: this.#workspaceId, credentialId: id },
      recordFromRow(row),
      this.#envelope,
    );
  }

  /** Encrypt only. Does not touch storage; pair with {@link writeSealed}. */
  async seal(account: string, serialized: string): Promise<SealedCredential> {
    const id = requireCredentialId(account);
    const record = await encryptCredential(
      this.#keyRing,
      { workspaceId: this.#workspaceId, credentialId: id },
      serialized,
      this.#envelope,
    );
    return { id, record };
  }

  /**
   * Upsert an already-encrypted record with ONE synchronous statement. Safe to
   * call inside `transactionSync`, which is how the configuration repository
   * writes a secret and its profile row atomically. Never `await` around it.
   */
  writeSealed(sealed: SealedCredential): void {
    const now = this.#now();
    try {
      this.#sql.exec(
        "INSERT INTO credentials (id, key_version, record_version, iv, ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET key_version = excluded.key_version, record_version = excluded.record_version, iv = excluded.iv, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at",
        sealed.id,
        sealed.record.keyVersion,
        sealed.record.recordVersion,
        blob(sealed.record.iv),
        blob(sealed.record.ciphertext),
        now,
        now,
      );
    } catch (cause) {
      throw storageFailure(cause);
    }
  }

  async replace(account: string, serialized: string): Promise<void> {
    this.writeSealed(await this.seal(account, serialized));
  }

  /** Idempotent: deleting a missing record succeeds. Synchronous. */
  deleteSync(account: string): void {
    const id = requireCredentialId(account);
    try {
      this.#sql.exec("DELETE FROM credentials WHERE id = ?", id);
    } catch (cause) {
      throw storageFailure(cause);
    }
  }

  delete(account: string): Promise<void> {
    return settle(() => {
      this.deleteSync(account);
    });
  }

  diagnostic(): CredentialDiagnostic {
    return { backend: "cloudflare-do-aes-gcm", osBackedEncryption: true };
  }
}

export interface HostedCredentialStoreOptions extends SqlCredentialBackendOptions {
  readonly onWarning?: (message: string) => void;
}

/**
 * The hosted credential store: `BackendCredentialStore` over
 * {@link SqlCredentialBackend}. Transactions and rollback are the desktop
 * ones, unchanged — including the validate-first (WHM) compensating rollback.
 *
 * Only `stored` credential references can exist in a hosted workspace; the
 * backend itself is addressed by credential id (64 lowercase hex characters)
 * and rejects anything else with `usage_error`.
 */
export function createHostedCredentialStore(
  sql: SqlStore,
  keyRing: KeyRing,
  workspaceId: string,
  options: HostedCredentialStoreOptions = {},
): BackendCredentialStore {
  const { onWarning, ...backendOptions } = options;
  return new BackendCredentialStore(
    new SqlCredentialBackend(sql, keyRing, workspaceId, backendOptions),
    onWarning,
  );
}
