// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  actorKey,
  parseActorKey,
  sameOptional,
} from "../dist/cloudflare/actor.js";
import { ACKNOWLEDGEMENT_VERSION } from "../dist/cloudflare/do/stores/acknowledgements.js";
import { AUDIT_LIMITS } from "../dist/cloudflare/do/stores/audit.js";
import {
  MAX_GRANTS_PER_PRINCIPAL,
  PrincipalStore,
} from "../dist/cloudflare/do/stores/principals.js";
import { StoreLimitError } from "../dist/cloudflare/do/stores/runtime-util.js";
import {
  hashSessionId,
  MAX_SESSIONS_PER_PRINCIPAL,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  SESSION_REVALIDATE_MS,
  SessionStore,
} from "../dist/cloudflare/do/stores/sessions.js";
import {
  actor,
  identityOf,
  keyOf,
  makeClock,
  mcpActor,
  pushConfirmation,
  rows,
  world,
} from "./cloudflare-runtime-harness.mjs";

const alice = actor("alice");
const SID = "sid-alice-0123456789abcdef";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function login(w, who = alice, sid = SID, roles = ["Operator"]) {
  const created = w.sessions.create({ sid, identity: identityOf(who), roles });
  assert.equal(created.ok, true);
  return created;
}

/* -------------------------------------------------------------------------- */
/* Actor                                                                       */
/* -------------------------------------------------------------------------- */

test("actorKey is lower-case tid:oid and rejects ambiguous parts", () => {
  assert.equal(
    actorKey({ tid: "AAAA-1111", oid: "BBBB-2222" }),
    "aaaa-1111:bbbb-2222",
  );
  assert.deepEqual(parseActorKey("aaaa-1111:bbbb-2222"), {
    tid: "aaaa-1111",
    oid: "bbbb-2222",
  });
  for (const bad of ["", "a:b:c", "A:b", "only"])
    assert.equal(parseActorKey(bad), undefined, bad);
  for (const [tid, oid] of [
    ["", "o"],
    ["t", ""],
    ["t:x", "o"],
    ["t", "o:x"],
    ["t u", "o"],
    ["t", "o\u0000"],
  ])
    assert.throws(() => actorKey({ tid, oid }), TypeError, `${tid}|${oid}`);
  assert.equal(sameOptional(undefined, null), true);
  assert.equal(sameOptional("a", undefined), false);
});

/* -------------------------------------------------------------------------- */
/* Sessions                                                                    */
/* -------------------------------------------------------------------------- */

test("a session stores sha256(sid), never the sid", () => {
  const w = world();
  const created = login(w);
  assert.equal(created.sidHash, createHash("sha256").update(SID).digest("hex"));
  assert.equal(created.sidHash, hashSessionId(SID));
  const dump = JSON.stringify(rows(w.sql, "SELECT * FROM sessions"));
  assert.ok(!dump.includes(SID));
  const lookup = w.sessions.lookup(created.sidHash);
  assert.equal(lookup.ok, true);
  assert.equal(lookup.session.principalKey, keyOf(alice));
  assert.equal(lookup.session.upn, "alice@s-fx.com");
  assert.deepEqual(lookup.session.roles, ["Operator"]);
  assert.equal(lookup.session.expiresAt, w.now() + SESSION_ABSOLUTE_MS);
  assert.equal(lookup.session.revalidateAt, w.now() + SESSION_REVALIDATE_MS);
  assert.throws(
    () => w.sessions.create({ sid: "short", identity: identityOf(alice) }),
    TypeError,
  );
  assert.equal(w.sessions.lookup("0".repeat(64)).reason, "unknown");
});

