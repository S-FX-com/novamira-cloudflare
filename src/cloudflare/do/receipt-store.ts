// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OperationReceiptStore } from "../../hosting/operation-receipts.js";
import type { OperationReceipts } from "./stores/receipts.js";

/**
 * The hosting layer's {@link OperationReceiptStore} over the Workspace Durable
 * Object's durable `operation_receipts` table.
 *
 * Plesk, cPanel and WHM complete an action synchronously and mint their own
 * operation id; the receipt written here is what lets a *rebuilt* client (the
 * next request, an alarm tick, a restarted isolate) still answer
 * `operationStatus(id)`. The table's store is synchronous, so both methods are
 * too, and `put` has landed by the time it returns.
 *
 * The store is adapted as it is: it redacts the receipt before the write,
 * refuses an over-long id or an empty profile with a `StoreLimitError`, keeps
 * receipts 30 days and caps them per profile. `get` returns the stored receipt
 * itself, not the row wrapped around it (`OperationReceipts.get` answers
 * `{ profile, operationId, provider, receipt, createdAt, expiresAt }`).
 */
export function createDoReceiptStore(
  receipts: Pick<OperationReceipts, "put" | "get">,
  options: { readonly ttlMs?: number } = {},
): OperationReceiptStore {
  return {
    put(input) {
      if (options.ttlMs === undefined) receipts.put(input);
      else receipts.put(input, options.ttlMs);
    },
    get(profile, operationId) {
      return receipts.get(profile, operationId)?.receipt;
    },
  };
}
