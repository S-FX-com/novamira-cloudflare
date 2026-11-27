// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";

import {
  AAD_DOMAIN,
  IV_BYTES,
  TAG_BYTES,
  buildAad,
  decryptCredential,
  encryptCredential,
  reencryptCredential,
} from "../dist/cloudflare/do/crypto/envelope.js";
import { CredentialCryptoError } from "../dist/cloudflare/do/crypto/errors.js";
import {
  decodeBase64Strict,
  keyRingFromKeys,
  loadKeyRing,
  parseMasterKeys,
} from "../dist/cloudflare/do/crypto/key-ring.js";
import {
  credentialKeyVersionCounts,
  reencryptBatch,
  retirableKeyVersions,
} from "../dist/cloudflare/do/crypto/rotation.js";
import { SqlCredentialBackend } from "../dist/cloudflare/do/stores/credentials.js";
import { bytesOf, keyEnv, migratedSql } from "./cloudflare-core-support.mjs";

const WS = "workspace-one";
const ID = "a".repeat(64);
const ID2 = "b".repeat(64);
const CONTEXT = { workspaceId: WS, credentialId: ID };
const PLAINTEXT = '{"version":1,"secret":"sentinel-plaintext-do-not-leak"}';

const b64 = (bytes) => Buffer.from(bytes).toString("base64");

async function assertCrypto(promise, reason, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof CredentialCryptoError, String(error));
    assert.equal(error.reason, reason);
    if (code !== undefined) assert.equal(error.code, code);
    return true;
  });
}

/* ------------------------------ key ring -------------------------------- */

test("a key ring is parsed from MASTER_KEY_V<n> secrets; the highest version encrypts", async () => {
  const env = {
    ...keyEnv([1, 2, 10]),
    UNRELATED_VAR: "not a key",
    ENTRA_CLIENT_SECRET: "whatever",
  };
  const ring = await loadKeyRing(env);
  assert.deepEqual([...ring.versions], [1, 2, 10]);
  assert.equal(ring.currentVersion, 10);
  assert.ok(ring.has(2));
  assert.equal(ring.has(3), false);
  assert.equal(ring.keyFor(3), undefined);
  // Non-extractable: the key material cannot be exported again.
  assert.equal(ring.keyFor(1).extractable, false);
  assert.equal(
    JSON.stringify(ring),
    '{"currentVersion":10,"versions":[1,2,10]}',
  );
  // `includes`, not a RegExp built from the key: a random base64 key that
  // starts with `+` (or holds `/`) is not a valid pattern.
  assert.ok(!inspect(ring, { depth: 5 }).includes(env.MASTER_KEY_V1));
});

test("an undefined optional binding is skipped, not an error", async () => {
  const ring = await loadKeyRing({ ...keyEnv([1]), MASTER_KEY_V2: undefined });
  assert.deepEqual([...ring.versions], [1]);
});

test("a key ring needs at least one key and only well-formed names", async () => {
  await assertCrypto(
    loadKeyRing({}),
    "key_ring_empty",
    "integration_unavailable",
  );
  await assertCrypto(
    loadKeyRing({ ENTRA_CLIENT_ID: "x", MASTER_KEY: b64(randomBytes(32)) }),
    "key_ring_empty",
  );
  for (const name of [
    "MASTER_KEY_V0",
    "MASTER_KEY_V01",
    "MASTER_KEY_V",
    "MASTER_KEY_VX",
    "MASTER_KEY_V1_OLD",
    "MASTER_KEY_V-1",
    "MASTER_KEY_V1234567890",
  ]) {
    // A mistyped rotation secret must be loud, never silently ignored.
    await assertCrypto(
      loadKeyRing({
        MASTER_KEY_V1: b64(randomBytes(32)),
        [name]: b64(randomBytes(32)),
      }),
      "key_ring_invalid",
    );
  }
});

