// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// The behavioural assertions of test/credentials-contract.test.mjs (store,
// snapshots, rollback, locked transactions, SecretValue), run against the
// AES-GCM SQL backend, plus the hosted-only guarantees: one-transaction secret
// + profile writes, no orphaned secrets, and the validate-first compensating
// rollback. Keychain/file-backend tests have no SQL analogue and are not ported.

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { CredentialCryptoError } from "../dist/cloudflare/do/crypto/errors.js";
import { loadKeyRing } from "../dist/cloudflare/do/crypto/key-ring.js";
import { createNodeSqliteStore } from "../dist/cloudflare/do/node-sqlite.js";
import { runMigrations } from "../dist/cloudflare/do/sql.js";
import { core } from "../dist/cloudflare/do/migrations/001-core.js";
import {
  SqlCredentialBackend,
  createHostedCredentialStore,
} from "../dist/cloudflare/do/stores/credentials.js";
import { createCoreStores } from "../dist/cloudflare/do/stores/core-stores.js";
import { storedCredential } from "../dist/config/schema.js";
import {
  SecretValue,
  credentialId,
  isCredentialId,
  withCredentialTransaction,
  withLockedCredentialTransaction,
} from "../dist/credentials/neutral.js";
import {
  bytesOf,
  clock,
  coreFixture,
  keyEnv,
  keyRing,
  migratedSql,
} from "./cloudflare-core-support.mjs";

const PLACEHOLDER = "placeholder-not-a-secret";
const REPLACEMENT = "placeholder-not-a-secret-2";
const TARGET = { provider: "kinsta", profile: "production" };
const ID = credentialId(TARGET);

const credentialRow = (sql, id) =>
  sql.exec("SELECT * FROM credentials WHERE id = ?", id).toArray()[0];

function profileFor(id, extra = {}) {
  return { provider: "kinsta", credential: storedCredential(id), ...extra };
}

/* -------------------------------- store ---------------------------------- */

test("stored secrets resolve through the encrypted SQL backend", async () => {
  const { credentials, sql } = await coreFixture();
  assert.equal(await credentials.read(ID), undefined);
  await assert.rejects(credentials.require(ID), { code: "credential_missing" });

  await credentials.replace(ID, PLACEHOLDER);
  const secret = await credentials.require(ID);
  assert.equal(secret.reveal(), PLACEHOLDER);
  assert.equal(secret.source, "stored");
  assert.equal(secret.description, `stored:${ID}`);
  assert.deepEqual(credentials.diagnostic(), {
    backend: "cloudflare-do-aes-gcm",
    osBackedEncryption: true,
  });

  await credentials.delete(ID);
  assert.equal(await credentials.read(ID), undefined);
  assert.equal(credentialRow(sql, ID), undefined);
  // Deleting a missing record is idempotent.
  await credentials.delete(ID);
});

test("the row at rest is AES-GCM ciphertext with metadata in columns", async () => {
  const { credentials, sql, now } = await coreFixture({ now: clock(5_000) });
  await credentials.replace(ID, PLACEHOLDER);
  const row = credentialRow(sql, ID);
  assert.equal(row.key_version, 1);
  assert.equal(row.record_version, 1);
  assert.equal(bytesOf(row.iv).length, 12);
  const ciphertext = Buffer.from(bytesOf(row.ciphertext));
  assert.ok(
    !ciphertext.includes(Buffer.from(PLACEHOLDER)),
    "no plaintext in the row",
  );
  assert.ok(
    !ciphertext.includes(Buffer.from("secret")),
    "no record JSON either",
  );
  assert.equal(row.created_at, 5_000);
  assert.equal(row.updated_at, 5_000);

  const firstIv = Buffer.from(bytesOf(row.iv)).toString("hex");
  now.advance(1000);
  await credentials.replace(ID, REPLACEMENT);
  const next = credentialRow(sql, ID);
  assert.notEqual(
    Buffer.from(bytesOf(next.iv)).toString("hex"),
    firstIv,
    "fresh IV on every write",
  );
  assert.equal(next.created_at, 5_000, "created_at survives a replace");
  assert.equal(next.updated_at, 6_000);
  assert.equal((await credentials.require(ID)).reveal(), REPLACEMENT);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM credentials").one().n, 1);
});

