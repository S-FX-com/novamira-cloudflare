// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The operator's way out for a cleanup obligation HQ cannot clear by itself
 * (`cleanup.manual_required`): `resolveCleanupObligation`. Dashboard only, a
 * note is required, the decision is audited BEFORE the obligation goes away,
 * and every refusal is the same uniform "Not found".
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  admitMcp,
  human,
  jobsWorld,
  makeClock,
} from "./cloudflare-jobs-harness.mjs";

const ALICE = human("alice");
const BOB = human("bob");
const INPUT = { profile: "main", envId: "env-1", aiAbilities: true };

/** A finished (needs_verification) setup job with `kinds.length` open obligations. */
async function jobWithObligations(
  world,
  kinds = ["whm-session"],
  status = "needs_verification",
  attempted = true,
) {
  const started = await world.ops.startSetup(ALICE, INPUT);
  const id = started.jobId;
  const claimed = world.runtime.jobs.claim(id);
  assert.ok(claimed);
  const ids = kinds.map(
    (kind) =>
      world.runtime.ledger.record({
        jobId: id,
        provider: "whm",
        kind,
        profile: "main",
        subject: "env-1",
        payload: new Uint8Array([1, 2, 3]),
      }).id,
  );
  // HQ always tries first: an obligation can only be ended by hand once it has.
  if (attempted)
    for (const obligation of ids)
      world.runtime.ledger.recordAttempt(obligation, "HQ tried and failed");
  if (status !== "running")
    world.runtime.jobs.finish(id, {
      status: "needs_verification",
      message: "unconfirmed",
    });
  return { id, ids };
}

const refusedAudit = (world) =>
  world
    .audit()
    .filter(
      (row) =>
        row.kind === "cleanup.resolve" && row.detail?.outcome === "refused",
    );
const resolvedAudit = (world) =>
  world
    .audit()
    .filter(
      (row) =>
        row.kind === "cleanup.resolve" && row.detail?.outcome === "resolved",
    );
const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
};

test("an operator ends an obligation: audited with the actor and a redacted note, shown on the job, and the job itself is not settled by it", async () => {
  const world = await jobsWorld();
  const { id, ids } = await jobWithObligations(world, [
    "whm-session",
    "cpanel-installer",
  ]);
  const before = await world.ops.getJobDetail(ALICE, id, {
    includeEvents: true,
  });
  assert.deepEqual(
    before.cleanup.map((entry) => entry.id).sort(),
    [...ids].sort(),
  );
  assert.equal(
    JSON.stringify(before).includes("payload"),
    false,
    "no sealed bytes on the page",
  );

  const note =
    "Checked WHM sessions with Bearer SUPERSECRETTOKEN123 and https://u:pw@host/x?token=abc: none open.";
  const resolved = await world.ops.resolveCleanupObligation(ALICE, ids[0], {
    note,
  });
  assert.equal(resolved.obligationId, ids[0]);
  assert.equal(resolved.jobId, id);
  assert.equal(resolved.kind, "whm-session");
  assert.equal(resolved.remaining, 1);
  assert.equal(world.runtime.ledger.get(ids[0]), undefined);
  assert.ok(world.runtime.ledger.get(ids[1]), "the other one is untouched");

  const [row] = resolvedAudit(world);
  assert.equal(row.actorKey, `${ALICE.tid}:${ALICE.oid}`.toLowerCase());
  assert.equal(row.detail.obligation, ids[0]);
  assert.equal(row.detail.kind, "whm-session");
  assert.equal(row.detail.job, id);
  assert.match(row.detail.note, /none open/);
  const text = JSON.stringify(row);
  for (const secret of ["SUPERSECRETTOKEN123", "u:pw@", "token=abc"])
    assert.equal(text.includes(secret), false, secret);

  const after = await world.ops.getJobDetail(ALICE, id, {
    includeEvents: true,
  });
  assert.equal(after.cleanup.length, 1);
  const event = after.events.find((entry) =>
    /marked resolved/.test(entry.message),
  );
  assert.ok(event);
  assert.match(event.message, /alice@s-fx\.com/);
  assert.equal(event.message.includes("SUPERSECRETTOKEN123"), false);
  assert.equal(
    after.status,
    "needs_verification",
    "ending a cleanup does not settle the job",
  );
});

test("an id that does not exist, or is not even an id, is the uniform not_found", async () => {
  const world = await jobsWorld();
  await jobWithObligations(world);
  for (const id of [
    "0".repeat(32),
    "",
    "../ledger",
    "x".repeat(33),
    "A".repeat(32),
    "0".repeat(31),
    null,
    undefined,
    42,
  ]) {
    const error = await rejection(
      world.ops.resolveCleanupObligation(ALICE, id, { note: "checked" }),
    );
    assert.equal(error.code, "not_found", String(id));
    assert.equal(error.message, "Not found.", String(id));
  }
  assert.equal(world.runtime.ledger.count(), 1);
  assert.equal(resolvedAudit(world).length, 0);
  assert.ok(refusedAudit(world).length >= 1, "refusals are on record");
});

test("an obligation that was already resolved cannot be resolved again; two operators racing end it once", async () => {
  const world = await jobsWorld();
  const { ids } = await jobWithObligations(world);
  await world.ops.resolveCleanupObligation(ALICE, ids[0], { note: "checked" });
  const again = await rejection(
    world.ops.resolveCleanupObligation(BOB, ids[0], { note: "checked too" }),
  );
  assert.equal(again.code, "not_found");
  assert.equal(resolvedAudit(world).length, 1, "decided exactly once");

  const race = await jobsWorld();
  const { ids: raced } = await jobWithObligations(race);
  const results = await Promise.allSettled([
    race.ops.resolveCleanupObligation(ALICE, raced[0], { note: "a" }),
    race.ops.resolveCleanupObligation(BOB, raced[0], { note: "b" }),
    race.ops.resolveCleanupObligation(ALICE, raced[0], { note: "c" }),
  ]);
  assert.equal(
    results.filter((entry) => entry.status === "fulfilled").length,
    1,
  );
  assert.equal(resolvedAudit(race).length, 1);
});

