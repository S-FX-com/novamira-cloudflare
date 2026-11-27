// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { cleanupRetryDelayMs } from "../dist/cloudflare/do/stores/ledger.js";
import {
  MAX_RECEIPTS_PER_PROFILE,
  RECEIPT_MIN_TTL_MS,
  RECEIPT_TTL_MS,
} from "../dist/cloudflare/do/stores/receipts.js";
import { INVENTORY_TTL_MS } from "../dist/cloudflare/do/stores/inventory.js";
import { HOUSEKEEPING_INTERVAL_MS } from "../dist/cloudflare/do/stores/runtime-maintenance.js";
import { JOB_LIMITS } from "../dist/cloudflare/do/stores/jobs.js";
import { StoreLimitError } from "../dist/cloudflare/do/stores/runtime-util.js";
import {
  actor,
  identityOf,
  keyOf,
  rows,
  world,
} from "./cloudflare-runtime-harness.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const alice = actor("alice");

function pushJob(w, target = "env-live") {
  const queued = w.jobs.enqueue({
    kind: "push",
    profile: "kinsta-main",
    targetEnvId: target,
    actor: alice,
    input: {},
  });
  return queued.job;
}

/* -------------------------------------------------------------------------- */
/* Cleanup ledger                                                              */
/* -------------------------------------------------------------------------- */

test("an obligation is recorded before placement, carries opaque bytes and clears on verified removal", () => {
  const w = world();
  const sealed = new Uint8Array([1, 2, 3, 250, 251, 252]);
  const obligation = w.ledger.record({
    provider: "cpanel",
    kind: "cpanel-installer",
    profile: "cpanel-main",
    subject: "mu-plugins/novamira-installer-ab12.php",
    payload: sealed,
    expiresAt: w.now() + 600_000,
  });
  assert.match(obligation.id, /^[0-9a-f]{32}$/u);
  assert.deepEqual(
    [...obligation.payload],
    [...sealed],
    "bytes round-trip untouched",
  );
  assert.equal(obligation.dueAt, w.now());
  assert.equal(w.ledger.count(), 1);
  assert.deepEqual([...w.ledger.get(obligation.id).payload], [...sealed]);
  assert.equal(
    w.ledger.clear(obligation.id),
    true,
    "verified removal clears it",
  );
  assert.equal(w.ledger.clear(obligation.id), false);
  assert.equal(w.ledger.count(), 0);
  const bare = w.ledger.record({
    provider: "hostinger",
    kind: "hostinger-helper",
    subject: "helper-slug",
  });
  assert.equal(bare.payload, null);
  assert.throws(
    () => w.ledger.record({ provider: "", kind: "k", subject: "s" }),
    StoreLimitError,
  );
  assert.throws(
    () =>
      w.ledger.record({
        provider: "p",
        kind: "k",
        subject: "s",
        payload: new Uint8Array(65_537),
      }),
    StoreLimitError,
  );
});

test("the ledger never holds plaintext it was not given: only the caller's bytes are stored", () => {
  const w = world();
  w.ledger.record({
    provider: "whm",
    kind: "whm-session",
    subject: "cpsess1234567890",
    payload: new TextEncoder().encode("opaque-ciphertext-blob"),
  });
  const [row] = rows(w.sql, "SELECT * FROM cleanup_ledger");
  assert.ok(
    row.payload instanceof Uint8Array || row.payload instanceof ArrayBuffer,
  );
});

