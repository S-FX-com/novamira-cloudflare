// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";

import {
  LOGIN_COOKIE,
  SESSION_COOKIE,
  clearCookie,
  readCookie,
  setCookie,
} from "../dist/cloudflare/auth/cookies.js";
import {
  base64urlDecode,
  base64urlEncode,
  timingSafeEqualBytes,
} from "../dist/cloudflare/auth/encoding.js";
import {
  ACTOR_HEADER,
  ACTOR_SIG_HEADER,
  ACTOR_TS_HEADER,
  CSRF_HEADER,
  actorHeaders,
  csrfTokenFor,
  headersForActor,
  isSessionId,
  newSessionId,
  normalizeActor,
  sessionClearCookie,
  sessionIdDigest,
  sessionIdFromCookieHeader,
  sessionSetCookie,
  signSessionId,
  stripInternalHeaders,
  verifyActorHeaders,
  verifyCsrf,
  verifySessionCookieValue,
} from "../dist/cloudflare/auth/session.js";
import { SESSION_SIGNING_KEY, createRandom } from "./helpers/mock-entra.mjs";

const keyBytes = Buffer.from(SESSION_SIGNING_KEY, "base64");
const key = new Uint8Array(keyBytes);
const otherKey = new Uint8Array(key.map((byte) => byte ^ 0x33));
const random = createRandom(11);
const SID = newSessionId(random);
const OTHER_SID = newSessionId(random);
const OID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const TID = "11111111-2222-4333-8444-555555555555";

const flip = (text, index) =>
  `${text.slice(0, index)}${text[index] === "A" ? "B" : "A"}${text.slice(index + 1)}`;

/* -------------------------------------------------------------------------- */
/* Encoding primitives                                                         */
/* -------------------------------------------------------------------------- */

test("base64url is strict and canonical", () => {
  for (const length of [0, 1, 2, 3, 4, 31, 32, 33, 255]) {
    const bytes = new Uint8Array(length).map(
      (_, index) => (index * 37 + 11) & 0xff,
    );
    const text = base64urlEncode(bytes);
    assert.equal(text, Buffer.from(bytes).toString("base64url"));
    assert.deepEqual(base64urlDecode(text), bytes);
  }
  for (const bad of [
    "A",
    "AAAAA",
    "AA==",
    "AB",
    "A+/A",
    "A A A",
    "AAA\n",
    "é",
    "AAB",
  ]) {
    assert.equal(base64urlDecode(bad), null, JSON.stringify(bad));
  }
});

test("constant-time comparison handles equal, different and unequal-length inputs", () => {
  const a = new Uint8Array([1, 2, 3]);
  assert.equal(timingSafeEqualBytes(a, new Uint8Array([1, 2, 3])), true);
  assert.equal(timingSafeEqualBytes(a, new Uint8Array([1, 2, 4])), false);
  assert.equal(timingSafeEqualBytes(a, new Uint8Array([1, 2])), false);
  assert.equal(timingSafeEqualBytes(a, new Uint8Array([1, 2, 3, 0])), false);
  assert.equal(
    timingSafeEqualBytes(new Uint8Array(0), new Uint8Array(0)),
    true,
  );
});

/* -------------------------------------------------------------------------- */
/* Session id and cookie                                                       */
/* -------------------------------------------------------------------------- */

