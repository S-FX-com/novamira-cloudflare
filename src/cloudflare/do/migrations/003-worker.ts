// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration } from "../sql.js";

/**
 * Worker-shell state that does not belong to a runtime store: the Entra
 * `login_hint` of a dashboard session.
 *
 * The hint is what lets the Worker run the silent `prompt=none` re-validation
 * and the Entra sign-out without an account picker. `SessionStore` (migration
 * 002) has no column for it, and an applied migration is never edited, so it
 * lives in its own table, keyed by the same `sid_hash` as the session row. The
 * hint is not a credential (Entra documents it as an opaque, non-secret
 * routing hint) but it is still deleted with the session: `destroySession`
 * removes it, and the alarm's housekeeping removes the rows whose session the
 * store has already swept.
 *
 * This is migration **3**: the ids are `runMigrations`' contiguous 1..n. An
 * earlier draft numbered it 4 and reserved id 3 with a no-op placeholder for a
 * jobs schema that was never needed. No production database existed yet, so it
 * was renumbered before the first deploy. **From the first deploy on, an applied
 * migration is never edited or renumbered.**
 */
export const worker: Migration = {
  id: 3,
  name: "worker",
  up(sql) {
    sql.exec(`CREATE TABLE session_hints (
      sid_hash TEXT PRIMARY KEY CHECK (length(sid_hash) = 64),
      login_hint TEXT NOT NULL CHECK (length(login_hint) BETWEEN 1 AND 512),
      updated_at INTEGER NOT NULL
    )`);
  },
};