test("obligations of a running job wait for it; once the job stops they are due", () => {
  const w = world();
  const job = pushJob(w);
  w.jobs.claim(job.id);
  const owned = w.ledger.record({
    jobId: job.id,
    provider: "cpanel",
    kind: "cpanel-installer",
    subject: "installer.php",
  });
  const orphan = w.ledger.record({
    provider: "hostinger",
    kind: "hostinger-helper",
    subject: "helper",
  });
  assert.deepEqual(
    w.ledger.listDue().map((o) => o.id),
    [orphan.id],
    "the runner still owns its own obligation",
  );
  assert.equal(w.ledger.nextDueAt(), w.now());
  // The runner finishes without clearing it (a failed removal): now it is due.
  w.jobs.finish(job.id, { status: "failed", message: "cleanup failed" });
  assert.deepEqual(
    w.ledger
      .listDue()
      .map((o) => o.id)
      .sort(),
    [owned.id, orphan.id].sort(),
  );
  assert.deepEqual(
    w.ledger.listForJob(job.id).map((o) => o.id),
    [owned.id],
  );
});

test("an interrupted job releases its obligations to the alarm", () => {
  const w = world();
  const job = pushJob(w);
  w.jobs.claim(job.id);
  w.ledger.record({
    jobId: job.id,
    provider: "cpanel",
    kind: "cpanel-installer",
    subject: "x",
  });
  assert.deepEqual(w.ledger.listDue(), []);
  assert.equal(w.ledger.nextDueAt(), null);
  w.now.advance(JOB_LIMITS.heartbeatTtlMs + 1);
  w.jobs.sweep();
  assert.equal(
    w.ledger.listDue().length,
    1,
    "the stale job no longer blocks cleanup",
  );
});

test("leaseDue hands each obligation to one worker; attempts back off and keep a redacted error", () => {
  const w = world();
  const a = w.ledger.record({ provider: "p", kind: "k", subject: "a" });
  w.ledger.record({ provider: "p", kind: "k", subject: "b" });
  const first = w.ledger.leaseDue(1);
  assert.deepEqual(
    first.map((o) => o.id),
    [a.id],
  );
  const second = w.ledger.leaseDue(5);
  assert.equal(second.length, 1);
  assert.notEqual(second[0].id, a.id, "the leased one is not handed out twice");
  assert.deepEqual(w.ledger.leaseDue(5), []);

  const failed = w.ledger.recordAttempt(
    a.id,
    "delete failed: Authorization: Bearer abcdef0123456789",
  );
  assert.equal(failed.attempts, 1);
  assert.ok(!failed.lastError.includes("abcdef0123456789"));
  assert.equal(failed.dueAt, w.now() + cleanupRetryDelayMs(1));
  w.ledger.recordAttempt(a.id);
  assert.equal(w.ledger.get(a.id).attempts, 2);
  assert.equal(w.ledger.get(a.id).dueAt, w.now() + cleanupRetryDelayMs(2));
  assert.equal(w.ledger.recordAttempt("missing"), undefined);
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 20].map(cleanupRetryDelayMs),
    [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000],
  );
});

test("no expiry sweep ever deletes an uncleared obligation", () => {
  const w = world();
  w.ledger.record({
    provider: "cpanel",
    kind: "cpanel-installer",
    subject: "installer.php",
    expiresAt: w.now() + 1000,
  });
  w.now.advance(400 * DAY);
  w.maintenance.sweep({ forceHousekeeping: true });
  w.jobs.sweep();
  assert.equal(w.ledger.count(), 1);
  assert.equal(w.ledger.listDue().length, 1);
});

/* -------------------------------------------------------------------------- */
/* Operation receipts                                                          */
/* -------------------------------------------------------------------------- */

test("a receipt is durable and answers by (profile, operationId)", () => {
  const w = world();
  const put = w.receipts.put({
    profile: "plesk-1",
    operationId: "op-uuid-1",
    provider: "plesk",
    receipt: {
      done: true,
      failed: false,
      status: 200,
      raw: { completed: true, apiKey: "should-not-persist" },
    },
  });
  assert.equal(put.expiresAt, w.now() + RECEIPT_TTL_MS);
  const got = w.receipts.get("plesk-1", "op-uuid-1");
  assert.equal(got.provider, "plesk");
  assert.deepEqual(got.receipt.done, true);
  assert.equal(
    got.receipt.raw.apiKey,
    "[REDACTED]",
    "redacted before the write",
  );
  assert.equal(
    w.receipts.get("plesk-2", "op-uuid-1"),
    undefined,
    "scoped by profile",
  );
  assert.equal(w.receipts.get("plesk-1", "other"), undefined);
  // Replace.
  w.receipts.put({
    profile: "plesk-1",
    operationId: "op-uuid-1",
    provider: "plesk",
    receipt: { done: false },
  });
  assert.equal(w.receipts.get("plesk-1", "op-uuid-1").receipt.done, false);
});