test("empty secrets and malformed ids are refused before anything is written", async () => {
  const { credentials, sql } = await coreFixture();
  await assert.rejects(credentials.replace(ID, ""), { code: "usage_error" });
  for (const bad of ["../../etc/passwd", "A".repeat(64), "a".repeat(63), ""]) {
    await assert.rejects(credentials.replace(bad, PLACEHOLDER), {
      code: "usage_error",
    });
    await assert.rejects(credentials.read(bad), { code: "usage_error" });
  }
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM credentials").one().n, 0);
  assert.ok(isCredentialId(ID));
});

test("credential ids are deterministic and keyed by provider, profile and field", () => {
  assert.equal(ID, credentialId({ ...TARGET, field: "apiKey" }));
  assert.equal(
    new Set(
      [
        TARGET,
        { ...TARGET, profile: "staging" },
        { ...TARGET, provider: "wpengine" },
        { ...TARGET, field: "clientId" },
      ].map(credentialId),
    ).size,
    4,
  );
});

/* ------------------------------ read semantics --------------------------- */

test("only a missing row reads as absent; every other failure throws", async () => {
  const ring = await keyRing([1]);
  const { credentials, credentialBackend, sql } = await coreFixture({
    keyRing: ring,
  });
  await credentials.replace(ID, PLACEHOLDER);

  // Tampered ciphertext.
  const original = credentialRow(sql, ID);
  const tampered = Uint8Array.from(bytesOf(original.ciphertext));
  tampered[2] ^= 0x80;
  sql.exec(
    "UPDATE credentials SET ciphertext = ? WHERE id = ?",
    tampered.buffer,
    ID,
  );
  await assert.rejects(credentials.read(ID), { code: "credential_invalid" });
  await assert.rejects(credentialBackend.read(ID), CredentialCryptoError);
  sql.exec(
    "UPDATE credentials SET ciphertext = ? WHERE id = ?",
    bytesOf(original.ciphertext).slice().buffer,
    ID,
  );
  assert.equal((await credentials.read(ID)).reveal(), PLACEHOLDER);

  // Tampered IV, key version and record version columns.
  for (const [column, value] of [
    ["key_version", 2],
    ["record_version", 2],
  ]) {
    sql.exec(`UPDATE credentials SET ${column} = ? WHERE id = ?`, value, ID);
    await assert.rejects(credentials.read(ID), (error) => {
      assert.ok(
        ["credential_invalid", "integration_unavailable"].includes(error.code),
      );
      return true;
    });
    sql.exec(`UPDATE credentials SET ${column} = 1 WHERE id = ?`, ID);
  }
  assert.equal((await credentials.read(ID)).reveal(), PLACEHOLDER);

  // The very same key under another workspace id cannot read the row: the
  // workspace id is part of the AAD.
  const stranger = new SqlCredentialBackend(sql, ring, "ws-other");
  await assert.rejects(stranger.read(ID), CredentialCryptoError);
  // Nor can a different key under the right workspace id.
  const impostor = new SqlCredentialBackend(sql, await keyRing([1]), "ws-test");
  await assert.rejects(impostor.read(ID), CredentialCryptoError);
  assert.equal((await credentialBackend.read(ID)) !== undefined, true);
});

test("a missing master key version throws and is never mistaken for absence", async () => {
  const sql = migratedSql();
  const env = keyEnv([1, 2]);
  const both = await loadKeyRing(env);
  const retired = await loadKeyRing({ MASTER_KEY_V1: env.MASTER_KEY_V1 });
  const writer = createHostedCredentialStore(sql, both, "ws-test");
  await writer.replace(ID, PLACEHOLDER);
  assert.equal(credentialRow(sql, ID).key_version, 2);

  const reader = createHostedCredentialStore(sql, retired, "ws-test");
  await assert.rejects(reader.read(ID), (error) => {
    assert.ok(error instanceof CredentialCryptoError);
    assert.equal(error.reason, "key_unavailable");
    return true;
  });
  // A rollback after such a failed read must not delete the record.
  let reported;
  await assert.rejects(
    withCredentialTransaction(
      reader,
      async (transaction) => {
        await transaction.replace(ID, REPLACEMENT);
        throw new Error("config save failed");
      },
      { onRollbackFailure: (result) => (reported = result) },
    ),
    { message: "config save failed" },
  );
  assert.equal(reported.restored, 0);
  assert.equal(reported.failures.length, 1);
  assert.equal(reported.failures[0].error.code, "credential_invalid");
  assert.equal(
    credentialRow(sql, ID).key_version,
    1,
    "left as the failed replace wrote it",
  );
});

/* ----------------------------- rollback contract -------------------------- */

