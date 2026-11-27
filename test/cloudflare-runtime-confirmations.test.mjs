// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { CliError } from "../dist/errors.js";
import {
  DEFAULT_CONFIRMATION_TTL_MS,
  MAX_CONFIRMATIONS_PER_PRINCIPAL,
} from "../dist/cloudflare/do/stores/confirmations.js";
import { StoreLimitError } from "../dist/cloudflare/do/stores/runtime-util.js";
import {
  actor,
  keyOf,
  mcpActor,
  pushConfirmation,
  rows,
  twoConnections,
  world,
} from "./cloudflare-runtime-harness.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The public verdict of a failed consume: what a caller is allowed to branch on. */
const publicVerdict = (outcome) => ({ ok: outcome.ok, reason: outcome.reason });

test("issue returns a 32-byte base64url id and stores only its sha256", () => {
  const w = world();
  const who = actor();
  const { confirmationId, expiresAt } = pushConfirmation(w, who);
  assert.match(confirmationId, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(expiresAt, w.now() + DEFAULT_CONFIRMATION_TTL_MS);
  assert.equal(DEFAULT_CONFIRMATION_TTL_MS, 5 * 60_000);
  const [row] = rows(w.sql, "SELECT * FROM confirmations");
  assert.equal(row.id_hash, sha256(confirmationId));
  const dump = JSON.stringify(rows(w.sql, "SELECT * FROM confirmations"));
  assert.ok(!dump.includes(confirmationId), "the raw id is never stored");
  assert.equal(row.actor_key, keyOf(who));
  assert.equal(row.payload_hash, sha256(row.payload_json));
});

test("payload hash is independent of key order", () => {
  const w = world();
  const who = actor();
  for (const payload of [
    { a: 1, b: { y: 2, x: 1 } },
    { b: { x: 1, y: 2 }, a: 1 },
  ])
    w.confirmations.issue({ kind: "restore", actor: who, payload });
  const hashes = rows(w.sql, "SELECT payload_hash FROM confirmations").map(
    (row) => row.payload_hash,
  );
  assert.equal(new Set(hashes).size, 1);
});

test("consume starts a queued job whose id is the confirmation id", () => {
  const w = world();
  const who = actor("alice");
  const { confirmationId } = pushConfirmation(w, who);
  const outcome = w.confirmations.consume({
    id: confirmationId,
    kind: "push",
    actor: who,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.created, true);
  assert.equal(outcome.job.id, confirmationId);
  assert.equal(outcome.job.status, "queued");
  assert.equal(outcome.job.kind, "push");
  assert.equal(outcome.job.profile, "kinsta-main");
  assert.equal(outcome.job.targetEnvId, "env-live");
  assert.equal(outcome.job.actorKey, keyOf(who));
  assert.deepEqual(outcome.job.input, {
    source: "env-stage",
    target: "env-live",
    scope: "database",
  });
  assert.deepEqual(outcome.job.meta, { name: "stage-live" });
  assert.deepEqual(outcome.confirmation.payload, outcome.job.input);
  assert.equal(
    rows(w.sql, "SELECT * FROM confirmations").length,
    0,
    "the confirmation is gone",
  );
});

test("a double apply of one id succeeds exactly once (sequential by construction)", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = pushConfirmation(w, who);
  const input = { id: confirmationId, kind: "push", actor: who };
  const results = [
    w.confirmations.consume(input),
    w.confirmations.consume(input),
  ];
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.deepEqual(publicVerdict(results[1]), {
    ok: false,
    reason: "not_found",
  });
  assert.equal(rows(w.sql, "SELECT * FROM jobs").length, 1);
});

test("two connections to one database: the second consume finds nothing", () => {
  const pair = twoConnections();
  try {
    const who = actor();
    const { confirmationId } = pushConfirmation(pair.first, who);
    const input = { id: confirmationId, kind: "push", actor: who };
    const a = pair.first.confirmations.consume(input);
    const b = pair.second.confirmations.consume(input);
    assert.deepEqual([a.ok, b.ok], [true, false]);
    assert.equal(b.reason, "not_found");
    assert.equal(rows(pair.second.sql, "SELECT * FROM jobs").length, 1);
  } finally {
    pair.cleanup();
  }
});

test("a failed apply then a retry returns not_found (expired)", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = pushConfirmation(w, who);
  w.now.advance(DEFAULT_CONFIRMATION_TTL_MS);
  const input = { id: confirmationId, kind: "push", actor: who };
  const first = w.confirmations.consume(input);
  assert.deepEqual(publicVerdict(first), { ok: false, reason: "not_found" });
  assert.equal(first.detail, "expired");
  w.now.set(w.now() - DEFAULT_CONFIRMATION_TTL_MS); // even if the clock went back
  const retry = w.confirmations.consume(input);
  assert.deepEqual(publicVerdict(retry), { ok: false, reason: "not_found" });
  assert.equal(retry.detail, "missing", "the failed apply burned it");
  assert.equal(rows(w.sql, "SELECT * FROM jobs").length, 0);
});