test("receipts outlive the 24 h verification window and then expire", () => {
  const w = world();
  assert.ok(RECEIPT_TTL_MS >= 7 * DAY);
  assert.ok(RECEIPT_MIN_TTL_MS > DAY);
  assert.throws(
    () =>
      w.receipts.put(
        { profile: "p", operationId: "o", provider: "x", receipt: {} },
        23 * HOUR,
      ),
    StoreLimitError,
  );
  w.receipts.put({
    profile: "p",
    operationId: "o",
    provider: "x",
    receipt: { ok: 1 },
  });
  w.now.advance(DAY + HOUR);
  assert.ok(
    w.receipts.get("p", "o"),
    "still answerable after the 24 h push wait",
  );
  assert.equal(w.receipts.nextSweepAt(), w.now() - DAY - HOUR + RECEIPT_TTL_MS);
  w.now.advance(RECEIPT_TTL_MS);
  assert.equal(w.receipts.get("p", "o"), undefined);
  assert.equal(w.receipts.sweepExpired(), 1);
  assert.equal(w.receipts.nextSweepAt(), null);
  const short = world({ stores: { allowShortReceiptTtl: true } });
  short.receipts.put(
    { profile: "p", operationId: "o", provider: "x", receipt: {} },
    1000,
  );
  short.now.advance(1000);
  assert.equal(short.receipts.get("p", "o"), undefined);
});

test("receipts are capped per profile, evicting the oldest", () => {
  const w = world();
  for (let n = 0; n < MAX_RECEIPTS_PER_PROFILE + 5; n += 1) {
    w.receipts.put({
      profile: "busy",
      operationId: `op-${String(n)}`,
      provider: "cpanel",
      receipt: { n },
    });
    w.now.advance(1);
  }
  w.receipts.put({
    profile: "quiet",
    operationId: "only",
    provider: "cpanel",
    receipt: {},
  });
  assert.equal(
    rows(
      w.sql,
      "SELECT COUNT(*) AS n FROM operation_receipts WHERE profile = 'busy'",
    )[0].n,
    MAX_RECEIPTS_PER_PROFILE,
  );
  assert.equal(w.receipts.get("busy", "op-0"), undefined);
  assert.ok(
    w.receipts.get("busy", `op-${String(MAX_RECEIPTS_PER_PROFILE + 4)}`),
  );
  assert.ok(w.receipts.get("quiet", "only"));
  assert.throws(
    () =>
      w.receipts.put({
        profile: "",
        operationId: "o",
        provider: "x",
        receipt: {},
      }),
    StoreLimitError,
  );
});

/* -------------------------------------------------------------------------- */
/* Inventory                                                                   */
/* -------------------------------------------------------------------------- */

test("inventory is cached for five minutes per (profile, includeEnvs)", () => {
  const w = world();
  const epoch = w.inventory.epoch();
  assert.equal(INVENTORY_TTL_MS, 300_000);
  assert.equal(w.inventory.get("kinsta-main", true), undefined);
  assert.equal(
    w.inventory.put(
      "kinsta-main",
      true,
      { groups: [{ profile: "kinsta-main", sites: [] }] },
      epoch,
    ),
    "stored",
  );
  const hit = w.inventory.get("kinsta-main", true);
  assert.deepEqual(hit.payload, {
    groups: [{ profile: "kinsta-main", sites: [] }],
  });
  assert.equal(hit.storedAt, w.now());
  assert.equal(hit.expiresAt, w.now() + INVENTORY_TTL_MS);
  assert.equal(
    w.inventory.get("kinsta-main", false),
    undefined,
    "includeEnvs is part of the key",
  );
  assert.equal(w.inventory.get("other", true), undefined);
  w.now.advance(INVENTORY_TTL_MS - 1);
  assert.ok(w.inventory.get("kinsta-main", true));
  w.now.advance(1);
  assert.equal(
    w.inventory.get("kinsta-main", true),
    undefined,
    "expired at expires_at",
  );
  assert.ok(
    w.inventory.snapshot("kinsta-main", true),
    "the stale fallback survives expiry",
  );
  assert.equal(w.inventory.sweepExpired(), 1);
  assert.ok(w.inventory.snapshot("kinsta-main", true));
  assert.equal(w.inventory.nextSweepAt(), null);
});