test("master keys are decoded strictly and must be exactly 32 bytes", async () => {
  const good = randomBytes(32);
  const standard = good.toString("base64");
  const url = good.toString("base64url");
  for (const accepted of [standard, url, standard.replace(/=+$/, "")]) {
    const ring = await loadKeyRing({ MASTER_KEY_V1: accepted });
    assert.equal(ring.currentVersion, 1);
  }
  const bad = [
    "",
    "not base64 at all!",
    `${standard}\n`,
    ` ${standard}`,
    `${standard.slice(0, 10)} ${standard.slice(10)}`,
    standard.slice(0, -2),
    `${standard}A`,
    b64(randomBytes(16)),
    b64(randomBytes(31)),
    b64(randomBytes(33)),
    b64(randomBytes(64)),
    // Mixed alphabets.
    `${"A".repeat(20)}+_${"A".repeat(21)}=`,
    // Misplaced padding.
    `${standard.slice(0, 20)}=${standard.slice(21)}`,
    // Non-canonical trailing bits: the last character decodes to non-zero spare bits.
    `${"A".repeat(42)}B`,
  ];
  for (const value of bad)
    await assertCrypto(
      loadKeyRing({ MASTER_KEY_V1: value }),
      "key_ring_invalid",
      "integration_unavailable",
    );
  await assertCrypto(loadKeyRing({ MASTER_KEY_V1: 12345 }), "key_ring_invalid");
  await assertCrypto(loadKeyRing({ MASTER_KEY_V1: null }), "key_ring_invalid");
  assert.equal(decodeBase64Strict("QUJD").length, 3);
  assert.equal(decodeBase64Strict("QUJDRA="), undefined);
});

test("a rejected master key never appears in the error", async () => {
  const value = `${b64(randomBytes(31))}`;
  const error = await loadKeyRing({ MASTER_KEY_V3: value }).then(
    () => undefined,
    (caught) => caught,
  );
  assert.ok(error instanceof CredentialCryptoError);
  const everything = `${error.message}${JSON.stringify(error.details)}${error.stack}`;
  assert.ok(!everything.includes(value));
  assert.equal(error.details.variable, "MASTER_KEY_V3");
});

test("only MASTER_KEY_V<n> values are ever read from the environment", async () => {
  const env = keyEnv([1]);
  for (const name of ["ENTRA_CLIENT_SECRET", "SESSION_SIGNING_KEY", "OAUTH_KV"])
    Object.defineProperty(env, name, {
      enumerable: true,
      get() {
        throw new Error(`${name} must not be read`);
      },
    });
  const ring = await loadKeyRing(env);
  assert.equal(ring.currentVersion, 1);
});

test("importing the key ring zeroes the raw key bytes", async () => {
  const keys = parseMasterKeys(keyEnv([1]));
  const raw = keys.get(1);
  assert.ok(raw.some((byte) => byte !== 0));
  await keyRingFromKeys(keys);
  assert.ok(raw.every((byte) => byte === 0));
});

/* ------------------------------- envelope ------------------------------- */

test("a record round-trips and uses the highest key version with a 96-bit IV", async () => {
  const ring = await loadKeyRing(keyEnv([1, 2]));
  const record = await encryptCredential(ring, CONTEXT, PLAINTEXT);
  assert.equal(record.keyVersion, 2);
  assert.equal(record.recordVersion, 1);
  assert.equal(record.iv.length, IV_BYTES);
  assert.equal(IV_BYTES, 12);
  assert.equal(
    record.ciphertext.length,
    Buffer.byteLength(PLAINTEXT) + TAG_BYTES,
  );
  assert.equal(await decryptCredential(ring, CONTEXT, record), PLAINTEXT);
  assert.ok(!Buffer.from(record.ciphertext).includes(Buffer.from("sentinel")));
});

