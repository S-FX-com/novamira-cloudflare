// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The first-run acknowledgement, per user and versioned.
 *
 * The desktop app kept one `app-acknowledgement.json` per machine. Consent is
 * personal, so hosted it is one row per `(user, version)`. Raising
 * {@link ACKNOWLEDGEMENT_VERSION} (a new warning text) makes `accepted()` false
 * for everyone until they accept the new version.
 *
 * The route-facing shape is unchanged from `src/config/app-acknowledgement.ts`:
 * `accepted()` and `accept()`, both promise-returning, closed over the current
 * user by {@link AcknowledgementStore.forUser}. (The methods return promises
 * without being `async`: nothing here awaits.)
 */

import type { SqlStore } from "../sql.js";
import { int, type Clock, type RuntimeStoreOptions } from "./runtime-util.js";

/** Bump when the acknowledgement text changes materially. */
export const ACKNOWLEDGEMENT_VERSION = 1;

/** Same shape as `src/config/app-acknowledgement.ts`'s `AppAcknowledgement`. */
export interface AppAcknowledgement {
  accepted(): Promise<boolean>;
  accept(): Promise<void>;
}

export interface AcknowledgementRecord {
  readonly userKey: string;
  readonly version: number;
  readonly acceptedAt: number;
}

export class AcknowledgementStore {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #version: number;

  constructor(
    sql: SqlStore,
    options: RuntimeStoreOptions & { readonly version?: number } = {},
  ) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#version = options.version ?? ACKNOWLEDGEMENT_VERSION;
  }

  /** Has this user accepted the current (or a newer) version? */
  isAccepted(userKey: string): boolean {
    return (
      this.#sql
        .exec(
          "SELECT 1 AS x FROM acknowledgements WHERE user_key = ? AND version >= ? LIMIT 1",
          userKey,
          this.#version,
        )
        .toArray().length > 0
    );
  }

  /** Record acceptance of the current version. Idempotent; the first time stands. */
  record(userKey: string): AcknowledgementRecord {
    this.#sql.exec(
      "INSERT OR IGNORE INTO acknowledgements (user_key, version, accepted_at) VALUES (?, ?, ?)",
      userKey,
      this.#version,
      this.#now(),
    );
    const row = this.#sql
      .exec<{ user_key: string; version: number; accepted_at: number }>(
        "SELECT user_key, version, accepted_at FROM acknowledgements WHERE user_key = ? AND version = ?",
        userKey,
        this.#version,
      )
      .one();
    return {
      userKey: row.user_key,
      version: int(row.version),
      acceptedAt: int(row.accepted_at),
    };
  }

  /** Every acceptance by one user, newest version first. */
  history(userKey: string): AcknowledgementRecord[] {
    return this.#sql
      .exec<{ user_key: string; version: number; accepted_at: number }>(
        "SELECT user_key, version, accepted_at FROM acknowledgements WHERE user_key = ? ORDER BY version DESC",
        userKey,
      )
      .toArray()
      .map((row) => ({
        userKey: row.user_key,
        version: int(row.version),
        acceptedAt: int(row.accepted_at),
      }));
  }

  /** The route-facing `{ accepted(), accept() }`, closed over one user. */
  forUser(userKey: string): AppAcknowledgement {
    return {
      accepted: () => Promise.resolve(this.isAccepted(userKey)),
      accept: () => {
        this.record(userKey);
        return Promise.resolve();
      },
    };
  }
}