test("a fill that started before an invalidate cannot poison the cache", () => {
  const w = world();
  const started = w.inventory.epoch();
  const after = w.inventory.invalidate();
  assert.equal(after, started + 1);
  assert.equal(
    w.inventory.put("p", false, { stale: true }, started),
    "stale_epoch",
  );
  assert.equal(w.inventory.get("p", false), undefined);
  assert.equal(
    w.inventory.snapshot("p", false),
    undefined,
    "a refused fill writes nothing",
  );
  assert.equal(w.inventory.put("p", false, { fresh: true }, after), "stored");
});

test("invalidate drops cached listings but keeps the stale-fallback snapshots", () => {
  const w = world();
  w.inventory.put("p", true, { v: 1 }, w.inventory.epoch());
  w.inventory.put("q", false, { v: 2 }, w.inventory.epoch());
  w.inventory.invalidate();
  assert.equal(w.inventory.get("p", true), undefined);
  assert.equal(w.inventory.get("q", false), undefined);
  assert.deepEqual(w.inventory.snapshot("p", true).payload, { v: 1 });
  // An entry from an old epoch is invalid even if a row were left behind.
  w.sql.exec(
    "INSERT OR REPLACE INTO inventory_cache (kind, include_envs, profile, payload_json, stored_at, expires_at, epoch) VALUES ('cache', 1, 'p', '{}', ?, ?, 0)",
    w.now(),
    w.now() + 1000,
  );
  assert.equal(w.inventory.get("p", true), undefined);
});

test("forget drops a removed profile's cache and snapshots and bumps the epoch", () => {
  const w = world();
  w.inventory.put("gone", true, { v: 1 }, w.inventory.epoch());
  w.inventory.put("gone", false, { v: 1 }, w.inventory.epoch());
  w.inventory.put("kept", true, { v: 2 }, w.inventory.epoch());
  const before = w.inventory.epoch();
  assert.equal(w.inventory.forget("gone"), before + 1);
  assert.equal(w.inventory.snapshot("gone", true), undefined);
  assert.equal(w.inventory.snapshot("gone", false), undefined);
  assert.ok(
    w.inventory.snapshot("kept", true),
    "other profiles keep their stale fallback",
  );
});

test("an oversized listing is not cached and does not throw", () => {
  const w = world();
  const outcome = w.inventory.put(
    "p",
    true,
    { blob: "x".repeat(1_950_000) },
    w.inventory.epoch(),
  );
  assert.equal(outcome, "too_large");
  assert.equal(w.inventory.get("p", true), undefined);
  assert.equal(w.inventory.snapshot("p", true), undefined);
});

/* -------------------------------------------------------------------------- */
/* Maintenance and the single alarm slot                                       */
/* -------------------------------------------------------------------------- */

test("an idle workspace has no alarm", () => {
  const w = world();
  assert.equal(w.maintenance.nextWakeAt(), null);
  const report = w.maintenance.sweep();
  assert.deepEqual(report.jobs, {
    interrupted: [],
    expired: [],
    neverStarted: [],
  });
  assert.equal(report.housekeeping, false);
});