test("every write gets a fresh random IV", async () => {
  const ring = await loadKeyRing(keyEnv([1]));
  const ivs = new Set();
  const ciphertexts = new Set();
  for (let index = 0; index < 300; index += 1) {
    const record = await encryptCredential(ring, CONTEXT, PLAINTEXT);
    ivs.add(Buffer.from(record.iv).toString("hex"));
    ciphertexts.add(Buffer.from(record.ciphertext).toString("hex"));
  }
  assert.equal(ivs.size, 300);
  assert.equal(ciphertexts.size, 300, "same plaintext, different ciphertext");

  // The IV comes from the injected source, which proves nothing is derived.
  const fixed = Uint8Array.from({ length: 12 }, (_, i) => i);
  const record = await encryptCredential(ring, CONTEXT, PLAINTEXT, {
    random: (length) => {
      assert.equal(length, 12);
      return Uint8Array.from(fixed);
    },
  });
  assert.deepEqual([...record.iv], [...fixed]);
  await assertCrypto(
    encryptCredential(ring, CONTEXT, PLAINTEXT, {
      random: () => new Uint8Array(8),
    }),
    "random_unavailable",
  );
});

test("the AAD is length-prefixed and pins domain, workspace, credential id and both versions", () => {
  const aad = buildAad(CONTEXT, 7, 1);
  const encoder = new TextEncoder();
  const field = (text) => {
    const bytes = encoder.encode(text);
    return [0, 0, 0, bytes.length, ...bytes];
  };
  assert.deepEqual(
    [...aad],
    [...field(AAD_DOMAIN), ...field(WS), ...field(ID), 0, 0, 0, 7, 0, 0, 0, 1],
  );
  // Adjacent fields cannot run together: shifting a byte between two text
  // fields changes the length prefixes, so the encodings differ.
  const a = buildAad({ workspaceId: "ab", credentialId: ID }, 1, 1);
  const b = buildAad({ workspaceId: "a", credentialId: ID }, 1, 1);
  assert.notDeepEqual([...a], [...b]);
  assert.notDeepEqual(
    [...buildAad(CONTEXT, 1, 1)],
    [...buildAad(CONTEXT, 2, 1)],
  );
  assert.notDeepEqual(
    [...buildAad(CONTEXT, 1, 1)],
    [...buildAad(CONTEXT, 1, 2)],
  );
});

test("the envelope refuses a bad context and an unusable plaintext", async () => {
  const ring = await loadKeyRing(keyEnv([1]));
  for (const context of [
    { workspaceId: "", credentialId: ID },
    { workspaceId: "a\u0000b", credentialId: ID },
    { workspaceId: "x".repeat(129), credentialId: ID },
    { workspaceId: WS, credentialId: "A".repeat(64) },
    { workspaceId: WS, credentialId: "../../etc/passwd" },
    { workspaceId: WS, credentialId: "" },
  ])
    await assertCrypto(
      encryptCredential(ring, context, PLAINTEXT),
      "context_invalid",
      "internal_error",
    );
  await assertCrypto(
    encryptCredential(ring, CONTEXT, ""),
    "plaintext_invalid",
    "usage_error",
  );
  await assertCrypto(
    encryptCredential(ring, CONTEXT, "x".repeat(256 * 1024 + 1)),
    "plaintext_invalid",
  );
});

test("tampering with any part of a record fails authentication and always throws", async () => {
  const ring = await loadKeyRing(keyEnv([1]));
  const record = await encryptCredential(ring, CONTEXT, PLAINTEXT);
  const flip = (bytes, index) => {
    const copy = Uint8Array.from(bytes);
    copy[index] ^= 0x01;
    return copy;
  };

  // Ciphertext: first byte, a middle byte, the last tag byte.
  for (const index of [0, 10, record.ciphertext.length - 1])
    await assertCrypto(
      decryptCredential(ring, CONTEXT, {
        ...record,
        ciphertext: flip(record.ciphertext, index),
      }),
      "authentication_failed",
      "credential_invalid",
    );
  // IV.
  for (const index of [0, 11])
    await assertCrypto(
      decryptCredential(ring, CONTEXT, {
        ...record,
        iv: flip(record.iv, index),
      }),
      "authentication_failed",
    );
  // Wrong workspace, wrong credential id.
  await assertCrypto(
    decryptCredential(
      ring,
      { ...CONTEXT, workspaceId: "workspace-two" },
      record,
    ),
    "authentication_failed",
  );
  await assertCrypto(
    decryptCredential(ring, { ...CONTEXT, credentialId: ID2 }, record),
    "authentication_failed",
  );
  // The original still decrypts: none of the above mutated anything.
  assert.equal(await decryptCredential(ring, CONTEXT, record), PLAINTEXT);
});