test("a failed config save rolls the credential write back", async () => {
  const { credentials } = await coreFixture();
  await credentials.replace(ID, PLACEHOLDER);
  const failure = new Error("config save failed");
  await assert.rejects(
    withCredentialTransaction(credentials, async (transaction) => {
      await transaction.replace(ID, REPLACEMENT);
      throw failure;
    }),
    (error) => {
      assert.equal(error, failure);
      return true;
    },
  );
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);

  await withCredentialTransaction(credentials, async (transaction) => {
    await transaction.replace(ID, REPLACEMENT);
  });
  assert.equal((await credentials.require(ID)).reveal(), REPLACEMENT);

  await assert.rejects(
    withCredentialTransaction(credentials, async (transaction) => {
      await transaction.delete(ID);
      throw failure;
    }),
  );
  assert.equal((await credentials.require(ID)).reveal(), REPLACEMENT);
});

test("a rollback of a first write deletes it (positively observed absence)", async () => {
  const { credentials, sql } = await coreFixture();
  await assert.rejects(
    withCredentialTransaction(credentials, async (transaction) => {
      await transaction.replace(ID, PLACEHOLDER);
      throw new Error("config save failed");
    }),
  );
  assert.equal(credentialRow(sql, ID), undefined);
});

test("a rollback never deletes a record whose prior state could not be read", async () => {
  const { credentials, sql } = await coreFixture();
  await credentials.replace(ID, PLACEHOLDER);
  // A restored backup, a bad deploy, tampering: the pre-mutation read now
  // fails closed instead of reporting an absence.
  const row = credentialRow(sql, ID);
  const broken = Uint8Array.from(bytesOf(row.ciphertext));
  broken[0] ^= 0xff;
  sql.exec(
    "UPDATE credentials SET ciphertext = ? WHERE id = ?",
    broken.buffer,
    ID,
  );
  await assert.rejects(credentials.read(ID), { code: "credential_invalid" });

  const failure = new Error("config save failed");
  let reported;
  await assert.rejects(
    withCredentialTransaction(
      credentials,
      async (transaction) => {
        await transaction.replace(ID, REPLACEMENT);
        throw failure;
      },
      { onRollbackFailure: (result) => (reported = result) },
    ),
    (error) => {
      assert.equal(error, failure);
      return true;
    },
  );
  // "Could not read the prior record" is never rolled back as "nothing was
  // there": deleting would destroy both the original and its replacement.
  assert.equal(reported.restored, 0);
  assert.equal(reported.failures.length, 1);
  assert.equal(reported.failures[0].id, ID);
  assert.equal(reported.failures[0].error.code, "credential_invalid");
  assert.equal((await credentials.require(ID)).reveal(), REPLACEMENT);
});

test("a corrupt prior record is restored verbatim rather than deleted", async () => {
  const { credentials, credentialBackend } = await coreFixture();
  // A payload that decrypts fine but is not a valid credential record.
  await credentialBackend.replace(ID, "{not json");
  await assert.rejects(credentials.read(ID), { code: "credential_invalid" });

  await assert.rejects(
    withCredentialTransaction(credentials, async (transaction) => {
      await transaction.replace(ID, REPLACEMENT);
      throw new Error("config save failed");
    }),
  );
  assert.equal(await credentialBackend.read(ID), "{not json");
});

test("the rollback re-encrypts with a fresh IV under the current key", async () => {
  const { credentials, sql } = await coreFixture();
  await credentials.replace(ID, PLACEHOLDER);
  const before = Buffer.from(bytesOf(credentialRow(sql, ID).iv)).toString(
    "hex",
  );
  await assert.rejects(
    withCredentialTransaction(credentials, async (transaction) => {
      await transaction.replace(ID, REPLACEMENT);
      throw new Error("boom");
    }),
  );
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);
  assert.notEqual(
    Buffer.from(bytesOf(credentialRow(sql, ID).iv)).toString("hex"),
    before,
  );
});

/* ------------------------ locked transaction + config -------------------- */

test("a locked credential transaction takes the very lock the repository takes", async () => {
  const { credentials, config } = await coreFixture();
  const profile = profileFor(ID);
  await withLockedCredentialTransaction(
    config,
    TARGET.profile,
    credentials,
    async (transaction) => {
      await transaction.replace(ID, PLACEHOLDER);
      // Same key, so re-taking it from inside is refused: proof that the
      // credential write and the config write are one critical section.
      await assert.rejects(
        config.upsertHostingProfile(TARGET.profile, profile),
        {
          code: "internal_error",
        },
      );
      await config.upsertHostingProfileWithProfileLockHeld(
        TARGET.profile,
        profile,
      );
    },
  );
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);
  assert.equal(
    (await config.requireHostingProfile(TARGET.profile)).profile.credential.id,
    ID,
  );
});