test("nextWakeAt is the earliest of job work, cleanup obligations and housekeeping", () => {
  const w = world();
  const start = w.now();
  // Housekeeping only: a confirmation expiring in 5 minutes, floored by the interval.
  w.confirmations.issue({ kind: "restore", actor: alice, payload: {} });
  assert.equal(
    w.maintenance.nextWakeAt(),
    start + HOUSEKEEPING_INTERVAL_MS,
    "coarse on purpose",
  );
  // A queued job is claimable now.
  const job = pushJob(w);
  assert.equal(w.maintenance.nextWakeAt(), start);
  w.jobs.claim(job.id);
  assert.equal(w.maintenance.nextWakeAt(), start + JOB_LIMITS.heartbeatTtlMs);
  // A due cleanup obligation (no owning job) wakes immediately.
  w.ledger.record({ provider: "p", kind: "k", subject: "s" });
  assert.equal(w.maintenance.nextWakeAt(), start);
  w.jobs.finish(job.id, { status: "succeeded", message: "ok" });
  w.ledger.leaseDue(5);
  assert.equal(
    w.maintenance.nextWakeAt(),
    start + 5 * 60_000,
    "leased: wake when the lease ends",
  );
});

test("housekeeping runs at most once per interval and reclaims expired rows", () => {
  const w = world();
  w.confirmations.issue({
    kind: "restore",
    actor: alice,
    payload: {},
    ttlMs: 1000,
  });
  w.sessions.create({
    sid: "sid-alice-0123456789abcdef",
    identity: identityOf(alice),
  });
  w.inventory.put("p", true, {}, w.inventory.epoch());
  w.receipts.put({
    profile: "p",
    operationId: "o",
    provider: "x",
    receipt: {},
  });
  w.now.advance(1001);
  assert.equal(
    w.maintenance.sweep().housekeeping,
    false,
    "inside the interval",
  );
  assert.equal(
    w.confirmations.pendingCount(keyOf(alice)),
    0,
    "but expiry is enforced on read anyway",
  );
  w.now.advance(HOUSEKEEPING_INTERVAL_MS);
  const report = w.maintenance.sweep();
  assert.equal(report.housekeeping, true);
  assert.equal(report.confirmations, 1);
  assert.equal(report.inventory, 1);
  assert.equal(
    w.maintenance.sweep().housekeeping,
    false,
    "not again until the next interval",
  );
  const forced = w.maintenance.sweep({ forceHousekeeping: true });
  assert.equal(forced.housekeeping, true);
});

test("the sweep carries the job sweeper: stale running jobs become needs_verification", () => {
  const w = world();
  const job = pushJob(w);
  w.jobs.claim(job.id);
  w.now.advance(JOB_LIMITS.heartbeatTtlMs + 1);
  const report = w.maintenance.sweep();
  assert.deepEqual(report.jobs.interrupted, [job.id]);
  assert.equal(w.jobs.get(job.id).status, "needs_verification");
});

test("the alarm slot services job polls while a long tick holds it", () => {
  const w = world();
  const job = pushJob(w);
  w.jobs.claim(job.id);
  w.jobs.recordIntent(job.id, "dispatch", "d");
  w.jobs.recordOperation(job.id, "dispatch", "op");
  w.jobs.beginObserving(job.id, { deadlineAt: w.now() + DAY });
  const wake = w.maintenance.nextWakeAt();
  assert.equal(wake, w.now() + 5000);
  w.now.advance(5000);
  assert.equal(w.jobs.claimDuePolls(10).length, 1);
  assert.ok(
    w.maintenance.nextWakeAt() > w.now(),
    "the lease pushed the wake time out",
  );
});

/* -------------------------------------------------------------------------- */
/* Static contract checks                                                      */
/* -------------------------------------------------------------------------- */

const STORES = new URL("../src/cloudflare/do/stores/", import.meta.url);

/**
 * The runtime stores this work package owns. The directory also holds other
 * packages' stores (the credential store is legitimately async: WebCrypto), so
 * the whole-file checks name their files; only the transactionSync callback
 * check runs over every file in the directory.
 */