test("expiry is inclusive: expires_at <= now is expired", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = w.confirmations.issue({
    kind: "restore",
    actor: who,
    payload: {},
    ttlMs: 1000,
  });
  w.now.advance(999);
  const alive = w.confirmations.issue({
    kind: "restore",
    actor: who,
    payload: {},
    ttlMs: 1000,
  });
  const ok = w.confirmations.consume({
    id: alive.confirmationId,
    kind: "restore",
    actor: who,
  });
  assert.equal(ok.ok, true, "999 ms into a 1000 ms TTL is still valid");
  w.now.advance(1);
  const expired = w.confirmations.consume({
    id: confirmationId,
    kind: "restore",
    actor: who,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.detail, "expired");
});

test("wrong user, client, grant, channel and kind all look identical to expired", () => {
  const owner = actor("alice");
  const attempts = [
    ["wrong user", actor("mallory"), "push"],
    ["wrong kind", owner, "restore"],
    [
      "dashboard confirmation applied through MCP",
      mcpActor("alice", "client-1", "grant-1"),
      "push",
    ],
  ];
  const baseline = (() => {
    const w = world();
    const { confirmationId } = pushConfirmation(w, owner);
    w.now.advance(DEFAULT_CONFIRMATION_TTL_MS);
    return publicVerdict(
      w.confirmations.consume({
        id: confirmationId,
        kind: "push",
        actor: owner,
      }),
    );
  })();
  assert.deepEqual(baseline, { ok: false, reason: "not_found" });
  const unknown = publicVerdict(
    world().confirmations.consume({
      id: "A".repeat(43),
      kind: "push",
      actor: owner,
    }),
  );
  assert.deepEqual(unknown, baseline);
  for (const [label, who, kind] of attempts) {
    const w = world();
    const { confirmationId } = pushConfirmation(w, owner);
    const outcome = w.confirmations.consume({
      id: confirmationId,
      kind,
      actor: who,
    });
    assert.deepEqual(publicVerdict(outcome), baseline, label);
    assert.equal(rows(w.sql, "SELECT * FROM jobs").length, 0, label);
    // Burned: the rightful owner cannot use it afterwards either.
    const after = w.confirmations.consume({
      id: confirmationId,
      kind: "push",
      actor: owner,
    });
    assert.deepEqual(publicVerdict(after), baseline, `${label}: burned`);
  }
});