test("validate-first (WHM): a failed validation compensates the credential write", async () => {
  const { credentials, config, sql } = await coreFixture();
  // The shape of providers.ts: lock, write the secret, validate over the
  // network, only then save the profile; any failure rolls the secret back.
  const save = (secret, validate) =>
    config.withHostingProfileLock("whm-host", () =>
      withCredentialTransaction(credentials, async (transaction) => {
        await transaction.replace(ID, secret);
        await validate();
        await config.upsertHostingProfileWithProfileLockHeld(
          "whm-host",
          profileFor(ID, { provider: "whm" }),
        );
      }),
    );

  // First save fails validation: neither secret nor profile remain.
  await assert.rejects(
    save(PLACEHOLDER, async () => {
      throw new Error("provider rejected the credentials");
    }),
    { message: "provider rejected the credentials" },
  );
  assert.equal(credentialRow(sql, ID), undefined);
  assert.deepEqual(await config.listHostingProfiles(), []);

  // A successful save persists both.
  await save(PLACEHOLDER, async () => undefined);
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);
  assert.equal(
    (await config.requireHostingProfile("whm-host")).profile.provider,
    "whm",
  );

  // A later edit that fails validation restores the previous secret and leaves
  // the profile as it was.
  await assert.rejects(
    save(REPLACEMENT, async () => {
      throw new Error("provider rejected the credentials");
    }),
  );
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);
  assert.equal(
    (await config.requireHostingProfile("whm-host")).profile.provider,
    "whm",
  );

  // And an edit where the profile write itself fails also compensates.
  await assert.rejects(
    config.withHostingProfileLock("whm-host", () =>
      withCredentialTransaction(credentials, async (transaction) => {
        await transaction.replace(ID, REPLACEMENT);
        await config.upsertHostingProfileWithProfileLockHeld("whm-host", {
          provider: "not-a-provider",
          credential: storedCredential(ID),
        });
      }),
    ),
    { code: "schema_validation_failed" },
  );
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);
});

/* ----------------- one transaction: secret + profile, no orphans ---------- */

test("a secret and its profile are written in one transaction", async () => {
  const { config, credentials, sql } = await coreFixture();
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    PLACEHOLDER,
  );
  assert.equal((await credentials.require(ID)).reveal(), PLACEHOLDER);
  assert.equal(
    (await config.requireHostingProfile("production")).profile.credential.id,
    ID,
  );
  assert.equal(
    sql.exec("SELECT value FROM meta WHERE key = 'config_revision'").one()
      .value,
    "1",
  );

  // Editing replaces the secret and bumps the profile in the same write.
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID, { companyId: "c-9" }),
    REPLACEMENT,
  );
  assert.equal((await credentials.require(ID)).reveal(), REPLACEMENT);
  assert.equal(
    (await config.requireHostingProfile("production")).profile.companyId,
    "c-9",
  );
});

test("if the profile row cannot be written, the secret is not written either", async () => {
  let failProfileInsert = false;
  const { config, sql } = await coreFixture({
    hook: (query) => {
      if (failProfileInsert && /INSERT INTO hosting_profiles/.test(query))
        throw new Error("storage fault");
    },
  });
  failProfileInsert = true;
  await assert.rejects(
    config.upsertHostingProfileWithSecret(
      "production",
      profileFor(ID),
      PLACEHOLDER,
    ),
    { message: "storage fault" },
  );
  assert.equal(credentialRow(sql, ID), undefined, "no orphaned secret");
  assert.deepEqual(await config.listHostingProfiles(), []);
  assert.equal(
    sql.exec("SELECT value FROM meta WHERE key = 'config_revision'").one()
      .value,
    "0",
  );
  failProfileInsert = false;
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    PLACEHOLDER,
  );
  assert.ok(credentialRow(sql, ID));
});