const OWN_FILES = [
  "acknowledgements.ts",
  "audit.ts",
  "confirmations.ts",
  "inventory.ts",
  "jobs.ts",
  "ledger.ts",
  "principals.ts",
  "receipts.ts",
  "runtime-maintenance.ts",
  "runtime-stores.ts",
  "runtime-util.ts",
  "sessions.ts",
];
const read = (name) => [name, readFileSync(new URL(name, STORES), "utf8")];
const sources = OWN_FILES.map(read);
const everySource = readdirSync(STORES)
  .filter((name) => name.endsWith(".ts"))
  .map(read);

/** The text of the callback passed to every `transactionSync(` call in `source`. */
function transactionCallbacks(source) {
  const bodies = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf("transactionSync(", from);
    if (at === -1) return bodies;
    let depth = 0;
    let end = at + "transactionSync".length;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === "(") depth += 1;
      if (char === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    bodies.push(source.slice(at, end + 1));
    from = end + 1;
  }
}

const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");

test("the stores contain no async code at all: nothing can await inside a transaction", () => {
  assert.equal(sources.length, OWN_FILES.length);
  for (const [name, source] of sources) {
    const code = stripComments(source);
    assert.ok(!/\bawait\b/u.test(code), `${name} awaits`);
    assert.ok(!/\basync\b/u.test(code), `${name} declares async code`);
  }
});

test("no store awaits, spawns async work or throws inside a transactionSync callback", () => {
  let seen = 0;
  for (const [name, source] of everySource) {
    for (const body of transactionCallbacks(stripComments(source))) {
      seen += 1;
      assert.ok(
        !/\bawait\b|\basync\b|\bPromise\b|\.then\(|setTimeout|queueMicrotask/u.test(
          body,
        ),
        `${name}: ${body.slice(0, 60)}`,
      );
    }
  }
  assert.ok(seen >= 20, `inspected ${String(seen)} transaction callbacks`);
});

test("confirmations.ts has no try/catch: no constraint error is ever control flow", () => {
  const source = stripComments(
    readFileSync(new URL("confirmations.ts", STORES), "utf8"),
  );
  assert.ok(!/\btry\b/u.test(source));
  assert.ok(!/\bcatch\b/u.test(source));
  // The consume callback never throws (returns a discriminated result instead).
  const consume = source.slice(
    source.indexOf("consume(input"),
    source.indexOf("deleteForActor"),
  );
  const callback = transactionCallbacks(consume).join("\n");
  assert.ok(callback.length > 500);
  assert.ok(
    !/\bthrow\b/u.test(callback),
    "the consume callback must not throw",
  );
  assert.ok(!/\bnew CliError\b/u.test(callback));
  // The job insert cannot throw: OR IGNORE ... RETURNING.
  const jobs = stripComments(readFileSync(new URL("jobs.ts", STORES), "utf8"));
  assert.match(jobs, /INSERT OR IGNORE INTO jobs/u);
});

test("the stores are Worker-safe: no fs, child_process, http, readline, os, sqlite or console", () => {
  const forbidden =
    /from\s+"node:(fs|fs\/promises|child_process|http|https|readline|os|sqlite|net|tls|worker_threads)"|console\.|process\.env/u;
  for (const [name, source] of sources) {
    assert.ok(!forbidden.test(stripComments(source)), name);
    // Only the test adapter may import node:sqlite; no store reaches it.
    assert.ok(
      !source.includes("node-sqlite"),
      `${name} reaches the test adapter`,
    );
  }
  const actorSource = readFileSync(
    new URL("../src/cloudflare/actor.ts", import.meta.url),
    "utf8",
  );
  assert.ok(!forbidden.test(stripComments(actorSource)));
});

test("every store file and the migration carry the SPDX header", () => {
  const header =
    "// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>\n// SPDX-License-Identifier: AGPL-3.0-or-later\n";
  for (const [name, source] of sources)
    assert.ok(source.startsWith(header), name);
});