test("the MCP channel can never resolve one: not_found, nothing changes, no decision is recorded", async () => {
  const world = await jobsWorld();
  const { ids } = await jobWithObligations(world);
  const mcp = admitMcp(world, "carol", {
    scopes: ["hq:read", "hq:setup", "hq:push", "hq:restore", "hq:backup"],
  });
  const error = await rejection(
    world.ops.resolveCleanupObligation(mcp, ids[0], { note: "checked" }),
  );
  assert.equal(error.code, "not_found");
  assert.ok(world.runtime.ledger.get(ids[0]));
  assert.equal(resolvedAudit(world).length, 0);
  // A forged channel is no better.
  for (const channel of ["system", "cli", "", undefined]) {
    const forged = { ...ALICE, channel };
    const refused = await rejection(
      world.ops.resolveCleanupObligation(forged, ids[0], { note: "checked" }),
    );
    assert.equal(refused.code, "not_found", String(channel));
  }
  assert.ok(world.runtime.ledger.get(ids[0]));
});

test("HQ always tries first: an obligation it has not attempted cannot be ended by hand", async () => {
  const world = await jobsWorld();
  const { id, ids } = await jobWithObligations(
    world,
    ["whm-session"],
    "needs_verification",
    false,
  );
  const error = await rejection(
    world.ops.resolveCleanupObligation(ALICE, ids[0], { note: "checked" }),
  );
  assert.equal(error.code, "conflict");
  assert.match(error.message, /has not tried/);
  assert.ok(world.runtime.ledger.get(ids[0]));
  assert.equal(resolvedAudit(world).length, 0);
  // After HQ's first attempt it can.
  world.runtime.ledger.recordAttempt(ids[0], "cannot do this by itself");
  const done = await world.ops.resolveCleanupObligation(ALICE, ids[0], {
    note: "checked",
  });
  assert.equal(done.jobId, id);
});

test("a setup that is still running removes its own files: the operator is told to wait", async () => {
  const world = await jobsWorld();
  const { ids } = await jobWithObligations(world, ["whm-session"], "running");
  const error = await rejection(
    world.ops.resolveCleanupObligation(ALICE, ids[0], { note: "checked" }),
  );
  assert.equal(error.code, "conflict");
  assert.match(error.message, /still running/);
  assert.ok(world.runtime.ledger.get(ids[0]));
  assert.equal(resolvedAudit(world).length, 0);
});

test("a note is required: nothing is ended without saying what was checked", async () => {
  const world = await jobsWorld();
  const { ids } = await jobWithObligations(world);
  for (const note of ["", "   ", "\n\t", undefined, null, 7, { a: 1 }]) {
    const error = await rejection(
      world.ops.resolveCleanupObligation(ALICE, ids[0], { note }),
    );
    assert.equal(error.code, "usage_error", JSON.stringify(note));
  }
  assert.ok(world.runtime.ledger.get(ids[0]));
  assert.equal(resolvedAudit(world).length, 0);
});

test("if the decision cannot be recorded, nothing is changed", async () => {
  const world = await jobsWorld();
  const { ids } = await jobWithObligations(world);
  const append = world.runtime.audit.append.bind(world.runtime.audit);
  world.runtime.audit.append = () => {
    throw new Error("audit store unavailable");
  };
  const error = await rejection(
    world.ops.resolveCleanupObligation(ALICE, ids[0], { note: "checked" }),
  );
  assert.equal(error.code, "internal_error");
  assert.ok(world.runtime.ledger.get(ids[0]), "still there");
  world.runtime.audit.append = append;
  await world.ops.resolveCleanupObligation(ALICE, ids[0], { note: "checked" });
  assert.equal(world.runtime.ledger.get(ids[0]), undefined);
});

test("the job detail lists an open obligation with its attempts and a redacted error, flags a manual one, and never shows sealed bytes", async () => {
  const now = makeClock();
  const world = await jobsWorld({ now });
  const { id, ids } = await jobWithObligations(world, ["whm-session"]);
  // A removal HQ cannot do is deferred by a day.
  world.runtime.ledger.defer(
    ids[0],
    24 * 60 * 60_000,
    "WHM cannot list sessions. Bearer LEAKYTOKEN999",
  );
  const [entry] = (await world.ops.getJobDetail(ALICE, id)).cleanup;
  assert.equal(entry.id, ids[0]);
  assert.equal(entry.kind, "whm-session");
  assert.equal(entry.provider, "whm");
  assert.equal(entry.attempts, 2, "the helper's own attempt plus the deferral");
  assert.equal(entry.manual, true);
  assert.equal(JSON.stringify(entry).includes("LEAKYTOKEN999"), false);
  assert.deepEqual(Object.keys(entry).sort(), [
    "attempts",
    "createdAt",
    "id",
    "kind",
    "lastAttemptAt",
    "lastError",
    "manual",
    "provider",
  ]);
  // An ordinary retry is not "manual".
  world.runtime.ledger.recordAttempt(ids[0], "network error");
  assert.equal(
    (await world.ops.getJobDetail(ALICE, id)).cleanup[0].manual,
    false,
  );
  // The list view carries them too.
  const listed = await world.ops.listJobDetails(ALICE, { kind: "setup" });
  assert.equal(listed.find((detail) => detail.id === id).cleanup.length, 1);
});