test("if the secret row cannot be written, the profile is not written either", async () => {
  let failSecretWrite = false;
  const { config, sql } = await coreFixture({
    hook: (query) => {
      if (failSecretWrite && /INSERT INTO credentials/.test(query))
        throw new Error("storage fault");
    },
  });
  failSecretWrite = true;
  await assert.rejects(
    config.upsertHostingProfileWithSecret(
      "production",
      profileFor(ID),
      PLACEHOLDER,
    ),
    {
      code: "integration_unavailable",
    },
  );
  assert.deepEqual(
    await config.listHostingProfiles(),
    [],
    "no profile without its secret",
  );
  assert.equal(credentialRow(sql, ID), undefined);
});

test("removing a profile deletes its credential row in the same transaction", async () => {
  const { config, credentials, sql } = await coreFixture();
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    PLACEHOLDER,
  );
  await config.removeHostingProfile("production");
  assert.equal(credentialRow(sql, ID), undefined);
  assert.equal(await credentials.read(ID), undefined);
  assert.deepEqual(await config.listHostingProfiles(), []);
});

test("if the credential row cannot be deleted, the profile is not removed", async () => {
  let failDelete = false;
  const { config, sql } = await coreFixture({
    hook: (query) => {
      if (failDelete && /DELETE FROM credentials/.test(query))
        throw new Error("storage fault");
    },
  });
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    PLACEHOLDER,
  );
  failDelete = true;
  await assert.rejects(config.removeHostingProfile("production"), {
    message: "storage fault",
  });
  failDelete = false;
  assert.ok(
    (await config.getHostingProfile("production")) !== undefined,
    "profile still there",
  );
  assert.ok(
    credentialRow(sql, ID),
    "and so is its secret: never one without the other",
  );
});

test("re-pointing a profile at another credential id deletes the old row in the same write", async () => {
  const { config, sql } = await coreFixture();
  const newId = credentialId({ provider: "wpengine", profile: "production" });
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    PLACEHOLDER,
  );
  await config.upsertHostingProfileWithSecret(
    "production",
    { provider: "wpengine", credential: storedCredential(newId) },
    REPLACEMENT,
  );
  assert.equal(
    credentialRow(sql, ID),
    undefined,
    "the old secret does not linger",
  );
  assert.ok(credentialRow(sql, newId));
});

test("a credential still referenced by another profile is not deleted", async () => {
  const { config, sql } = await coreFixture();
  await config.upsertHostingProfileWithSecret(
    "one",
    profileFor(ID),
    PLACEHOLDER,
  );
  await config.upsertHostingProfile("two", profileFor(ID));
  await config.removeHostingProfile("one");
  assert.ok(credentialRow(sql, ID), "profile two still needs it");
  await config.removeHostingProfile("two");
  assert.equal(credentialRow(sql, ID), undefined);
});

test("remove-then-re-add of the same profile never loses the new secret", async () => {
  // The web path used to forget the old secret AFTER the lock was released, so a
  // quick re-add could have its fresh secret deleted by the late cleanup.
  const { config, credentials } = await coreFixture();
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    PLACEHOLDER,
  );
  await config.removeHostingProfile("production");
  await config.upsertHostingProfileWithSecret(
    "production",
    profileFor(ID),
    REPLACEMENT,
  );
  assert.equal((await credentials.require(ID)).reveal(), REPLACEMENT);
});

test("the atomic save needs a credential backend, a stored reference and a secret", async () => {
  const sql = migratedSql();
  const { SqlConfigRepository } =
    await import("../dist/cloudflare/do/stores/config.js");
  const { DoLockManager } =
    await import("../dist/cloudflare/do/stores/keyed-mutex.js");
  const bare = new SqlConfigRepository(sql, new DoLockManager(), {
    workspaceId: "w",
  });
  await assert.rejects(
    bare.upsertHostingProfileWithSecret("p", profileFor(ID), PLACEHOLDER),
    {
      code: "internal_error",
    },
  );
  const { config } = await coreFixture();
  await assert.rejects(
    config.upsertHostingProfileWithSecret("p", profileFor(ID), ""),
    {
      code: "usage_error",
    },
  );
  await assert.rejects(
    config.upsertHostingProfileWithSecret(
      "p",
      { provider: "kinsta", credential: { type: "env", name: "X" } },
      PLACEHOLDER,
    ),
    { code: "schema_validation_failed" },
  );
});

/* --------------------------------- secrecy -------------------------------- */