test("the lifetime matrix: idle 2 h, absolute 10 h, revalidation every 60 min", () => {
  const w = world();
  const { sidHash } = login(w);
  assert.equal(SESSION_IDLE_MS, 2 * HOUR);
  assert.equal(SESSION_ABSOLUTE_MS, 10 * HOUR);
  assert.equal(SESSION_REVALIDATE_MS, HOUR);

  // Fresh.
  assert.equal(w.sessions.lookup(sidHash).ok, true);
  // 59:59 in: still fine; 60:00: revalidation is due, with the session handed back.
  w.now.advance(HOUR - 1000);
  assert.equal(w.sessions.lookup(sidHash).ok, true);
  w.now.advance(1000);
  const due = w.sessions.lookup(sidHash);
  assert.deepEqual([due.ok, due.reason], [false, "revalidation_due"]);
  assert.equal(due.session.sidHash, sidHash);

  // Revalidation re-arms the clock and refreshes display claims.
  const renewed = w.sessions.markRevalidated(sidHash, {
    upn: "alice@s-fx.com",
    name: "Alice A.",
    roles: ["Operator", "Admin"],
  });
  assert.equal(renewed.name, "Alice A.");
  assert.deepEqual(renewed.roles, ["Operator", "Admin"]);
  assert.equal(w.sessions.lookup(sidHash).ok, true);
});

test("idle timeout: 2 h without a touch ends the session; a touch extends it", () => {
  const w = world();
  const { sidHash } = login(w);
  // Keep it active with periodic touches (and revalidations) for 6 hours.
  for (let step = 0; step < 12; step += 1) {
    w.now.advance(30 * MINUTE);
    const verdict = w.sessions.lookup(sidHash);
    if (!verdict.ok && verdict.reason === "revalidation_due")
      assert.ok(w.sessions.markRevalidated(sidHash));
    assert.equal(w.sessions.lookup(sidHash).ok, true, `step ${String(step)}`);
    assert.equal(w.sessions.touch(sidHash), true);
  }
  // Now go quiet for exactly the idle window.
  w.now.advance(SESSION_IDLE_MS - 1);
  assert.notEqual(w.sessions.lookup(sidHash).reason, "idle");
  w.now.advance(1);
  assert.deepEqual(
    [w.sessions.lookup(sidHash).ok, w.sessions.lookup(sidHash).reason],
    [false, "idle"],
  );
  assert.equal(
    w.sessions.touch(sidHash),
    false,
    "an idle session cannot be touched back to life",
  );
  assert.equal(w.sessions.markRevalidated(sidHash), undefined);
});

test("the absolute lifetime holds even for a session that is touched continuously", () => {
  const w = world();
  const { sidHash } = login(w);
  const end = w.now() + SESSION_ABSOLUTE_MS;
  while (w.now() < end - 15 * MINUTE) {
    w.now.advance(15 * MINUTE);
    const verdict = w.sessions.lookup(sidHash);
    if (!verdict.ok && verdict.reason === "revalidation_due")
      w.sessions.markRevalidated(sidHash);
    w.sessions.touch(sidHash);
  }
  assert.equal(w.sessions.lookup(sidHash).ok, true);
  w.now.set(end);
  assert.equal(w.sessions.lookup(sidHash).reason, "expired");
  assert.equal(w.sessions.touch(sidHash), false);
  assert.equal(w.sessions.markRevalidated(sidHash), undefined);
});

test("touch writes at most once per interval but never lies about liveness", () => {
  const w = world();
  const { sidHash } = login(w);
  w.now.advance(5000);
  assert.equal(w.sessions.touch(sidHash), true);
  const [first] = rows(w.sql, "SELECT last_seen_at FROM sessions");
  assert.equal(
    first.last_seen_at,
    w.now() - 5000,
    "throttled: no write inside the interval",
  );
  w.now.advance(31_000);
  assert.equal(w.sessions.touch(sidHash), true);
  assert.equal(
    rows(w.sql, "SELECT last_seen_at FROM sessions")[0].last_seen_at,
    w.now(),
  );
  w.sessions.revoke(sidHash);
  assert.equal(w.sessions.touch(sidHash), false);
});

test("revocation: one session, all of a principal's sessions, with a typed reason", () => {
  const w = world();
  const one = login(w, alice, "sid-one-0123456789abcdef");
  const two = login(w, alice, "sid-two-0123456789abcdef");
  const bobSession = login(w, actor("bob"), "sid-bob-0123456789abcdef");
  assert.equal(w.sessions.revoke(one.sidHash), true);
  assert.equal(w.sessions.revoke(one.sidHash), false, "idempotent");
  assert.equal(w.sessions.lookup(one.sidHash).reason, "revoked");
  assert.equal(w.sessions.lookup(two.sidHash).ok, true);
  assert.equal(w.sessions.revokeAllFor(keyOf(alice)), 1, "only the live one");
  assert.equal(w.sessions.lookup(two.sidHash).reason, "revoked");
  assert.equal(w.sessions.lookup(bobSession.sidHash).ok, true);
  assert.equal(w.sessions.markRevalidated(two.sidHash), undefined);
});

