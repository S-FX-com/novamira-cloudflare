// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Durable synthetic operation receipts.
 *
 * Plesk, cPanel and WHM complete an action *synchronously* and mint a random
 * operation id; the old clients answered `operationStatus(id)` from a private
 * in-memory map, which a rebuilt client (an alarm tick, an eviction) cannot see.
 * The send and its verification happen in one turn, and the verified terminal
 * state is written here immediately so every later recheck can be answered.
 *
 * **TTL.** Receipts must outlive the 24-hour push verification window and the
 * 7-day `needs_verification` recheck, so the default is 30 days and anything
 * under 25 hours is refused (unless the store was built with
 * `allowShortTtl`, which tests use). **Cap.** 256 receipts per profile; the
 * oldest beyond that are evicted.
 */

import type { SqlRow, SqlStore } from "../sql.js";
import {
  decodeJson,
  encodeRedactedJson,
  int,
  ROW_LIMITS,
  StoreLimitError,
  type Clock,
  type JsonValue,
  type RuntimeStoreOptions,
} from "./runtime-util.js";

export const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const RECEIPT_MIN_TTL_MS = 25 * 60 * 60 * 1000;
export const MAX_RECEIPTS_PER_PROFILE = 256;

export interface OperationReceipt {
  readonly profile: string;
  readonly operationId: string;
  readonly provider: string;
  /** The synthetic status the client answers `operationStatus` with. */
  readonly receipt: JsonValue;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface ReceiptRow extends SqlRow {
  profile: string;
  operation_id: string;
  provider: string;
  receipt_json: string;
  created_at: number;
  expires_at: number;
}

function rowToReceipt(row: ReceiptRow): OperationReceipt {
  return {
    profile: row.profile,
    operationId: row.operation_id,
    provider: row.provider,
    receipt: decodeJson(row.receipt_json) ?? null,
    createdAt: int(row.created_at),
    expiresAt: int(row.expires_at),
  };
}

export class OperationReceipts {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #allowShortTtl: boolean;

  constructor(
    sql: SqlStore,
    options: RuntimeStoreOptions & { readonly allowShortTtl?: boolean } = {},
  ) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#allowShortTtl = options.allowShortTtl ?? false;
  }

  /** Store (or replace) the receipt for `(profile, operationId)`. Redacted before the write. */
  put(
    input: {
      readonly profile: string;
      readonly operationId: string;
      readonly provider: string;
      readonly receipt: unknown;
    },
    ttlMs: number = RECEIPT_TTL_MS,
  ): OperationReceipt {
    if (
      input.profile === "" ||
      input.operationId === "" ||
      input.operationId.length > 512 ||
      input.provider === ""
    )
      throw new StoreLimitError(
        "A receipt needs a profile, provider and operation id.",
      );
    if (!this.#allowShortTtl && ttlMs < RECEIPT_MIN_TTL_MS)
      throw new StoreLimitError(
        "A receipt must outlive the 24-hour verification window.",
      );
    const json = encodeRedactedJson(
      input.receipt,
      "Receipt",
      ROW_LIMITS.receiptBytes,
    );
    const now = this.#now();
    return this.#sql.transactionSync((): OperationReceipt => {
      const row = this.#sql
        .exec<ReceiptRow>(
          `INSERT OR REPLACE INTO operation_receipts (profile, operation_id, provider, receipt_json, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
          input.profile,
          input.operationId,
          input.provider,
          json,
          now,
          now + ttlMs,
        )
        .one();
      this.#sql.exec(
        `DELETE FROM operation_receipts WHERE profile = ? AND operation_id IN (
           SELECT operation_id FROM operation_receipts WHERE profile = ?
           ORDER BY created_at DESC, operation_id LIMIT -1 OFFSET ?)`,
        input.profile,
        input.profile,
        MAX_RECEIPTS_PER_PROFILE,
      );
      return rowToReceipt(row);
    });
  }

  /** The receipt, or `undefined` when unknown or expired. */
  get(
    profile: string,
    operationId: string,
    now: number = this.#now(),
  ): OperationReceipt | undefined {
    const [row] = this.#sql
      .exec<ReceiptRow>(
        "SELECT * FROM operation_receipts WHERE profile = ? AND operation_id = ? AND expires_at > ?",
        profile,
        operationId,
        now,
      )
      .toArray();
    return row === undefined ? undefined : rowToReceipt(row);
  }

  sweepExpired(now: number = this.#now()): number {
    return this.#sql
      .exec(
        "DELETE FROM operation_receipts WHERE expires_at <= ? RETURNING operation_id",
        now,
      )
      .toArray().length;
  }

  nextSweepAt(): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>(
        "SELECT MIN(expires_at) AS t FROM operation_receipts",
      )
      .toArray();
    const t = row?.t;
    return t === null || t === undefined ? null : int(t);
  }
}
