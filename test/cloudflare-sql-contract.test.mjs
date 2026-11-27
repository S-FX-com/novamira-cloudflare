// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { runMigrations, SqlError, toBytes } from "../dist/cloudflare/do/sql.js";

function store() {
  const sql = createNodeSqliteStore();
  sql.exec("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER NOT NULL)");
  return sql;
}

test("exec materialises rows and one() requires exactly one", () => {
  const sql = store();
  sql.exec("INSERT INTO t VALUES ('a', 1), ('b', 2)");
  assert.equal(sql.exec("SELECT * FROM t ORDER BY id").toArray().length, 2);
  assert.equal(sql.exec("SELECT n FROM t WHERE id = ?", "a").one().n, 1);
  assert.throws(() => sql.exec("SELECT * FROM t").one(), SqlError);
  assert.throws(
    () => sql.exec("SELECT * FROM t WHERE id = 'zz'").one(),
    SqlError,
  );
});

test("UPDATE ... RETURNING is the claim primitive", () => {
  const sql = store();
  sql.exec("INSERT INTO t VALUES ('job', 0)");
  const claim = () =>
    sql
      .exec("UPDATE t SET n = 1 WHERE id = 'job' AND n = 0 RETURNING id")
      .toArray();
  assert.equal(claim().length, 1);
  assert.equal(claim().length, 0, "a second claim must lose");
});

test("a throw inside transactionSync rolls back every write", () => {
  const sql = store();
  sql.exec("INSERT INTO t VALUES ('plan', 1)");
  assert.throws(() =>
    sql.transactionSync(() => {
      sql.exec("DELETE FROM t WHERE id = 'plan'");
      throw new Error("conflict");
    }),
  );
  assert.equal(
    sql.exec("SELECT * FROM t WHERE id = 'plan'").toArray().length,
    1,
    "the delete was rolled back: throwing UN-burns a confirmation",
  );
});

test("returning a failure result keeps the delete committed (burn on failure)", () => {
  const sql = store();
  sql.exec("INSERT INTO t VALUES ('plan', 1)");
  const outcome = sql.transactionSync(() => {
    sql.exec("DELETE FROM t WHERE id = 'plan'");
    return { ok: false, reason: "conflict" };
  });
  assert.deepEqual(outcome, { ok: false, reason: "conflict" });
  assert.equal(sql.exec("SELECT * FROM t").toArray().length, 0);
  // A retry finds nothing: the uniform not_found of the real consume path.
  const retry = sql.transactionSync(
    () =>
      sql.exec("DELETE FROM t WHERE id = 'plan' RETURNING id").toArray().length,
  );
  assert.equal(retry, 0);
});

test("nested transactionSync uses savepoints and rolls back only the inner scope", () => {
  const sql = store();
  sql.transactionSync(() => {
    sql.exec("INSERT INTO t VALUES ('outer', 1)");
    assert.throws(() =>
      sql.transactionSync(() => {
        sql.exec("INSERT INTO t VALUES ('inner', 2)");
        throw new Error("inner");
      }),
    );
  });
  assert.deepEqual(
    sql
      .exec("SELECT id FROM t")
      .toArray()
      .map((r) => r.id),
    ["outer"],
  );
});

test("an async callback is refused", () => {
  const sql = store();
  assert.throws(() => sql.transactionSync(async () => undefined), SqlError);
});

test("runMigrations applies once, in order, and refuses a foreign schema", () => {
  const sql = createNodeSqliteStore();
  const migrations = [
    { id: 1, name: "one", up: (s) => s.exec("CREATE TABLE a (x INTEGER)") },
    { id: 2, name: "two", up: (s) => s.exec("CREATE TABLE b (x INTEGER)") },
  ];
  assert.deepEqual(runMigrations(sql, migrations).applied, [1, 2]);
  assert.deepEqual(runMigrations(sql, migrations).applied, []);
  assert.throws(
    () => runMigrations(sql, [{ id: 1, name: "renamed", up: () => undefined }]),
    /does not know/,
  );
  assert.throws(
    () =>
      runMigrations(createNodeSqliteStore(), [
        { id: 2, name: "gap", up: () => undefined },
      ]),
    /without gaps/,
  );
});

test("a failing migration leaves no partial schema and is not recorded", () => {
  const sql = createNodeSqliteStore();
  assert.throws(() =>
    runMigrations(sql, [
      {
        id: 1,
        name: "bad",
        up: (s) => {
          s.exec("CREATE TABLE half (x INTEGER)");
          throw new Error("boom");
        },
      },
    ]),
  );
  assert.equal(
    sql.exec("SELECT name FROM sqlite_master WHERE name = 'half'").toArray()
      .length,
    0,
  );
  assert.equal(
    sql.exec("SELECT * FROM _sql_schema_migrations").toArray().length,
    0,
  );
});

test("toBytes normalises ArrayBuffer and Uint8Array", () => {
  assert.deepEqual([...toBytes(new Uint8Array([1, 2]))], [1, 2]);
  assert.deepEqual([...toBytes(new Uint8Array([3, 4]).buffer)], [3, 4]);
  assert.throws(() => toBytes("text"), SqlError);
});

test("BLOB round-trips through the adapter", () => {
  const sql = createNodeSqliteStore();
  sql.exec("CREATE TABLE b (k TEXT PRIMARY KEY, v BLOB)");
  sql.exec("INSERT INTO b VALUES ('k', ?)", new Uint8Array([9, 8, 7]));
  assert.deepEqual(
    [...toBytes(sql.exec("SELECT v FROM b").one().v)],
    [9, 8, 7],
  );
});

test("an ArrayBuffer binding is stored as a BLOB, never silently as NULL", () => {
  // The Durable Object SQL API takes exact-length ArrayBuffers; node:sqlite
  // binds them as NULL. The adapter must behave like production.
  const sql = createNodeSqliteStore();
  sql.exec("CREATE TABLE b (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
  const buffer = new Uint8Array([5, 6, 7]).buffer;
  sql.exec("INSERT INTO b VALUES ('k', ?)", buffer);
  const stored = sql.exec("SELECT v FROM b WHERE k = 'k'").one().v;
  assert.deepEqual([...toBytes(stored)], [5, 6, 7]);
});
