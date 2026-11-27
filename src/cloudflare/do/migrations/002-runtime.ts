// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration } from "../sql.js";

/**
 * Runtime state: confirmations, jobs and their events, cleanup ledger, operation
 * receipts, inventory cache, sessions, principals, acknowledgements, audit,
 * grants index. Owned by the "runtime stores" work package.
 */
export const runtime: Migration = {
  id: 2,
  name: "runtime",
  up(): void {
    // Filled in by the runtime-stores work package.
  },
};