test("the key version and record version are bound into the AAD", async () => {
  // Two versions that hold the SAME key bytes: only the AAD can tell them apart.
  const shared = randomBytes(32).toString("base64");
  const ring = await loadKeyRing({
    MASTER_KEY_V1: shared,
    MASTER_KEY_V2: shared,
  });
  const keyOnly = await loadKeyRing({ MASTER_KEY_V1: shared });
  const record = await encryptCredential(keyOnly, CONTEXT, PLAINTEXT);
  assert.equal(record.keyVersion, 1);
  assert.equal(await decryptCredential(ring, CONTEXT, record), PLAINTEXT);
  await assertCrypto(
    decryptCredential(ring, CONTEXT, { ...record, keyVersion: 2 }),
    "authentication_failed",
  );

  // A ciphertext produced under the AAD of record version 2 but filed as
  // version 1 (what an attacker editing the column would produce) fails.
  const raw = Buffer.from(shared, "base64");
  const subtleKey = await crypto.subtle.importKey(
    "raw",
    raw,
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const iv = randomBytes(12);
  const forged = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: buildAad(CONTEXT, 1, 2),
        tagLength: 128,
      },
      subtleKey,
      new TextEncoder().encode(PLAINTEXT),
    ),
  );
  await assertCrypto(
    decryptCredential(ring, CONTEXT, {
      keyVersion: 1,
      recordVersion: 1,
      iv,
      ciphertext: forged,
    }),
    "authentication_failed",
  );
  // And a record version this build does not know is refused before any crypto.
  await assertCrypto(
    decryptCredential(ring, CONTEXT, { ...record, recordVersion: 2 }),
    "record_version_unsupported",
    "credential_invalid",
  );
});

test("an unknown key version throws key_unavailable instead of returning nothing", async () => {
  const writer = await loadKeyRing(keyEnv([1, 2]));
  const record = await encryptCredential(writer, CONTEXT, PLAINTEXT);
  assert.equal(record.keyVersion, 2);
  const retired = await loadKeyRing(keyEnv([1]));
  await assertCrypto(
    decryptCredential(retired, CONTEXT, record),
    "key_unavailable",
    "integration_unavailable",
  );
  // A different deployment with different bytes under the same version fails auth.
  const impostor = await loadKeyRing(keyEnv([1, 2]));
  await assertCrypto(
    decryptCredential(impostor, CONTEXT, record),
    "authentication_failed",
  );
});

test("malformed and truncated records are rejected, never returned as empty", async () => {
  const ring = await loadKeyRing(keyEnv([1]));
  const record = await encryptCredential(ring, CONTEXT, PLAINTEXT);
  const cases = [
    { ...record, iv: record.iv.slice(0, 11) },
    { ...record, iv: new Uint8Array(13) },
    { ...record, iv: new Uint8Array(0) },
    {
      ...record,
      ciphertext: record.ciphertext.slice(0, record.ciphertext.length - 1),
    },
    { ...record, ciphertext: record.ciphertext.slice(0, 16) },
    { ...record, ciphertext: record.ciphertext.slice(0, 5) },
    { ...record, ciphertext: new Uint8Array(0) },
    { ...record, ciphertext: new Uint8Array(256 * 1024 + 17) },
    { ...record, keyVersion: 0 },
    { ...record, keyVersion: -1 },
    { ...record, keyVersion: 1.5 },
    { ...record, keyVersion: Number.NaN },
    { ...record, recordVersion: Number.NaN },
    { ...record, iv: "not bytes" },
    { ...record, ciphertext: null },
  ];
  for (const bad of cases) {
    const error = await decryptCredential(ring, CONTEXT, bad).then(
      (value) => ({ returned: value }),
      (caught) => caught,
    );
    assert.ok(
      error instanceof CredentialCryptoError,
      `expected a throw for ${inspect(bad)}`,
    );
  }
  // A truncated-by-one ciphertext specifically fails authentication.
  await assertCrypto(
    decryptCredential(ring, CONTEXT, cases[3]),
    "authentication_failed",
  );
});

