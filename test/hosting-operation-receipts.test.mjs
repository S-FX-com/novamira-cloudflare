// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Synthetic operation receipts: the port, its in-memory default, the adapter
 * over the Durable Object's `operation_receipts` table, and the rule that a
 * receipt is completion evidence and is validated as such.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  CompletedActions,
  IN_MEMORY_RECEIPTS_PER_PROFILE,
  createInMemoryReceiptStore,
} from "../dist/hosting/operation-receipts.js";
import { createDoReceiptStore } from "../dist/cloudflare/do/receipt-store.js";
import { world } from "./cloudflare-runtime-harness.mjs";

const input = (overrides = {}) => ({
  profile: "p",
  operationId: "op-1",
  provider: "plesk",
  receipt: { a: 1 },
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* The in-memory store                                                        */
/* -------------------------------------------------------------------------- */

test("the in-memory store round-trips JSON and keys by profile and operation", () => {
  const store = createInMemoryReceiptStore();
  store.put(input());
  assert.deepEqual(store.get("p", "op-1"), { a: 1 });
  assert.equal(store.get("q", "op-1"), undefined);
  assert.equal(store.get("p", "op-2"), undefined);
  // What comes back is a copy: mutating it changes nothing stored.
  store.get("p", "op-1").a = 2;
  assert.deepEqual(store.get("p", "op-1"), { a: 1 });
});

test("a receipt that is not plain data fails at put, as a durable store would", () => {
  const store = createInMemoryReceiptStore();
  const cycle = {};
  cycle.self = cycle;
  assert.throws(() => store.put(input({ receipt: cycle })), TypeError);
});

test("the in-memory store keeps the newest 32 receipts per profile", () => {
  const store = createInMemoryReceiptStore();
  for (let n = 0; n < IN_MEMORY_RECEIPTS_PER_PROFILE + 5; n += 1)
    store.put(input({ operationId: `op-${String(n)}`, receipt: { n } }));
  assert.equal(store.get("p", "op-0"), undefined);
  assert.equal(store.get("p", "op-4"), undefined);
  assert.deepEqual(store.get("p", "op-5"), { n: 5 });
  assert.deepEqual(store.get("p", "op-36"), { n: 36 });
  // Another profile has its own budget.
  store.put(input({ profile: "other", operationId: "op-0" }));
  assert.deepEqual(store.get("other", "op-0"), { a: 1 });
});

/* -------------------------------------------------------------------------- */
/* CompletedActions                                                           */
/* -------------------------------------------------------------------------- */

test("a rebuilt CompletedActions answers for an id its predecessor minted", async () => {
  const receipts = createInMemoryReceiptStore();
  const first = new CompletedActions("plesk", { profile: "prod", receipts });
  const result = await first.record("backups.create", { backup_id: "b" });
  assert.equal(result.provider, "plesk");
  assert.equal(result.action, "backups.create");
  assert.equal(result.status, 200);
  assert.deepEqual(result.raw, { backup_id: "b" });
  assert.match(result.operationId, /^[0-9a-f-]{36}$/);

  const rebuilt = new CompletedActions("plesk", { profile: "prod", receipts });
  assert.deepEqual(await rebuilt.status(result.operationId), {
    provider: "plesk",
    operationId: result.operationId,
    status: 200,
    done: true,
    failed: false,
    raw: { completed: true },
  });
  // Another profile, another provider, or no shared store: unknown.
  for (const other of [
    new CompletedActions("plesk", { profile: "staging", receipts }),
    new CompletedActions("cpanel", { profile: "prod", receipts }),
    new CompletedActions("plesk", { profile: "prod" }),
  ])
    await assert.rejects(other.status(result.operationId), {
      code: "provider_unsupported",
      message: /unknown operation status/,
    });
});

test("the receipt is written before the id is returned", async () => {
  const order = [];
  const receipts = {
    put: async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push("put landed");
    },
    get: () => undefined,
  };
  const actions = new CompletedActions("whm", { profile: "p", receipts });
  const result = await actions.record("backups.create", {});
  order.push("id returned");
  assert.ok(result.operationId);
  assert.deepEqual(order, ["put landed", "id returned"]);
});

test("a failed write is surfaced, never swallowed", async () => {
  const failure = new Error("disk full");
  const actions = new CompletedActions("cpanel", {
    profile: "p",
    receipts: {
      put: () => {
        throw failure;
      },
      get: () => undefined,
    },
  });
  const error = await actions.record("backups.create", {}).then(
    () => undefined,
    (reason) => reason,
  );
  assert.equal(error.code, "config_error");
  assert.match(error.message, /Verify at the provider before repeating it/);
  assert.equal(error.cause, failure);

  const unreadable = new CompletedActions("cpanel", {
    profile: "p",
    receipts: {
      put: () => undefined,
      get: () => {
        throw failure;
      },
    },
  });
  await assert.rejects(unreadable.status("x"), { code: "config_error" });
});

test("a receipt counts as completion evidence only when it is exactly what record() wrote", async () => {
  const good = (operationId) => ({
    provider: "plesk",
    operationId,
    status: 200,
    done: true,
    failed: false,
    raw: { completed: true },
  });
  const cases = {
    "another operation": () => good("someone-else"),
    "another provider": (id) => ({ ...good(id), provider: "cpanel" }),
    "not done": (id) => ({ ...good(id), done: false }),
    failed: (id) => ({ ...good(id), failed: true }),
    "not a 200": (id) => ({ ...good(id), status: 500 }),
    "no raw": (id) => ({ ...good(id), raw: null }),
    "raw without the marker": (id) => ({
      ...good(id),
      raw: { completed: false },
    }),
    "raw with an extra field": (id) => ({
      ...good(id),
      raw: { completed: true, extra: 1 },
    }),
    "raw is an array": (id) => ({ ...good(id), raw: [true] }),
    "a string": () => "completed",
    null: () => null,
    undefined: () => undefined,
  };
  for (const [label, make] of Object.entries(cases)) {
    const actions = new CompletedActions("plesk", {
      profile: "p",
      receipts: { put: () => undefined, get: (_p, id) => make(id) },
    });
    await assert.rejects(
      actions.status("op-1"),
      {
        code: "provider_unsupported",
      },
      label,
    );
  }
  // The control: the exact shape is accepted, and rebuilt from known fields
  // (an extra top-level field in the stored receipt is not passed through).
  const accepted = new CompletedActions("plesk", {
    profile: "p",
    receipts: {
      put: () => undefined,
      get: (_p, id) => ({ ...good(id), injected: "<script>" }),
    },
  });
  assert.deepEqual(await accepted.status("op-1"), good("op-1"));
});

/* -------------------------------------------------------------------------- */
/* The Durable Object adapter                                                 */
/* -------------------------------------------------------------------------- */

test("the DO adapter unwraps the stored row and survives a rebuilt store", async () => {
  const { receipts, sql, now } = world();
  const store = createDoReceiptStore(receipts);
  const actions = new CompletedActions("plesk", {
    profile: "prod",
    receipts: store,
  });
  const result = await actions.record("backups.restore", { backup_id: "b" });

  // What the port returns is the receipt, not the `{ profile, ... }` row.
  const stored = store.get("prod", result.operationId);
  assert.equal(stored.operationId, result.operationId);
  assert.equal(stored.createdAt, undefined);
  assert.equal(stored.raw.completed, true);

  // A second adapter over the same tables (a new Durable Object instance).
  const { OperationReceipts } =
    await import("../dist/cloudflare/do/stores/receipts.js");
  const again = new CompletedActions("plesk", {
    profile: "prod",
    receipts: createDoReceiptStore(new OperationReceipts(sql, { now })),
  });
  assert.equal((await again.status(result.operationId)).done, true);
  assert.equal(store.get("staging", result.operationId), undefined);

  // The row is durable and holds no action input, only the redacted status.
  const [row] = sql
    .exec("SELECT profile, provider, receipt_json FROM operation_receipts")
    .toArray();
  assert.equal(row.profile, "prod");
  assert.equal(row.provider, "plesk");
  assert.doesNotMatch(row.receipt_json, /backup_id|"b"/);
});

test("the DO adapter lets a store refusal through as an error", () => {
  const { receipts } = world();
  const store = createDoReceiptStore(receipts);
  // An empty profile is refused by the table's store.
  assert.throws(() => store.put(input({ profile: "" })), /receipt needs/);
});