test("session ids are 43-character canonical base64url of 32 random bytes", () => {
  assert.match(SID, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(isSessionId(SID), true);
  assert.notEqual(SID, OTHER_SID);
  assert.equal(base64urlDecode(SID).length, 32);
  assert.match(
    newSessionId(),
    /^[A-Za-z0-9_-]{43}$/u,
    "default randomness works",
  );
  for (const bad of [
    "",
    SID.slice(1),
    `${SID}A`,
    `${SID.slice(0, 42)}B`,
    `${SID.slice(0, 42)}+`,
    5,
    null,
    undefined,
  ]) {
    assert.equal(isSessionId(bad), false, String(bad));
  }
});

test("the digest the Durable Object stores is sha256 of the raw id bytes, in hex", async () => {
  const digest = await sessionIdDigest(SID);
  assert.equal(
    digest,
    createHash("sha256").update(base64urlDecode(SID)).digest("hex"),
  );
  assert.match(digest, /^[0-9a-f]{64}$/u);
  assert.notEqual(digest, await sessionIdDigest(OTHER_SID));
  await assert.rejects(sessionIdDigest("nope"), TypeError);
});

test("the cookie value is sid.base64url(HMAC-SHA256(key, 'sess:' + sid))", async () => {
  const value = await signSessionId(SID, key);
  const expected = createHmac("sha256", keyBytes)
    .update(`sess:${SID}`)
    .digest("base64url");
  assert.equal(value, `${SID}.${expected}`);
  assert.equal(await verifySessionCookieValue(value, key), SID);
});

test("a cookie verifies with no storage access and rejects every tampering", async () => {
  const value = await signSessionId(SID, key);
  const [sid, mac] = value.split(".");
  const forgeries = [
    `${sid}.${flip(mac, 0)}`,
    `${sid}.${flip(mac, 20)}`,
    `${sid}.${flip(mac, 42)}`,
    `${flip(sid, 0)}.${mac}`,
    `${sid}.${mac.slice(0, -1)}`,
    `${sid}.${mac}A`,
    `${mac}.${sid}`,
    `${sid}..${mac}`,
    `${sid}.${mac}.extra`,
    `${sid}`,
    `${sid}.`,
    `.${mac}`,
    `${OTHER_SID}.${mac}`,
    `${sid}.${"A".repeat(43)}`,
    "",
    ".",
    "x".repeat(87),
  ];
  for (const forged of forgeries) {
    assert.equal(
      await verifySessionCookieValue(forged, key),
      null,
      forged.slice(0, 20),
    );
  }
  assert.equal(await verifySessionCookieValue(null, key), null);
  assert.equal(
    await verifySessionCookieValue(value, otherKey),
    null,
    "a different key never verifies",
  );
  assert.equal(await verifySessionCookieValue(value, key), SID);
});

test("the Cookie header is parsed strictly: duplicates and look-alike names are refused", async () => {
  const value = await signSessionId(SID, key);
  const other = await signSessionId(OTHER_SID, key);
  assert.equal(
    await sessionIdFromCookieHeader(`${SESSION_COOKIE}=${value}`, key),
    SID,
  );
  assert.equal(
    await sessionIdFromCookieHeader(
      `a=b;  ${SESSION_COOKIE}=${value} ; c=d`,
      key,
    ),
    SID,
  );
  assert.equal(await sessionIdFromCookieHeader(null, key), null);
  assert.equal(await sessionIdFromCookieHeader("", key), null);
  assert.equal(
    await sessionIdFromCookieHeader(
      `${SESSION_COOKIE}=${value}; ${SESSION_COOKIE}=${other}`,
      key,
    ),
    null,
    "two cookies of one name are ambiguous",
  );
  assert.equal(
    await sessionIdFromCookieHeader(`x${SESSION_COOKIE}=${value}`, key),
    null,
  );
  assert.equal(
    await sessionIdFromCookieHeader(`${SESSION_COOKIE}x=${value}`, key),
    null,
  );
  assert.equal(
    await sessionIdFromCookieHeader(`hq_session=${value}`, key),
    null,
    "the unprefixed name is not accepted",
  );
  assert.equal(readCookie(`${LOGIN_COOKIE}=abc`, LOGIN_COOKIE), "abc");
  assert.equal(readCookie(`${LOGIN_COOKIE}=`, LOGIN_COOKIE), "");
});

test("Set-Cookie carries exactly the __Host- attributes and never a Domain", async () => {
  const now = 1_800_000_000_000;
  const header = await sessionSetCookie(SID, now + 3_600_000, now, key);
  const value = await signSessionId(SID, key);
  assert.equal(
    header,
    `__Host-hq_session=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600`,
  );
  assert.ok(!/Domain/iu.test(header));
  assert.equal(
    sessionClearCookie(),
    "__Host-hq_session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  );
  assert.equal(
    clearCookie(LOGIN_COOKIE),
    `${LOGIN_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  );
  // Max-Age never goes negative.
  assert.match(
    await sessionSetCookie(SID, now - 5000, now, key),
    /Max-Age=0$/u,
  );
  // The serialiser refuses anything that could break out of the cookie or the prefix rules.
  assert.throws(() => setCookie("session", "v", 10), TypeError);
  assert.throws(
    () => setCookie(SESSION_COOKIE, "a; Domain=evil.com", 10),
    TypeError,
  );
  assert.throws(
    () => setCookie(SESSION_COOKIE, "a\r\nSet-Cookie: x=y", 10),
    TypeError,
  );
  assert.throws(() => clearCookie("session"), TypeError);
});

/* -------------------------------------------------------------------------- */
/* CSRF                                                                        */
/* -------------------------------------------------------------------------- */

test("the CSRF token is hex HMAC-SHA256(key, 'csrf:' + sid), stateless and per session", async () => {
  const token = await csrfTokenFor(SID, key);
  assert.match(token, /^[0-9a-f]{64}$/u);
  assert.equal(
    token,
    createHmac("sha256", keyBytes).update(`csrf:${SID}`).digest("hex"),
  );
  assert.equal(token, await csrfTokenFor(SID, key), "deterministic");
  assert.notEqual(token, await csrfTokenFor(OTHER_SID, key));
  assert.notEqual(token, await csrfTokenFor(SID, otherKey));
  const sessionMac = createHmac("sha256", keyBytes)
    .update(`sess:${SID}`)
    .digest("hex");
  assert.notEqual(token, sessionMac, "domain-separated from the session MAC");
  assert.equal(CSRF_HEADER, "X-Novamira-Dashboard-Token");
  await assert.rejects(csrfTokenFor("not-a-sid", key), TypeError);
});

test("verifyCsrf accepts only the exact token for the session", async () => {
  const token = await csrfTokenFor(SID, key);
  assert.equal(await verifyCsrf(token, SID, key), true);
  const bad = [
    null,
    "",
    token.toUpperCase(),
    flip(token, 0),
    flip(token, 63),
    token.slice(0, -1),
    `${token}0`,
    ` ${token}`,
    `${token} `,
    await csrfTokenFor(OTHER_SID, key),
    await csrfTokenFor(SID, otherKey),
    "0".repeat(64),
  ];
  for (const candidate of bad) {
    assert.equal(
      await verifyCsrf(candidate, SID, key),
      false,
      String(candidate).slice(0, 12),
    );
  }
  assert.equal(await verifyCsrf(token, "not-a-sid", key), false);
  assert.equal(
    await verifyCsrf(token, OTHER_SID, key),
    false,
    "bound to its own session",
  );
});

/* -------------------------------------------------------------------------- */
/* Actor headers                                                               */
/* -------------------------------------------------------------------------- */

const NOW = 1_800_000_000_000;
const sessionActor = { channel: "session", sid: SID };
const mcpActor = {
  channel: "mcp",
  oid: OID,
  tid: TID,
  upn: "alice@s-fx.com",
  name: "Alice Example",
  clientId: "client-1",
  grantId: "grant-1",
  scopes: ["hq:read", "hq:backup"],
};

const asHeaders = (record) => new Headers(record);

test("actor headers round-trip for the session and MCP channels", async () => {
  for (const actor of [sessionActor, mcpActor]) {
    const result = await verifyActorHeaders(
      asHeaders(await actorHeaders(actor, NOW, key)),
      key,
      NOW + 1000,
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.actor, actor);
    assert.equal(result.issuedAt, NOW);
  }
});

test("the actor encoding is deterministic and its MAC covers the bytes as sent", async () => {
  const reordered = {
    scopes: ["hq:read", "hq:backup"],
    grantId: "grant-1",
    clientId: "client-1",
    name: "Alice Example",
    upn: "alice@s-fx.com",
    tid: TID,
    oid: OID,
    channel: "mcp",
  };
  const a = await actorHeaders(mcpActor, NOW, key);
  assert.deepEqual(
    await actorHeaders(reordered, NOW, key),
    a,
    "key order does not matter",
  );
  const expectedMac = createHmac("sha256", keyBytes)
    .update(`actor:v1:${NOW}:${a[ACTOR_HEADER]}`)
    .digest("base64url");
  assert.equal(a[ACTOR_SIG_HEADER], expectedMac);
  assert.equal(a[ACTOR_TS_HEADER], String(NOW));
  assert.ok(
    Object.values(a).every((value) => /^[\x20-\x7e]+$/u.test(value)),
    "headers are plain ASCII",
  );
});

test("a non-Latin-1 display name survives and never breaks the header", async () => {
  const actor = {
    ...mcpActor,
    name: "Zoë 山田 \u{1F389}",
    upn: "zoë@s-fx.com",
  };
  const record = await actorHeaders(actor, NOW, key);
  const headers = asHeaders(record); // would throw on a non-ByteString value
  const result = await verifyActorHeaders(headers, key, NOW);
  assert.equal(result.actor.name, "Zoë 山田 \u{1F389}");
});

test("tampering with any actor header invalidates it", async () => {
  const record = await actorHeaders(mcpActor, NOW, key);
  const changed = async (patch) =>
    verifyActorHeaders(asHeaders({ ...record, ...patch }), key, NOW);
  const forgedActor = base64urlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        ch: "mcp",
        oid: wrongOid(),
        tid: TID,
        cid: "client-1",
        gid: "grant-1",
        sc: ["hq:restore"],
      }),
    ),
  );
  assert.deepEqual(await changed({ [ACTOR_HEADER]: forgedActor }), {
    ok: false,
    reason: "bad_signature",
  });
  assert.deepEqual(
    await changed({ [ACTOR_HEADER]: flip(record[ACTOR_HEADER], 4) }),
    { ok: false, reason: "bad_signature" },
  );
  assert.deepEqual(await changed({ [ACTOR_TS_HEADER]: String(NOW + 1) }), {
    ok: false,
    reason: "bad_signature",
  });
  assert.deepEqual(
    await changed({ [ACTOR_SIG_HEADER]: flip(record[ACTOR_SIG_HEADER], 3) }),
    { ok: false, reason: "bad_signature" },
  );
  assert.deepEqual(await changed({ [ACTOR_SIG_HEADER]: "!!!" }), {
    ok: false,
    reason: "malformed",
  });
  assert.deepEqual(await changed({ [ACTOR_TS_HEADER]: "12x" }), {
    ok: false,
    reason: "malformed",
  });
  assert.deepEqual(await changed({ [ACTOR_TS_HEADER]: "-5" }), {
    ok: false,
    reason: "malformed",
  });
  assert.deepEqual(await verifyActorHeaders(asHeaders(record), otherKey, NOW), {
    ok: false,
    reason: "bad_signature",
  });

  // Swapping in another actor's payload under this actor's MAC fails too.
  const session = await actorHeaders(sessionActor, NOW, key);
  assert.deepEqual(await changed({ [ACTOR_HEADER]: session[ACTOR_HEADER] }), {
    ok: false,
    reason: "bad_signature",
  });
  for (const name of [ACTOR_HEADER, ACTOR_TS_HEADER, ACTOR_SIG_HEADER]) {
    const partial = { ...record };
    delete partial[name];
    assert.deepEqual(await verifyActorHeaders(asHeaders(partial), key, NOW), {
      ok: false,
      reason: "missing",
    });
  }
});

function wrongOid() {
  return "ffffffff-ffff-4fff-8fff-ffffffffffff";
}

test("a replayed actor header is rejected past the maximum age and from the future", async () => {
  const headers = asHeaders(await actorHeaders(mcpActor, NOW, key));
  assert.equal((await verifyActorHeaders(headers, key, NOW)).ok, true);
  assert.equal(
    (await verifyActorHeaders(headers, key, NOW + 60_000)).ok,
    true,
    "exactly at the limit",
  );
  assert.deepEqual(await verifyActorHeaders(headers, key, NOW + 60_001), {
    ok: false,
    reason: "expired",
  });
  assert.deepEqual(await verifyActorHeaders(headers, key, NOW + 3_600_000), {
    ok: false,
    reason: "expired",
  });
  assert.deepEqual(
    await verifyActorHeaders(headers, key, NOW + 1_000, 500),
    { ok: false, reason: "expired" },
    "custom max age",
  );
  assert.equal(
    (await verifyActorHeaders(headers, key, NOW - 5_000)).ok,
    true,
    "small clock skew tolerated",
  );
  assert.deepEqual(await verifyActorHeaders(headers, key, NOW - 5_001), {
    ok: false,
    reason: "future",
  });
});

test("a correctly signed but malformed actor is invalid_actor (verified before parsed)", async () => {
  const sign = (payload, ts = NOW) => {
    const encoded = base64urlEncode(new TextEncoder().encode(payload));
    const mac = createHmac("sha256", keyBytes)
      .update(`actor:v1:${ts}:${encoded}`)
      .digest("base64url");
    return asHeaders({
      [ACTOR_HEADER]: encoded,
      [ACTOR_TS_HEADER]: String(ts),
      [ACTOR_SIG_HEADER]: mac,
    });
  };
  for (const payload of [
    "not json",
    "[]",
    "null",
    JSON.stringify({ v: 2, ch: "session", sid: SID }),
    JSON.stringify({ v: 1, ch: "root", sid: SID }),
    JSON.stringify({ v: 1, ch: "session", sid: "short" }),
    JSON.stringify({ v: 1, ch: "session", sid: SID, oid: OID }),
    JSON.stringify({
      v: 1,
      ch: "mcp",
      oid: "nope",
      tid: TID,
      cid: "c",
      gid: "g",
      sc: [],
    }),
    JSON.stringify({
      v: 1,
      ch: "mcp",
      oid: OID,
      tid: TID,
      cid: "c",
      gid: "g",
      sc: ["Bad Scope"],
    }),
    JSON.stringify({
      v: 1,
      ch: "mcp",
      oid: OID,
      tid: TID,
      cid: "c",
      gid: "g",
      sc: "hq:read",
    }),
    JSON.stringify({
      v: 1,
      ch: "mcp",
      oid: OID,
      tid: TID,
      cid: "c",
      gid: "g",
      sc: [],
      sid: SID,
    }),
  ]) {
    assert.deepEqual(
      await verifyActorHeaders(sign(payload), key, NOW),
      { ok: false, reason: "invalid_actor" },
      payload,
    );
  }
  assert.equal(
    (
      await verifyActorHeaders(
        sign(JSON.stringify({ v: 1, ch: "session", sid: SID })),
        key,
        NOW,
      )
    ).ok,
    true,
  );
});

test("a blank, null or non-string display name is dropped, not fatal", async () => {
  for (const display of [
    { upn: null, name: null },
    { upn: "", name: "   " },
    { upn: 5, name: {} },
    {},
  ]) {
    const { upn, name, ...bare } = mcpActor;
    void upn;
    void name;
    const record = await actorHeaders({ ...bare, ...display }, NOW, key);
    const result = await verifyActorHeaders(asHeaders(record), key, NOW);
    assert.equal(result.ok, true);
    assert.equal(result.actor.upn, undefined);
    assert.equal(result.actor.name, undefined);
  }
});

test("malformed actors are never signed", async () => {
  for (const actor of [
    { channel: "session" },
    { channel: "session", sid: "short" },
    { channel: "session", sid: SID, oid: OID },
    {
      channel: "mcp",
      oid: "nope",
      tid: TID,
      clientId: "c",
      grantId: "g",
      scopes: [],
    },
    {
      channel: "mcp",
      oid: OID,
      tid: TID,
      clientId: "c d",
      grantId: "g",
      scopes: [],
    },
    { channel: "admin", sid: SID },
    null,
    "session",
  ]) {
    await assert.rejects(
      actorHeaders(actor, NOW, key),
      TypeError,
      JSON.stringify(actor),
    );
    assert.equal(normalizeActor(actor), null);
  }
  await assert.rejects(actorHeaders(sessionActor, -1, key), TypeError);
  await assert.rejects(actorHeaders(sessionActor, 1.5, key), TypeError);
});

test("every inbound x-hq-* header is stripped, whatever its casing", async () => {
  const inbound = new Headers({
    "X-HQ-Actor": "forged",
    "x-hq-actor-ts": "1",
    "X-Hq-Actor-Sig": "forged",
    "x-hq-anything-else": "1",
    "X-HQ-": "1",
    "x-novamira-dashboard-token": "token",
    cookie: "a=b",
    "x-hqx": "keep-me-not-a-prefix-match?",
  });
  const clean = stripInternalHeaders(inbound);
  assert.deepEqual([...clean.keys()].sort(), [
    "cookie",
    "x-hqx",
    "x-novamira-dashboard-token",
  ]);
  for (const name of [
    "x-hq-actor",
    "x-hq-actor-ts",
    "x-hq-actor-sig",
    "x-hq-anything-else",
    "x-hq-",
  ]) {
    assert.equal(clean.get(name), null);
  }
});

test("the forwarded headers carry the signed actor and nothing forged", async () => {
  const inbound = new Headers({
    "x-hq-actor": "forged-admin",
    cookie: "a=b",
    accept: "text/html",
  });
  const outbound = await headersForActor(inbound, sessionActor, NOW, key);
  assert.equal(outbound.get("cookie"), "a=b");
  assert.equal(outbound.get("accept"), "text/html");
  assert.notEqual(outbound.get(ACTOR_HEADER), "forged-admin");
  const result = await verifyActorHeaders(outbound, key, NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.actor, sessionActor);
});
