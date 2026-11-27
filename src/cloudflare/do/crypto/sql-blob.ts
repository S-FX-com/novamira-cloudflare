// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SqlValue } from "../sql.js";
import { toBytes } from "../sql.js";
import type { EncryptedRecord } from "./envelope.js";

/**
 * Bind a byte array as a BLOB parameter.
 *
 * Durable Object SQL documents `ArrayBuffer` as its BLOB binding type, so that
 * is what production code binds, as an exact-length copy (a `Uint8Array` view
 * over a larger buffer would otherwise bind the whole backing store).
 *
 * `node:sqlite` is the opposite: it silently binds an `ArrayBuffer` as NULL.
 * The `node-sqlite.ts` test adapter must therefore convert `ArrayBuffer`
 * bindings to `Uint8Array`; every BLOB column the stores write is also declared
 * `NOT NULL` with a length `CHECK`, so a missed conversion fails loudly instead
 * of storing nothing.
 */
export function blob(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export function recordFromRow(row: {
  readonly key_version: SqlValue;
  readonly record_version: SqlValue;
  readonly iv: SqlValue;
  readonly ciphertext: SqlValue;
}): EncryptedRecord {
  return {
    keyVersion: Number(row.key_version),
    recordVersion: Number(row.record_version),
    iv: toBytes(row.iv),
    ciphertext: toBytes(row.ciphertext),
  };
}
