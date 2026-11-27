// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  actor,
  identityOf,
  keyOf,
  migratedDb,
  world,
} from "./cloudflare-runtime-harness.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const alice = actor("alice");
const bob = actor("bob");

test("a full synthetic operation status survives put/get unchanged", () => {
  const w = world();
  const status = {
    provider: "plesk",
    operationId: "op-synthetic-1",
    status: 200,
    done: true,
    failed: false,
    message: "Push completed.",
    raw: { completed: true, id: "abc", output: "ok", exitCode: 0 },
  };
  w.receipts.put({
    profile: "plesk-1",
    operationId: status.operationId,
    provider: status.provider,
    receipt: status,
  });
  assert.deepEqual(
    w.receipts.get("plesk-1", status.operationId).receipt,
    status,
  );
});

/**
 * Nesting `transactionSync` inside a Durable Object was not probed, and the
 * node adapter hides it with savepoints. This wraps the store so that any
 * nesting throws, then drives every public mutating method of every store.
 */
test("no store opens a transaction inside another", () => {
  const real = migratedDb();
  let depth = 0;
  const strict = {
    exec: (query, ...bindings) => real.exec(query, ...bindings),
    transactionSync(fn) {
      assert.equal(depth, 0, "nested transactionSync");
      depth += 1;
      try {
        return real.transactionSync(fn);
      } finally {
        depth -= 1;
      }
    },
  };
  const w = world({ sql: strict });

  // confirmations, jobs, claims, intents, polls, resolution
  const issued = w.confirmations.issue({
    kind: "push",
    actor: alice,
    payload: { a: 1 },
    job: { kind: "push", profile: "p", targetEnvId: "e" },
  });
  const apply = () =>
    w.confirmations.consume({
      id: issued.confirmationId,
      kind: "push",
      actor: alice,
      replayExisting: "push",
    });
  apply();
  apply();
  const id = issued.confirmationId;
  w.jobs.claimNextBatch(4);
  w.jobs.heartbeat(id);
  w.jobs.recordIntent(id, "dispatch", "d");
  w.jobs.recordOperation(id, "dispatch", "op");
  w.jobs.beginObserving(id, { deadlineAt: w.now() + DAY });
  w.now.advance(10_000);
  w.jobs.claimDuePolls(5);
  w.jobs.recordPoll(id, { state: { n: 1 } });
  w.jobs.appendEvent(id, "info", "x");
  w.jobs.finish(id, { status: "needs_verification", message: "?" });
  w.jobs.resolveVerification(id, {
    outcome: "succeeded",
    message: "v",
    resolvedBy: "operator",
  });
  const setup = w.jobs.enqueue({
    kind: "setup",
    profile: "p",
    targetEnvId: "e2",
    actor: alice,
    input: {},
  }).job;
  w.jobs.claim(setup.id);
  w.jobs.settleFailure(setup.id, { message: "boom" });
  w.jobs.enqueue({
    kind: "restore",
    profile: "p",
    targetEnvId: "e3",
    actor: bob,
    input: {},
  });
  w.jobs.failQueuedFor(keyOf(bob), "disabled");
  w.jobs.interruptOrphans();
  w.jobs.sweep();

  // sessions, principals, grants, kill switch
  const { sidHash } = w.sessions.create({
    sid: "sid-nested-0123456789abcdef",
    identity: identityOf(alice),
  });
  w.sessions.touch(sidHash);
  w.now.advance(2 * HOUR);
  w.sessions.markRevalidated(sidHash);
  w.grants.add({
    identity: identityOf(bob),
    grantId: "g",
    clientId: "c",
    scopes: ["hq:read"],
  });
  w.maintenance.killPrincipal(keyOf(bob), { by: "system" });

  // ledger, receipts, inventory (including forget), audit, acknowledgements, sweeps
  const obligation = w.ledger.record({
    provider: "p",
    kind: "k",
    subject: "s",
  });
  w.ledger.leaseDue(5);
  w.ledger.recordAttempt(obligation.id, "e");
  w.ledger.clear(obligation.id);
  w.receipts.put({
    profile: "p",
    operationId: "o",
    provider: "x",
    receipt: {},
  });
  w.inventory.put("p", true, {}, w.inventory.epoch());
  w.inventory.invalidate();
  w.inventory.forget("p");
  w.audit.append({ actor: alice, kind: "x.y" });
  w.acknowledgements.record(keyOf(alice));
  w.maintenance.sweep({ forceHousekeeping: true });
  assert.equal(depth, 0);
});