test("MCP confirmations bind to client and grant; wrong client or grant looks like expiry", () => {
  const baseline = { ok: false, reason: "not_found" };
  const cases = [
    ["wrong client", mcpActor("alice", "client-2", "grant-1")],
    ["wrong grant", mcpActor("alice", "client-1", "grant-2")],
    ["dashboard channel", actor("alice")],
  ];
  for (const [label, who] of cases) {
    const w = world();
    const { confirmationId } = pushConfirmation(w, mcpActor("alice"));
    const outcome = w.confirmations.consume({
      id: confirmationId,
      kind: "push",
      actor: who,
    });
    assert.deepEqual(publicVerdict(outcome), baseline, label);
    assert.equal(outcome.detail, "not_owner", label);
  }
  const w = world();
  const { confirmationId } = pushConfirmation(w, mcpActor("alice"));
  const ok = w.confirmations.consume({
    id: confirmationId,
    kind: "push",
    actor: mcpActor("alice"),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.job.clientId, "client-1");
  assert.equal(ok.job.grantId, "grant-1");
  assert.equal(ok.job.channel, "mcp");
});

test("an active job blocks the apply, and the conflict path leaves the confirmation burned", () => {
  const w = world();
  const who = actor();
  const first = pushConfirmation(w, who);
  const second = pushConfirmation(w, who);
  const started = w.confirmations.consume({
    id: first.confirmationId,
    kind: "push",
    actor: who,
  });
  assert.equal(started.ok, true);
  const blocked = w.confirmations.consume({
    id: second.confirmationId,
    kind: "push",
    actor: who,
  });
  assert.deepEqual(publicVerdict(blocked), { ok: false, reason: "conflict" });
  assert.equal(blocked.detail, "active_job");
  assert.equal(blocked.activeJobId, first.confirmationId);
  assert.equal(rows(w.sql, "SELECT * FROM jobs").length, 1);
  // The target is released...
  const claimed = w.jobs.claim(first.confirmationId);
  assert.ok(claimed);
  w.jobs.finish(first.confirmationId, { status: "succeeded", message: "done" });
  // ...but the blocked confirmation stays burned.
  const retry = w.confirmations.consume({
    id: second.confirmationId,
    kind: "push",
    actor: who,
  });
  assert.deepEqual(publicVerdict(retry), { ok: false, reason: "not_found" });
  assert.equal(retry.detail, "missing");
});

test("an unconfirmed push holds the target; an unconfirmed restore does not", () => {
  const w = world();
  const who = actor();
  const run = (kind, confirmation) => {
    const { confirmationId } = confirmation;
    const started = w.confirmations.consume({
      id: confirmationId,
      kind,
      actor: who,
    });
    assert.equal(started.ok, true);
    w.jobs.claim(confirmationId);
    w.jobs.finish(confirmationId, {
      status: "needs_verification",
      message: "?",
    });
  };
  run("push", pushConfirmation(w, who));
  const blocked = w.confirmations.consume({
    id: pushConfirmation(w, who).confirmationId,
    kind: "push",
    actor: who,
  });
  assert.equal(
    blocked.detail,
    "active_job",
    "replay guard: needs_verification blocks",
  );

  const restoreIssue = () =>
    w.confirmations.issue({
      kind: "restore",
      actor: who,
      payload: { backup: "1" },
      job: { kind: "restore", profile: "kinsta-main", targetEnvId: "env-live" },
    });
  run("restore", restoreIssue());
  const again = w.confirmations.consume({
    id: restoreIssue().confirmationId,
    kind: "restore",
    actor: who,
  });
  assert.equal(
    again.ok,
    true,
    "restores may be retried after an unverified one",
  );
});

test("restore and backup-create share one scope; push has its own", () => {
  const w = world();
  const who = actor();
  const issue = (kind) =>
    w.confirmations.issue({
      kind,
      actor: who,
      payload: {},
      job: { kind, profile: "p", targetEnvId: "e" },
    });
  const consume = (kind, issued) =>
    w.confirmations.consume({ id: issued.confirmationId, kind, actor: who });
  assert.equal(consume("restore", issue("restore")).ok, true);
  assert.equal(consume("backup-create", issue("backup-create")).ok, false);
  assert.equal(
    consume("push", issue("push")).ok,
    true,
    "push scope is separate",
  );
});

test("a confirmation without a job (inline apply) burns and returns the payload", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = w.confirmations.issue({
    kind: "provider-removal",
    actor: who,
    payload: { profile: "kinsta-main" },
  });
  const outcome = w.confirmations.consume({
    id: confirmationId,
    kind: "provider-removal",
    actor: who,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.job, null);
  assert.deepEqual(outcome.confirmation.payload, { profile: "kinsta-main" });
  assert.equal(
    w.confirmations.consume({
      id: confirmationId,
      kind: "provider-removal",
      actor: who,
    }).ok,
    false,
  );
});

test("idempotent start: replayExisting returns the same job for the same actor only", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = w.confirmations.issue({
    kind: "restore",
    actor: who,
    payload: { backup: "7" },
    job: { kind: "restore", profile: "p", targetEnvId: "e" },
  });
  const input = {
    id: confirmationId,
    kind: "restore",
    actor: who,
    replayExisting: "restore",
  };
  const first = w.confirmations.consume(input);
  const second = w.confirmations.consume(input);
  assert.equal(first.created, true);
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.job.id, first.job.id);
  const stranger = w.confirmations.consume({
    ...input,
    actor: actor("mallory"),
  });
  assert.deepEqual(publicVerdict(stranger), { ok: false, reason: "not_found" });
  const wrongKind = w.confirmations.consume({
    ...input,
    replayExisting: "push",
  });
  assert.equal(wrongKind.ok, false);
  // Without the option, a second apply is not_found.
  assert.equal(
    w.confirmations.consume({ id: confirmationId, kind: "restore", actor: who })
      .ok,
    false,
  );
});