test("a disabled principal cuts every session at once and cannot sign in again", () => {
  const w = world();
  const first = login(w, alice, "sid-one-0123456789abcdef");
  const second = login(w, alice, "sid-two-0123456789abcdef");
  const bobSession = login(w, actor("bob"), "sid-bob-0123456789abcdef");
  w.principals.disable(keyOf(alice), "left the company");
  for (const { sidHash } of [first, second])
    assert.equal(w.sessions.lookup(sidHash).reason, "principal_disabled");
  assert.equal(w.sessions.lookup(bobSession.sidHash).ok, true);
  // Sign-in is refused, and it did not re-enable anything.
  assert.deepEqual(
    w.sessions.create({
      sid: "sid-three-0123456789abcdef",
      identity: identityOf(alice),
    }),
    { ok: false, reason: "principal_disabled" },
  );
  assert.notEqual(w.principals.get(keyOf(alice)).disabledAt, null);
  assert.equal(w.sessions.markRevalidated(first.sidHash), undefined);
});

test("re-enabling lets the user sign in again but old sessions stay dead", () => {
  const w = world();
  const old = login(w, alice, "sid-old-0123456789abcdef");
  w.now.advance(MINUTE);
  w.principals.disable(keyOf(alice));
  w.now.advance(MINUTE);
  w.principals.enable(keyOf(alice));
  assert.equal(
    w.sessions.lookup(old.sidHash).reason,
    "revoked",
    "created before the cut-off",
  );
  w.now.advance(MINUTE);
  const fresh = login(w, alice, "sid-new-0123456789abcdef");
  assert.equal(w.sessions.lookup(fresh.sidHash).ok, true);
  assert.equal(w.sessions.lookup(old.sidHash).reason, "revoked");
});

test("signing in refreshes display claims but never clears a disable or a revoke cut-off", () => {
  const w = world();
  w.principals.disable(keyOf(alice), "kill");
  w.principals.upsert({ ...identityOf(alice), upn: "alice.new@s-fx.com" });
  const principal = w.principals.get(keyOf(alice));
  assert.equal(principal.upn, "alice.new@s-fx.com");
  assert.notEqual(principal.disabledAt, null);
  assert.notEqual(principal.revokedAfter, 0);
});

test("a principal holds at most 20 sessions; the oldest are dropped", () => {
  const w = world();
  const hashes = [];
  for (let n = 0; n < MAX_SESSIONS_PER_PRINCIPAL + 3; n += 1) {
    hashes.push(
      login(w, alice, `sid-${String(n).padStart(3, "0")}-0123456789abcdef`)
        .sidHash,
    );
    w.now.advance(1000);
  }
  const live = w.sessions.listFor(keyOf(alice));
  assert.equal(live.length, MAX_SESSIONS_PER_PRINCIPAL);
  assert.equal(w.sessions.lookup(hashes[0]).reason, "unknown");
  assert.equal(w.sessions.lookup(hashes.at(-1)).ok, true);
});

test("sweepExpired removes dead sessions and keeps revoked ones for a day", () => {
  const w = world();
  const live = login(w, actor("live"), "sid-live-0123456789abcdef");
  const revoked = login(w, actor("rev"), "sid-rev0-0123456789abcdef");
  w.sessions.revoke(revoked.sidHash);
  const idle = login(w, actor("idle"), "sid-idle-0123456789abcdef");
  assert.equal(w.sessions.nextSweepAt(), w.now() + SESSION_IDLE_MS);
  w.now.advance(SESSION_IDLE_MS + 1);
  w.sessions.touch(live.sidHash); // too late, it is idle: touch refuses
  assert.equal(
    w.sessions.sweepExpired(),
    2,
    "idle ones go; the revoked one stays",
  );
  assert.equal(w.sessions.lookup(revoked.sidHash).reason, "revoked");
  assert.equal(w.sessions.lookup(idle.sidHash).reason, "unknown");
  w.now.advance(24 * HOUR);
  assert.equal(w.sessions.sweepExpired(), 1);
  assert.equal(w.sessions.nextSweepAt(), null);
});

