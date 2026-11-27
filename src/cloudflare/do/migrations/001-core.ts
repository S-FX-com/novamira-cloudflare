// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration } from "../sql.js";

/**
 * Core persistent state: workspace meta, hosting profiles, saved pushes,
 * encrypted credentials, history. Owned by the "core stores" work package.
 */
export const core: Migration = {
  id: 1,
  name: "core",
  up(): void {
    // Filled in by the core-stores work package.
  },
};
