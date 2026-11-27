// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `SqlStore` over `node:sqlite`, for `node --test` only.
 *
 * This module imports `node:sqlite`, which does not exist in workerd. It must
 * never be reachable from `src/cloudflare/worker.ts`; the Worker bundle test
 * asserts that.
 */

import { DatabaseSync } from "node:sqlite";

import {
  cursorOf,
  SqlError,
  type SqlCursor,
  type SqlRow,
  type SqlStore,
  type SqlValue,
} from "./sql.js";

export function createNodeSqliteStore(
  path = ":memory:",
): SqlStore & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  let depth = 0;

  return {
    exec<T extends SqlRow>(
      query: string,
      ...bindings: SqlValue[]
    ): SqlCursor<T> {
      const statement = db.prepare(query);
      const rows = statement.all(...(bindings as never[])) as unknown as T[];
      const changes = Number(
        (db.prepare("SELECT changes() AS c").get() as { c: number | bigint }).c,
      );
      return cursorOf(
        rows.map((row) => ({ ...row })),
        statement.columns().length === 0 ? changes : rows.length,
      );
    },
    transactionSync<R>(fn: () => R): R {
      const savepoint = `hq_sp_${String(depth)}`;
      db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
      depth += 1;
      try {
        const result = fn();
        if (result instanceof Promise)
          throw new SqlError("transactionSync callbacks must be synchronous.");
        depth -= 1;
        db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        depth -= 1;
        db.exec(
          depth === 0
            ? "ROLLBACK"
            : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`,
        );
        throw error;
      }
    },
    close: () => {
      db.close();
    },
  };
}