test("custom session policy is honoured", () => {
  const sql = world().sql;
  const clock = makeClock();
  const sessions = new SessionStore(sql, {
    now: clock,
    policy: { idleMs: 1000, absoluteMs: 5000, revalidateMs: 500 },
  });
  const { sidHash } = sessions.create({
    sid: "sid-policy-0123456789",
    identity: identityOf(alice),
  });
  clock.advance(500);
  assert.equal(sessions.lookup(sidHash).reason, "revalidation_due");
  sessions.markRevalidated(sidHash);
  clock.advance(1000);
  assert.equal(sessions.lookup(sidHash).reason, "idle");
});

/* -------------------------------------------------------------------------- */
/* Principals                                                                  */
/* -------------------------------------------------------------------------- */

test("isActive is fail-closed, strongly consistent and uses milliseconds", () => {
  const w = world();
  const key = keyOf(alice);
  assert.equal(w.principals.isActive(key, w.now()), false, "never admitted");
  w.principals.upsert(identityOf(alice));
  assert.equal(w.principals.isActive(key, w.now()), true);
  assert.equal(
    w.principals.isActive(key, 1),
    true,
    "revoked_after is 0 until a disable",
  );

  const grantCreated = w.now();
  w.now.advance(1000);
  w.principals.disable(key, "offboarded");
  assert.equal(w.principals.isActive(key, grantCreated), false, "disabled");
  assert.equal(
    w.principals.isActive(key, w.now() + 1),
    false,
    "disabled, whatever the grant age",
  );

  w.now.advance(1000);
  w.principals.enable(key);
  assert.equal(
    w.principals.isActive(key, grantCreated),
    false,
    "a grant from before the cut-off stays dead",
  );
  assert.equal(
    w.principals.isActive(key, w.now() - 1000),
    false,
    "created at the cut-off instant",
  );
  assert.equal(
    w.principals.isActive(key, w.now()),
    true,
    "a fresh grant works",
  );
  // Seconds-vs-milliseconds confusion fails closed, not open.
  assert.equal(w.principals.isActive(key, Math.floor(w.now() / 1000)), false);
});

test("disable creates a row for an identity never seen, is idempotent and keeps the first reason", () => {
  const w = world();
  const key = keyOf(actor("ghost"));
  const first = w.principals.disable(key, "first reason");
  w.now.advance(5000);
  const second = w.principals.disable(key, "second reason");
  assert.equal(second.disabledAt, first.disabledAt);
  assert.equal(second.disabledReason, "first reason");
  assert.equal(w.principals.isActive(key, w.now()), false);
  assert.throws(() => w.principals.disable("not-a-key"), TypeError);
  assert.equal(w.principals.enable("unknown:key"), undefined);
});

test("principals record first and last seen and display claims", () => {
  const w = world();
  w.principals.upsert(identityOf(alice));
  const first = w.principals.get(keyOf(alice));
  w.now.advance(10_000);
  w.principals.upsert({ tid: alice.tid, oid: alice.oid });
  const second = w.principals.get(keyOf(alice));
  assert.equal(second.firstSeenAt, first.firstSeenAt);
  assert.equal(second.lastSeenAt, first.lastSeenAt + 10_000);
  assert.equal(
    second.upn,
    "alice@s-fx.com",
    "an absent claim does not erase the old one",
  );
  assert.equal(new PrincipalStore(w.sql).list().length, 1);
});

/* -------------------------------------------------------------------------- */
/* Grants                                                                      */
/* -------------------------------------------------------------------------- */