test("a decrypted payload that is not valid UTF-8 is refused", async () => {
  const shared = randomBytes(32);
  const ring = await loadKeyRing({ MASTER_KEY_V1: b64(shared) });
  const key = await crypto.subtle.importKey("raw", shared, "AES-GCM", false, [
    "encrypt",
  ]);
  const iv = randomBytes(12);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: buildAad(CONTEXT, 1, 1),
        tagLength: 128,
      },
      key,
      Uint8Array.from([0xff, 0xfe, 0xfd]),
    ),
  );
  await assertCrypto(
    decryptCredential(ring, CONTEXT, {
      keyVersion: 1,
      recordVersion: 1,
      iv,
      ciphertext,
    }),
    "plaintext_invalid",
  );
});

test("nothing secret appears in any thrown error", async () => {
  const env = keyEnv([1, 2]);
  const ring = await loadKeyRing(env);
  const retired = await loadKeyRing({ MASTER_KEY_V1: env.MASTER_KEY_V1 });
  const record = await encryptCredential(ring, CONTEXT, PLAINTEXT);
  const failures = [];
  const capture = async (promise) => {
    try {
      await promise;
      assert.fail("expected a failure");
    } catch (error) {
      if (error.code === "ERR_ASSERTION") throw error;
      failures.push(error);
    }
  };
  const flipped = Uint8Array.from(record.ciphertext);
  flipped[3] ^= 1;
  await capture(
    decryptCredential(ring, CONTEXT, { ...record, ciphertext: flipped }),
  );
  await capture(
    decryptCredential(ring, { ...CONTEXT, workspaceId: "other" }, record),
  );
  await capture(decryptCredential(retired, CONTEXT, record));
  await capture(
    decryptCredential(ring, CONTEXT, { ...record, iv: record.iv.slice(1) }),
  );
  await capture(
    decryptCredential(ring, CONTEXT, { ...record, recordVersion: 9 }),
  );
  await capture(
    encryptCredential(ring, { ...CONTEXT, credentialId: "x" }, PLAINTEXT),
  );
  await capture(loadKeyRing({ MASTER_KEY_V1: env.MASTER_KEY_V1.slice(1) }));

  const forbidden = [
    "sentinel-plaintext-do-not-leak",
    env.MASTER_KEY_V1,
    env.MASTER_KEY_V2,
    Buffer.from(env.MASTER_KEY_V1, "base64").toString("hex"),
    Buffer.from(record.ciphertext).toString("base64"),
    Buffer.from(record.ciphertext).toString("hex"),
    Buffer.from(record.iv).toString("hex"),
  ];
  assert.equal(failures.length, 7);
  for (const error of failures) {
    assert.ok(error instanceof CredentialCryptoError);
    const rendered = [
      error.message,
      String(error),
      error.stack ?? "",
      JSON.stringify(error, Object.getOwnPropertyNames(error)),
      inspect(error, { depth: 10 }),
      JSON.stringify(error.details ?? null),
    ].join("\n");
    for (const secret of forbidden)
      assert.ok(!rendered.includes(secret), `leaked ${secret.slice(0, 12)}...`);
    assert.equal(error.cause, undefined, "no cause chain to leak through");
  }
});

/* ------------------------------- rotation ------------------------------- */

