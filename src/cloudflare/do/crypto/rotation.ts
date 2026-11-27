// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SqlStore } from "../sql.js";
import {
  reencryptCredential,
  type EncryptedRecord,
  type EnvelopeOptions,
} from "./envelope.js";
import {
  CredentialCryptoError,
  type CredentialCryptoReason,
} from "./errors.js";
import type { KeyRing } from "./key-ring.js";
import { blob, recordFromRow } from "./sql-blob.js";

/**
 * Master-key rotation: move every credential row to the ring's current key.
 *
 * The procedure (docs/hosted/DESIGN.md section 5):
 *
 * 1. deploy with the new `MASTER_KEY_V<n+1>` secret added: new writes use it,
 *    old rows stay readable under their own version;
 * 2. run {@link reencryptBatch} (from an alarm, in idempotent batches) until
 *    `remaining` is 0;
 * 3. when {@link credentialKeyVersionCounts} shows no row at an old version,
 *    retire that secret.
 *
 * Each batch reads rows synchronously, re-encrypts them (the only `await`),
 * then applies every result in ONE `transactionSync` as a compare-and-swap that
 * is keyed on the OLD row's key version and IV. A `replace` or `delete` that
 * lands between the read and the write therefore always wins: the swap matches
 * nothing for that row and it is reported as `skipped`. Running a batch twice,
 * or two batches at once, can never lose or duplicate an update.
 */

export interface RotationOptions extends EnvelopeOptions {
  /** Rows per batch (default 50, at most 100: one bound parameter set each). */
  readonly batchSize?: number;
  /** Resume after this credential id (the previous report's `nextAfterId`). */
  readonly afterId?: string;
}

export interface RotationFailure {
  readonly id: string;
  readonly reason: CredentialCryptoReason;
}

export interface RotationReport {
  /** Rows examined in this batch. */
  readonly examined: number;
  /** Rows now encrypted under the current key. */
  readonly rotated: number;
  /** Rows a concurrent write changed first; the next batch re-checks them. */
  readonly skipped: number;
  /** Rows that could not be decrypted. They are left exactly as they were. */
  readonly failed: readonly RotationFailure[];
  /** Rows still encrypted under an older key version, after this batch. */
  readonly remaining: number;
  /**
   * Cursor for the next batch, or `undefined` when this batch reached the end of
   * the scan. Failed rows keep their place in the scan, so a cursor (rather than
   * "the first N old rows") is what stops them starving the rows behind them.
   */
  readonly nextAfterId: string | undefined;
}

const DEFAULT_BATCH = 50;
const MAX_BATCH = 100;

interface PendingSwap {
  readonly id: string;
  readonly from: EncryptedRecord;
  readonly to: EncryptedRecord;
}

/** How many credential rows sit at each key version. */
export function credentialKeyVersionCounts(
  sql: SqlStore,
): ReadonlyMap<number, number> {
  const counts = new Map<number, number>();
  for (const row of sql
    .exec<{
      key_version: number;
      n: number;
    }>(
      "SELECT key_version, COUNT(*) AS n FROM credentials GROUP BY key_version ORDER BY key_version",
    )
    .toArray())
    counts.set(row.key_version, row.n);
  return counts;
}

/** Ring versions older than the current one that no row references any more. */
export function retirableKeyVersions(sql: SqlStore, ring: KeyRing): number[] {
  const counts = credentialKeyVersionCounts(sql);
  return ring.versions.filter(
    (version) => version < ring.currentVersion && !counts.has(version),
  );
}

function remainingOld(sql: SqlStore, ring: KeyRing): number {
  return sql
    .exec<{
      n: number;
    }>(
      "SELECT COUNT(*) AS n FROM credentials WHERE key_version < ?",
      ring.currentVersion,
    )
    .one().n;
}

/** Re-encrypt one batch of old-version credentials. Idempotent. */
export async function reencryptBatch(
  sql: SqlStore,
  ring: KeyRing,
  workspaceId: string,
  options: RotationOptions = {},
): Promise<RotationReport> {
  const batchSize = Math.min(
    Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH)),
    MAX_BATCH,
  );
  const rows = sql
    .exec<{
      id: string;
      key_version: number;
      record_version: number;
      iv: ArrayBuffer;
      ciphertext: ArrayBuffer;
    }>(
      "SELECT id, key_version, record_version, iv, ciphertext FROM credentials WHERE key_version < ? AND id > ? ORDER BY id LIMIT ?",
      ring.currentVersion,
      options.afterId ?? "",
      batchSize,
    )
    .toArray();

  const swaps: PendingSwap[] = [];
  const failed: RotationFailure[] = [];
  for (const row of rows) {
    const from = recordFromRow(row);
    try {
      const to = await reencryptCredential(
        ring,
        { workspaceId, credentialId: row.id },
        from,
        options,
      );
      swaps.push({ id: row.id, from, to });
    } catch (error) {
      failed.push({
        id: row.id,
        reason:
          error instanceof CredentialCryptoError
            ? error.reason
            : "authentication_failed",
      });
    }
  }

  // One synchronous transaction, no await inside. `RETURNING` (not rowsWritten)
  // tells whether a swap matched.
  let rotated = 0;
  sql.transactionSync(() => {
    for (const swap of swaps) {
      const matched = sql
        .exec(
          "UPDATE credentials SET key_version = ?, record_version = ?, iv = ?, ciphertext = ? WHERE id = ? AND key_version = ? AND iv = ? RETURNING id",
          swap.to.keyVersion,
          swap.to.recordVersion,
          blob(swap.to.iv),
          blob(swap.to.ciphertext),
          swap.id,
          swap.from.keyVersion,
          blob(swap.from.iv),
        )
        .toArray();
      if (matched.length === 1) rotated += 1;
    }
  });

  const last = rows[rows.length - 1];
  return {
    examined: rows.length,
    rotated,
    skipped: swaps.length - rotated,
    failed,
    remaining: remainingOld(sql, ring),
    nextAfterId: rows.length === batchSize ? last?.id : undefined,
  };
}