test("a failed apply never creates a job that a replay could find", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = pushConfirmation(w, who);
  w.now.advance(DEFAULT_CONFIRMATION_TTL_MS + 1);
  const outcome = w.confirmations.consume({
    id: confirmationId,
    kind: "push",
    actor: who,
    replayExisting: "push",
  });
  assert.deepEqual(publicVerdict(outcome), { ok: false, reason: "not_found" });
});

test("the per-principal cap is enforced after an expiry sweep at issue time", () => {
  const w = world();
  const who = actor();
  for (let n = 0; n < MAX_CONFIRMATIONS_PER_PRINCIPAL; n += 1)
    w.confirmations.issue({ kind: "restore", actor: who, payload: { n } });
  assert.throws(
    () => w.confirmations.issue({ kind: "restore", actor: who, payload: {} }),
    (error) => error instanceof CliError && error.code === "conflict",
  );
  // Another principal is unaffected.
  w.confirmations.issue({ kind: "restore", actor: actor("bob"), payload: {} });
  w.now.advance(DEFAULT_CONFIRMATION_TTL_MS);
  w.confirmations.issue({ kind: "restore", actor: who, payload: {} });
  assert.equal(w.confirmations.pendingCount(keyOf(who)), 1);
});

test("issue validates everything consume's INSERT depends on", () => {
  const w = world();
  const who = actor();
  const bad = (overrides) =>
    assert.throws(
      () =>
        w.confirmations.issue({
          kind: "push",
          actor: who,
          payload: {},
          job: { kind: "push", profile: "p", targetEnvId: "e" },
          ...overrides,
        }),
      StoreLimitError,
    );
  bad({ job: { kind: "push", profile: "", targetEnvId: "e" } });
  bad({ job: { kind: "push", profile: "p", targetEnvId: " " } });
  bad({ job: { kind: "nope", profile: "p", targetEnvId: "e" } });
  bad({ kind: "Bad Kind" });
  bad({ ttlMs: 0 });
  bad({ ttlMs: 2 * 60 * 60_000 });
  bad({ payload: { fn: () => 1 } });
  bad({ payload: { n: Number.NaN } });
  bad({ payload: { big: "x".repeat(300_000) } });
  // MCP must be bound; a dashboard confirmation must not be.
  assert.throws(
    () =>
      w.confirmations.issue({
        kind: "push",
        actor: { ...who, channel: "mcp" },
        payload: {},
      }),
    StoreLimitError,
  );
  assert.throws(
    () =>
      w.confirmations.issue({
        kind: "push",
        actor: who,
        clientId: "client-1",
        payload: {},
      }),
    StoreLimitError,
  );
});