async function rotationFixture(rows = 5) {
  const sql = migratedSql();
  const env = keyEnv([1, 2]);
  const old = await loadKeyRing({ MASTER_KEY_V1: env.MASTER_KEY_V1 });
  const next = await loadKeyRing(env);
  const oldBackend = new SqlCredentialBackend(sql, old, WS);
  const nextBackend = new SqlCredentialBackend(sql, next, WS);
  const ids = [];
  for (let index = 0; index < rows; index += 1) {
    const id = index.toString(16).padStart(64, "0");
    ids.push(id);
    await oldBackend.replace(
      id,
      `{"version":1,"secret":"secret-${String(index)}"}`,
    );
  }
  return { sql, old, next, oldBackend, nextBackend, ids };
}

test("rotation re-encrypts every row to the current key in idempotent batches", async () => {
  const { sql, next, nextBackend, ids } = await rotationFixture(5);
  assert.deepEqual([...credentialKeyVersionCounts(sql)], [[1, 5]]);
  assert.deepEqual(retirableKeyVersions(sql, next), []);

  let after;
  let rotated = 0;
  let batches = 0;
  do {
    const report = await reencryptBatch(sql, next, WS, {
      batchSize: 2,
      afterId: after,
    });
    batches += 1;
    rotated += report.rotated;
    assert.equal(report.skipped, 0);
    assert.deepEqual(report.failed, []);
    after = report.nextAfterId;
  } while (after !== undefined);
  assert.equal(rotated, 5);
  assert.equal(batches, 3);
  assert.deepEqual([...credentialKeyVersionCounts(sql)], [[2, 5]]);
  assert.deepEqual(retirableKeyVersions(sql, next), [1]);

  for (const [index, id] of ids.entries())
    assert.equal(
      await nextBackend.read(id),
      `{"version":1,"secret":"secret-${String(index)}"}`,
    );

  // Idempotent: nothing is left to do and nothing changes.
  const before = sql
    .exec("SELECT id, iv, ciphertext FROM credentials ORDER BY id")
    .toArray();
  const again = await reencryptBatch(sql, next, WS);
  assert.deepEqual(
    {
      examined: again.examined,
      rotated: again.rotated,
      remaining: again.remaining,
    },
    { examined: 0, rotated: 0, remaining: 0 },
  );
  assert.equal(again.nextAfterId, undefined);
  const afterRows = sql
    .exec("SELECT id, iv, ciphertext FROM credentials ORDER BY id")
    .toArray();
  assert.deepEqual(
    afterRows.map((row) => [
      row.id,
      [...bytesOf(row.iv)],
      [...bytesOf(row.ciphertext)],
    ]),
    before.map((row) => [
      row.id,
      [...bytesOf(row.iv)],
      [...bytesOf(row.ciphertext)],
    ]),
  );
});

test("a row rotation cannot decrypt is reported, left untouched, and does not starve the rest", async () => {
  const { sql, next, nextBackend, ids } = await rotationFixture(4);
  const poisoned = ids[0];
  const before = sql
    .exec("SELECT ciphertext FROM credentials WHERE id = ?", poisoned)
    .one();
  const tampered = Uint8Array.from(bytesOf(before.ciphertext));
  tampered[0] ^= 0xff;
  sql.exec(
    "UPDATE credentials SET ciphertext = ? WHERE id = ?",
    tampered.buffer,
    poisoned,
  );

  const first = await reencryptBatch(sql, next, WS, { batchSize: 2 });
  assert.deepEqual(first.failed, [
    { id: poisoned, reason: "authentication_failed" },
  ]);
  assert.equal(first.rotated, 1);
  assert.notEqual(
    first.nextAfterId,
    undefined,
    "the cursor moves past the failed row",
  );
  const second = await reencryptBatch(sql, next, WS, {
    batchSize: 2,
    afterId: first.nextAfterId,
  });
  assert.equal(second.rotated, 2);
  assert.equal(
    second.remaining,
    1,
    "only the poisoned row is still on the old key",
  );
  assert.deepEqual(
    [...credentialKeyVersionCounts(sql)],
    [
      [1, 1],
      [2, 3],
    ],
  );
  assert.deepEqual(
    [
      ...bytesOf(
        sql
          .exec("SELECT ciphertext FROM credentials WHERE id = ?", poisoned)
          .one().ciphertext,
      ),
    ],
    [...tampered],
  );
  assert.deepEqual(retirableKeyVersions(sql, next), [], "v1 still holds a row");
  await assert.rejects(nextBackend.read(poisoned), {
    code: "credential_invalid",
  });
});