test("registering a grant admits an MCP-only user (isActive is true afterwards)", () => {
  const w = world();
  const who = mcpActor("carol");
  assert.equal(w.principals.isActive(keyOf(who), w.now()), false);
  const added = w.grants.add({
    identity: identityOf(who),
    grantId: "grant-1",
    clientId: "client-1",
    scopes: ["hq:read", "hq:push"],
    createdAt: w.now(),
    expiresAt: w.now() + 30 * 24 * HOUR,
  });
  assert.equal(added.ok, true);
  assert.deepEqual(added.grant.scopes, ["hq:read", "hq:push"]);
  assert.equal(w.principals.isActive(keyOf(who), w.now()), true);
  assert.equal(w.grants.get("grant-1").clientId, "client-1");
});

test("grants refuse a disabled principal and a grant id owned by someone else", () => {
  const w = world();
  w.principals.disable(keyOf(alice));
  assert.deepEqual(
    w.grants.add({
      identity: identityOf(alice),
      grantId: "g",
      clientId: "c",
      scopes: [],
    }),
    { ok: false, reason: "principal_disabled" },
  );
  const bob = actor("bob");
  w.grants.add({
    identity: identityOf(bob),
    grantId: "shared",
    clientId: "c",
    scopes: ["hq:read"],
  });
  assert.deepEqual(
    w.grants.add({
      identity: identityOf(actor("carol")),
      grantId: "shared",
      clientId: "c",
      scopes: ["hq:push"],
    }),
    { ok: false, reason: "grant_id_conflict" },
  );
  assert.deepEqual(w.grants.get("shared").scopes, ["hq:read"]);
  assert.throws(
    () =>
      w.grants.add({
        identity: identityOf(bob),
        grantId: "",
        clientId: "c",
        scopes: [],
      }),
    StoreLimitError,
  );
});

test("the grant index lists, removes and caps per principal", () => {
  const w = world();
  const who = actor("dave");
  for (let n = 0; n < 3; n += 1)
    w.grants.add({
      identity: identityOf(who),
      grantId: `g-${String(n)}`,
      clientId: `c-${String(n)}`,
      scopes: [],
      createdAt: w.now() + n,
    });
  assert.deepEqual(
    w.grants.listFor(keyOf(who)).map((grant) => grant.grantId),
    ["g-0", "g-1", "g-2"],
  );
  assert.equal(w.grants.remove("g-1"), true);
  assert.equal(w.grants.remove("g-1"), false);
  assert.deepEqual(w.grants.removeAllFor(keyOf(who)).sort(), ["g-0", "g-2"]);
  assert.deepEqual(w.grants.listFor(keyOf(who)), []);
  for (let n = 0; n < MAX_GRANTS_PER_PRINCIPAL; n += 1)
    w.sql.exec(
      "INSERT INTO grants_index (grant_id, principal_key, client_id, scopes_json, created_at) VALUES (?, ?, 'c', '[]', 1)",
      `bulk-${String(n)}`,
      keyOf(who),
    );
  assert.equal(
    w.grants.add({
      identity: identityOf(who),
      grantId: "one-too-many",
      clientId: "c",
      scopes: [],
    }).reason,
    "too_many_grants",
  );
  // Re-registering an existing grant is an update, not a new grant.
  assert.equal(
    w.grants.add({
      identity: identityOf(who),
      grantId: "bulk-1",
      clientId: "c",
      scopes: ["hq:read"],
    }).ok,
    true,
  );
});

test("expired grants are swept after a grace period", () => {
  const w = world();
  w.grants.add({
    identity: identityOf(alice),
    grantId: "short",
    clientId: "c",
    scopes: [],
    expiresAt: w.now() + HOUR,
  });
  w.grants.add({
    identity: identityOf(alice),
    grantId: "forever",
    clientId: "c",
    scopes: [],
  });
  w.now.advance(HOUR + 1);
  assert.equal(w.grants.sweepExpired(), 0, "inside the grace period");
  w.now.advance(24 * HOUR);
  assert.equal(w.grants.sweepExpired(), 1);
  assert.ok(w.grants.get("forever"));
});

/* -------------------------------------------------------------------------- */
/* Kill switch                                                                 */
/* -------------------------------------------------------------------------- */