test("garbage ids are not_found without touching the database", () => {
  const w = world();
  const who = actor();
  for (const id of [
    "",
    "short",
    "A".repeat(42),
    "A".repeat(44),
    "!".repeat(43),
    "a b",
  ]) {
    const outcome = w.confirmations.consume({ id, kind: "push", actor: who });
    assert.deepEqual(publicVerdict(outcome), {
      ok: false,
      reason: "not_found",
    });
    assert.equal(outcome.detail, "malformed");
  }
});

test("the unique index fires on a raw duplicate insert but consume never reaches it", () => {
  const w = world();
  const who = actor();
  const { confirmationId } = pushConfirmation(w, who);
  assert.equal(
    w.confirmations.consume({ id: confirmationId, kind: "push", actor: who })
      .ok,
    true,
  );
  const duplicate = () =>
    w.sql.exec(
      `INSERT INTO jobs (id, kind, scope, status, profile, target_env_id, actor_key, channel, input_json, created_at, updated_at)
       VALUES ('rawduplicate1', 'push', 'push', 'queued', 'kinsta-main', 'env-live', 'k', 'dashboard', '{}', 1, 1)`,
    );
  assert.throws(duplicate, /UNIQUE/u, "the last-line guard is real");
  // The application path returns a result instead.
  const second = pushConfirmation(w, who);
  const blocked = w.confirmations.consume({
    id: second.confirmationId,
    kind: "push",
    actor: who,
  });
  assert.deepEqual(publicVerdict(blocked), { ok: false, reason: "conflict" });
  // A needs_verification push row also trips the raw index (same predicate).
  w.jobs.claim(confirmationId);
  w.jobs.finish(confirmationId, { status: "needs_verification", message: "?" });
  assert.throws(duplicate, /UNIQUE/u);
  // Once resolved the index lets go.
  w.jobs.resolveVerification(confirmationId, {
    outcome: "succeeded",
    message: "verified",
    resolvedBy: "provider",
  });
  duplicate();
});

test("capacity: a full live queue answers conflict and still burns the id", () => {
  const w = world();
  const who = actor();
  // 100 live pushes on distinct targets is the push cap.
  for (let n = 0; n < 100; n += 1) {
    const issued = pushConfirmation(w, who, `env-${String(n)}`);
    const outcome = w.confirmations.consume({
      id: issued.confirmationId,
      kind: "push",
      actor: who,
    });
    assert.equal(outcome.ok, true, `push ${String(n)}`);
  }
  const extra = pushConfirmation(w, who, "env-extra");
  const full = w.confirmations.consume({
    id: extra.confirmationId,
    kind: "push",
    actor: who,
  });
  assert.deepEqual(publicVerdict(full), { ok: false, reason: "conflict" });
  assert.equal(full.detail, "capacity");
  assert.equal(
    w.confirmations.consume({
      id: extra.confirmationId,
      kind: "push",
      actor: who,
    }).detail,
    "missing",
  );
});

test("kill-switch helpers: deleteForActor removes only that principal's confirmations", () => {
  const w = world();
  const alice = actor("alice");
  const bob = actor("bob");
  pushConfirmation(w, alice);
  pushConfirmation(w, alice, "env-2");
  pushConfirmation(w, bob, "env-3");
  assert.equal(w.confirmations.deleteForActor(keyOf(alice)), 2);
  assert.equal(w.confirmations.pendingCount(keyOf(alice)), 0);
  assert.equal(w.confirmations.pendingCount(keyOf(bob)), 1);
});

test("sweepExpired reclaims only expired rows and nextSweepAt tracks the earliest", () => {
  const w = world();
  const who = actor();
  assert.equal(w.confirmations.nextSweepAt(), null);
  w.confirmations.issue({
    kind: "restore",
    actor: who,
    payload: {},
    ttlMs: 1000,
  });
  w.confirmations.issue({
    kind: "restore",
    actor: who,
    payload: {},
    ttlMs: 5000,
  });
  assert.equal(w.confirmations.nextSweepAt(), w.now() + 1000);
  w.now.advance(1000);
  assert.equal(w.confirmations.sweepExpired(), 1);
  assert.equal(w.confirmations.nextSweepAt(), w.now() + 4000);
});
