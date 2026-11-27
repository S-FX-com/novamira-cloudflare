// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one storage port every Workspace Durable Object store is written against.
 *
 * It is deliberately tiny — `exec` and `transactionSync` — so that the storage
 * logic can run under two implementations: the real Durable Object SQLite
 * (`fromDurableObjectStorage`) and `node:sqlite` (`node-sqlite.ts`, tests only),
 * which lets `node --test` exercise transactions and one-use semantics without
 * workerd.
 *
 * Rules every store must follow (each is a Durable Object platform fact, see
 * `docs/hosted/DESIGN.md` §4):
 *
 * - **Consume cursors synchronously.** `exec` materialises its rows before it
 *   returns, because a live cursor held across an `await` has no snapshot
 *   guarantee.
 * - **Never `await` inside `transactionSync`.** The callback is synchronous; a
 *   throw rolls the whole transaction back — including writes the callback
 *   already made. A store that wants a write to survive a failure (the
 *   "burn the confirmation even when apply fails" rule) must *return* a
 *   failure result instead of throwing.
 * - **Claim rows with `UPDATE … RETURNING`**, never by comparing `rowsWritten`
 *   (the Durable Object counts index writes in it; node:sqlite does not).
 * - **BLOB columns come back as `ArrayBuffer` from a Durable Object and as
 *   `Uint8Array` from node:sqlite.** Always normalise with {@link toBytes}.
 * - At most 100 bound parameters per statement; `SELECT sqlite_version()` and
 *   similar introspection functions are not authorised in a Durable Object.
 */

export type SqlValue =
  string | number | bigint | null | ArrayBuffer | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface SqlCursor<T extends SqlRow = SqlRow> {
  /** All rows, already materialised. */
  toArray(): T[];
  /** The only row; throws {@link SqlError} unless there is exactly one. */
  one(): T;
  /** Informational only. Do not use it to decide whether a claim succeeded. */
  readonly rowsWritten: number;
}

export interface SqlStore {
  exec<T extends SqlRow = SqlRow>(
    query: string,
    ...bindings: SqlValue[]
  ): SqlCursor<T>;
  /** Run `fn` atomically. `fn` must be synchronous and must not `await`. */
  transactionSync<R>(fn: () => R): R;
}

export class SqlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqlError";
  }
}

export function cursorOf<T extends SqlRow>(
  rows: T[],
  rowsWritten: number,
): SqlCursor<T> {
  return {
    toArray: () => rows,
    one: () => {
      const [row] = rows;
      if (rows.length !== 1 || row === undefined)
        throw new SqlError(
          `Expected exactly one row, received ${String(rows.length)}.`,
        );
      return row;
    },
    rowsWritten,
  };
}

/** Normalise a BLOB column value (ArrayBuffer or Uint8Array) to a Uint8Array. */
export function toBytes(value: SqlValue): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new SqlError("Expected a BLOB value.");
}

/** Adapt `ctx.storage` of a SQLite-backed Durable Object. */
export function fromDurableObjectStorage(
  storage: DurableObjectStorage,
): SqlStore {
  return {
    exec<T extends SqlRow>(
      query: string,
      ...bindings: SqlValue[]
    ): SqlCursor<T> {
      const cursor = storage.sql.exec(query, ...(bindings as never[]));
      const rows = cursor.toArray() as unknown as T[];
      return cursorOf(rows, cursor.rowsWritten);
    },
    transactionSync: (fn) => storage.transactionSync(fn),
  };
}

/* -------------------------------------------------------------------------- */
/* Migrations                                                                 */
/* -------------------------------------------------------------------------- */

export interface Migration {
  /** Strictly increasing from 1 with no gaps; an applied id is never edited. */
  readonly id: number;
  readonly name: string;
  /** Synchronous DDL/DML run inside one `transactionSync`. */
  up(sql: SqlStore): void;
}

/**
 * Apply every migration not yet recorded, in order, each in its own
 * transaction. `PRAGMA user_version` is not supported in a Durable Object, so
 * progress is kept in `_sql_schema_migrations`. Call it from the constructor
 * inside `ctx.blockConcurrencyWhile` — it is the only legitimate use of that
 * API here (it must never span a provider call).
 */
export function runMigrations(
  sql: SqlStore,
  migrations: readonly Migration[],
  now: () => number = Date.now,
): { readonly applied: readonly number[] } {
  migrations.forEach((migration, index) => {
    if (migration.id !== index + 1)
      throw new SqlError(
        `Migration ids must run 1..n without gaps; saw ${String(migration.id)} at position ${String(index + 1)}.`,
      );
  });
  sql.exec(
    "CREATE TABLE IF NOT EXISTS _sql_schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
  );
  const recorded = new Map(
    sql
      .exec<{ id: number; name: string }>(
        "SELECT id, name FROM _sql_schema_migrations ORDER BY id",
      )
      .toArray()
      .map((row) => [row.id, row.name] as const),
  );
  for (const [id, name] of recorded) {
    const known = migrations[id - 1];
    if (known?.name !== name)
      throw new SqlError(
        `Database has migration ${String(id)} "${name}" that this build does not know; refusing to run against a newer or foreign schema.`,
      );
  }
  const applied: number[] = [];
  for (const migration of migrations) {
    if (recorded.has(migration.id)) continue;
    sql.transactionSync(() => {
      migration.up(sql);
      sql.exec(
        "INSERT INTO _sql_schema_migrations (id, name, applied_at) VALUES (?, ?, ?)",
        migration.id,
        migration.name,
        now(),
      );
    });
    applied.push(migration.id);
  }
  return { applied };
}