test("killPrincipal disables first, then cuts sessions, confirmations, queued jobs and lists grants", () => {
  const w = world();
  const admin = actor("admin");
  const victim = actor("victim");
  const session = login(w, victim, "sid-vic-0123456789abcdef");
  const bystander = login(w, actor("bob"), "sid-bob-0123456789abcdef");
  pushConfirmation(w, victim, "env-1");
  pushConfirmation(w, victim, "env-2");
  const queued = pushConfirmation(w, victim, "env-3");
  w.confirmations.consume({
    id: queued.confirmationId,
    kind: "push",
    actor: victim,
  });
  const running = pushConfirmation(w, victim, "env-4");
  w.confirmations.consume({
    id: running.confirmationId,
    kind: "push",
    actor: victim,
  });
  w.jobs.claim(running.confirmationId);
  w.grants.add({
    identity: identityOf(victim),
    grantId: "g-v",
    clientId: "c",
    scopes: ["hq:push"],
  });

  w.now.advance(1000);
  const report = w.maintenance.killPrincipal(keyOf(victim), {
    by: admin,
    reason: "offboarded",
  });

  assert.equal(report.principal.disabledReason, "offboarded");
  assert.equal(w.principals.isActive(keyOf(victim), w.now() + 1), false);
  assert.equal(report.sessionsRevoked, 1);
  assert.equal(w.sessions.lookup(session.sidHash).reason, "revoked");
  assert.equal(w.sessions.lookup(bystander.sidHash).ok, true);
  assert.equal(
    report.confirmationsDeleted,
    2,
    "the two unconsumed confirmations",
  );
  assert.equal(w.confirmations.pendingCount(keyOf(victim)), 0);
  assert.deepEqual(report.queuedJobsFailed, [queued.confirmationId]);
  assert.equal(w.jobs.get(queued.confirmationId).status, "failed");
  assert.equal(
    w.jobs.get(running.confirmationId).status,
    "running",
    "a running job is observed to its end, not killed",
  );
  assert.deepEqual(report.grantIds, ["g-v"], "listed, not yet removed");
  assert.ok(w.grants.get("g-v"));
  const [entry] = w.audit.list({ kind: "principal.disabled" });
  assert.equal(entry.actorKey, keyOf(admin));
  assert.equal(entry.subject, keyOf(victim));
  assert.equal(entry.detail.sessionsRevoked, 1);
  // Idempotent: a retry after a crash completes cleanly.
  const again = w.maintenance.killPrincipal(keyOf(victim), { by: "system" });
  assert.equal(again.sessionsRevoked, 0);
  assert.equal(w.audit.list({ kind: "principal.disabled" }).length, 2);
});

/* -------------------------------------------------------------------------- */
/* Acknowledgements                                                            */
/* -------------------------------------------------------------------------- */

test("acknowledgements are per user and versioned, with the route-facing shape", async () => {
  const w = world();
  const a = w.acknowledgements.forUser(keyOf(alice));
  const b = w.acknowledgements.forUser(keyOf(actor("bob")));
  assert.equal(await a.accepted(), false);
  assert.equal(await a.accept(), undefined);
  assert.equal(await a.accepted(), true);
  assert.equal(await b.accepted(), false, "consent is personal");
  const first = w.acknowledgements.history(keyOf(alice))[0];
  w.now.advance(1000);
  await a.accept();
  assert.equal(
    w.acknowledgements.history(keyOf(alice))[0].acceptedAt,
    first.acceptedAt,
    "re-accepting keeps the original timestamp",
  );
  assert.equal(first.version, ACKNOWLEDGEMENT_VERSION);

  // A newer text version forces re-acceptance.
  const next = world({
    sql: w.sql,
    now: w.now,
  }).acknowledgements;
  assert.equal(next.isAccepted(keyOf(alice)), true);
  const { AcknowledgementStore } =
    await import("../dist/cloudflare/do/stores/acknowledgements.js");
  const v2 = new AcknowledgementStore(w.sql, { now: w.now, version: 2 });
  assert.equal(v2.isAccepted(keyOf(alice)), false);
  await v2.forUser(keyOf(alice)).accept();
  assert.equal(v2.isAccepted(keyOf(alice)), true);
  assert.deepEqual(
    v2.history(keyOf(alice)).map((record) => record.version),
    [2, 1],
  );
  assert.equal(
    w.acknowledgements.isAccepted(keyOf(alice)),
    true,
    "an older build still sees v1",
  );
});