test("a secret never escapes its wrapper through interpolation, JSON, or inspection", async () => {
  const { credentials } = await coreFixture();
  await credentials.replace(ID, PLACEHOLDER);
  const secret = await credentials.require(ID);
  assert.ok(secret instanceof SecretValue);
  assert.equal(`${secret}`, "[REDACTED]");
  assert.equal(String(secret), "[REDACTED]");
  assert.equal(JSON.stringify(secret), '"[REDACTED]"');
  assert.equal(
    JSON.stringify({ credential: secret, nested: [secret] }),
    '{"credential":"[REDACTED]","nested":["[REDACTED]"]}',
  );
  assert.doesNotMatch(inspect(secret), /placeholder/);
  assert.doesNotMatch(inspect({ secret }, { depth: 5 }), /placeholder/);
  assert.equal(secret.length, PLACEHOLDER.length);
  assert.equal(secret.reveal(), PLACEHOLDER);
});

test("no thrown error carries a secret, a record, or key material", async () => {
  const { credentials, sql, credentialBackend } = await coreFixture();
  await credentials.replace(ID, PLACEHOLDER);
  const row = credentialRow(sql, ID);
  const broken = Uint8Array.from(bytesOf(row.ciphertext));
  broken[1] ^= 0x10;
  sql.exec(
    "UPDATE credentials SET ciphertext = ? WHERE id = ?",
    broken.buffer,
    ID,
  );
  const errors = [];
  for (const attempt of [
    () => credentials.read(ID),
    () => credentialBackend.read(ID),
    () =>
      withCredentialTransaction(
        credentials,
        async (transaction) => {
          await transaction.replace(ID, REPLACEMENT);
          throw new Error("config save failed");
        },
        {
          onRollbackFailure: (result) =>
            errors.push(...result.failures.map((f) => f.error)),
        },
      ),
  ])
    await attempt().catch((error) => errors.push(error));
  assert.ok(errors.length >= 3);
  for (const error of errors) {
    const text = [
      error.message,
      error.stack,
      inspect(error, { depth: 10 }),
      JSON.stringify(error.details ?? null),
    ].join("\n");
    assert.ok(!text.includes(PLACEHOLDER), "plaintext leaked");
    assert.ok(!text.includes(REPLACEMENT), "replacement leaked");
    assert.ok(!text.includes('"secret"'), "record JSON leaked");
  }
});

/* ------------------------------ wiring / schema --------------------------- */

test("the bare node:sqlite adapter round-trips exact-length ArrayBuffer BLOBs", async () => {
  // The adapter converts ArrayBuffer binds (node:sqlite would store NULL), so no
  // test-side conversion is needed to behave like the Durable Object runtime.
  const raw = createNodeSqliteStore();
  runMigrations(raw, [core]);
  const backend = new SqlCredentialBackend(raw, await keyRing([1]), "ws-test");
  await backend.replace(ID, PLACEHOLDER);
  assert.equal(raw.exec("SELECT COUNT(*) AS n FROM credentials").one().n, 1);
  assert.equal(await backend.read(ID), PLACEHOLDER);
});

test("the credentials table constrains ids, IV and ciphertext sizes", async () => {
  const { sql } = await coreFixture();
  const insert = (id, iv, ciphertext, keyVersion = 1) =>
    sql.exec(
      "INSERT INTO credentials (id, key_version, record_version, iv, ciphertext, created_at, updated_at) VALUES (?, ?, 1, ?, ?, 1, 1)",
      id,
      keyVersion,
      iv,
      ciphertext,
    );
  assert.throws(() => insert("short", new Uint8Array(12), new Uint8Array(32)));
  assert.throws(() => insert(ID, new Uint8Array(11), new Uint8Array(32)));
  assert.throws(() => insert(ID, new Uint8Array(12), new Uint8Array(16)));
  assert.throws(() => insert(ID, new Uint8Array(12), new Uint8Array(32), 0));
  assert.throws(() => insert(ID, null, new Uint8Array(32)));
  insert(ID, new Uint8Array(12), new Uint8Array(32));
});

test("a database is pinned to its workspace id", async () => {
  const { sql, ring } = await coreFixture({ workspaceId: "ws-one" });
  assert.equal(
    sql.exec("SELECT value FROM meta WHERE key = 'workspace_id'").one().value,
    "ws-one",
  );
  assert.throws(
    () => createCoreStores({ sql, keyRing: ring, workspaceId: "ws-two" }),
    { code: "config_error", message: /different workspace/ },
  );
  // Reopening under the same id is fine.
  createCoreStores({ sql, keyRing: ring, workspaceId: "ws-one" });
  assert.throws(
    () => createCoreStores({ sql, keyRing: ring, workspaceId: "" }),
    {
      code: "internal_error",
    },
  );
});