test("rotation reports rows whose old key is gone instead of dropping them", async () => {
  const { sql, ids } = await rotationFixture(2);
  const onlyNew = await loadKeyRing({
    MASTER_KEY_V2: keyEnv([2]).MASTER_KEY_V2,
  });
  const report = await reencryptBatch(sql, onlyNew, WS);
  assert.equal(report.rotated, 0);
  assert.deepEqual(
    report.failed.map((failure) => failure.reason),
    ["key_unavailable", "key_unavailable"],
  );
  assert.equal(report.remaining, 2);
  assert.equal(
    sql.exec("SELECT COUNT(*) AS n FROM credentials").one().n,
    ids.length,
  );
});

test("the swap is a compare-and-swap: a concurrent write always wins", async () => {
  const { sql, next, nextBackend, ids } = await rotationFixture(3);
  const victim = ids[1];
  const replacement = await nextBackend.seal(
    victim,
    '{"version":1,"secret":"written-meanwhile"}',
  );
  // A subtle whose encrypt lets a concurrent replace land after the batch has
  // read its rows but before it writes them back.
  let hooked = false;
  const subtle = {
    decrypt: (...args) => crypto.subtle.decrypt(...args),
    encrypt: async (...args) => {
      const out = await crypto.subtle.encrypt(...args);
      if (!hooked) {
        hooked = true;
        nextBackend.writeSealed(replacement);
      }
      return out;
    },
  };
  const report = await reencryptBatch(sql, next, WS, { subtle });
  assert.equal(hooked, true);
  assert.equal(report.examined, 3);
  assert.equal(report.rotated + report.skipped, 3);
  assert.equal(report.skipped, 1);
  assert.equal(
    await nextBackend.read(victim),
    '{"version":1,"secret":"written-meanwhile"}',
  );
  // The next batch has nothing left to do for it: the winner was already current.
  const rest = await reencryptBatch(sql, next, WS);
  assert.equal(rest.remaining, 0);
  assert.equal(
    await nextBackend.read(victim),
    '{"version":1,"secret":"written-meanwhile"}',
  );
});

test("two overlapping rotations rotate every row exactly once", async () => {
  const { sql, next, nextBackend, ids } = await rotationFixture(6);
  const [a, b] = await Promise.all([
    reencryptBatch(sql, next, WS, { batchSize: 100 }),
    reencryptBatch(sql, next, WS, { batchSize: 100 }),
  ]);
  assert.equal(a.rotated + b.rotated, 6);
  assert.equal(a.skipped + b.skipped, 6);
  assert.deepEqual([...credentialKeyVersionCounts(sql)], [[2, 6]]);
  for (const id of ids) assert.match(await nextBackend.read(id), /secret-\d/);
});

test("re-encrypting a record uses a new IV and keeps the plaintext", async () => {
  const env = keyEnv([1, 2]);
  const ring1 = await loadKeyRing({ MASTER_KEY_V1: env.MASTER_KEY_V1 });
  const ring2 = await loadKeyRing(env);
  const record = await encryptCredential(ring1, CONTEXT, PLAINTEXT);
  const moved = await reencryptCredential(ring2, CONTEXT, record);
  assert.equal(moved.keyVersion, 2);
  assert.notDeepEqual([...moved.iv], [...record.iv]);
  assert.equal(await decryptCredential(ring2, CONTEXT, moved), PLAINTEXT);
});