/* -------------------------------------------------------------------------- */
/* Audit                                                                       */
/* -------------------------------------------------------------------------- */

test("every audit row records the actor key and a redacted detail", () => {
  const w = world();
  const id = w.audit.append({
    actor: alice,
    kind: "push.apply",
    subject:
      "kinsta-main (https://u:p4ssw0rd@api.example.com/x?api_key=SECRETSECRET1234)",
    detail: {
      profile: "kinsta-main",
      token: "tok-ABCDEFGH12345678",
      note: "Bearer abcdef0123456789",
    },
  });
  const [entry] = w.audit.list();
  assert.equal(entry.id, id);
  assert.equal(entry.actorKey, keyOf(alice));
  assert.equal(entry.channel, "dashboard");
  assert.equal(entry.at, w.now());
  assert.equal(entry.detail.profile, "kinsta-main");
  assert.equal(entry.detail.token, "[REDACTED]");
  const raw = JSON.stringify(rows(w.sql, "SELECT * FROM audit"));
  for (const leaked of [
    "p4ssw0rd",
    "SECRETSECRET1234",
    "tok-ABCDEFGH",
    "abcdef0123456789",
  ])
    assert.ok(!raw.includes(leaked), leaked);
  w.audit.append({ actor: "system", kind: "job.swept" });
  assert.equal(w.audit.list({ kind: "job.swept" })[0].actorKey, "system");
  assert.equal(w.audit.list({ kind: "job.swept" })[0].channel, null);
  w.audit.append({ actor: mcpActor("carol"), kind: "mcp.tool" });
  assert.equal(w.audit.list({ kind: "mcp.tool" })[0].channel, "mcp");
});

test("audit retention is bounded by row count and by age", () => {
  const w = world({ stores: {} });
  const small = new w.audit.constructor(w.sql, {
    now: w.now,
    maxRows: 5,
    maxAgeMs: 10 * HOUR,
  });
  for (let n = 0; n < 12; n += 1) {
    small.append({ actor: alice, kind: "x.y", detail: { n } });
    w.now.advance(1000);
  }
  const kept = small.list({ limit: 100 });
  assert.equal(kept.length, 5);
  assert.deepEqual(
    kept.map((entry) => entry.detail.n),
    [11, 10, 9, 8, 7],
    "newest kept",
  );
  assert.equal(small.nextSweepAt(), kept.at(-1).at + 10 * HOUR);
  w.now.advance(10 * HOUR);
  assert.ok(small.prune() >= 1);
  assert.ok(small.count() < 5);
  assert.ok(
    AUDIT_LIMITS.maxRows >= 10_000 && AUDIT_LIMITS.maxAgeMs >= 90 * 24 * HOUR,
  );
});

test("an oversized audit detail is replaced, not dropped, and kinds are validated", () => {
  const w = world();
  w.audit.append({
    actor: alice,
    kind: "big.detail",
    detail: { blob: "x".repeat(20_000) },
  });
  const [entry] = w.audit.list();
  assert.equal(entry.detail.truncated, true);
  assert.equal(entry.actorKey, keyOf(alice), "the actor survives");
  for (const kind of ["", "Bad Kind", "x".repeat(65), "-no"])
    assert.throws(
      () => w.audit.append({ actor: alice, kind }),
      StoreLimitError,
      kind,
    );
});

test("audit list filters and pages newest first", () => {
  const w = world();
  for (let n = 0; n < 6; n += 1)
    w.audit.append({
      actor: n % 2 === 0 ? alice : actor("bob"),
      kind: n < 3 ? "a.one" : "a.two",
    });
  assert.equal(w.audit.list({ actorKey: keyOf(alice) }).length, 3);
  assert.equal(w.audit.list({ kind: "a.two" }).length, 3);
  const page = w.audit.list({ limit: 2 });
  assert.equal(page.length, 2);
  const next = w.audit.list({ limit: 2, beforeId: page.at(-1).id });
  assert.ok(next.every((entry) => entry.id < page.at(-1).id));
});
