// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// The behavioural assertions of test/config-contract.test.mjs (and the lock
// assertion of credentials-contract.test.mjs), run against the SQL repository.
// File-system assertions (modes, symlinks, atomic replace, unsafe ownership)
// have no SQL analogue and are intentionally not ported.

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";

import {
  CredentialPolicyError,
  requireStoredReference,
} from "../dist/cloudflare/do/stores/core-policy.js";
import { SqlConfigRepository } from "../dist/cloudflare/do/stores/config.js";
import {
  createCredentialResolver,
  resolveCredential,
} from "../dist/credentials/resolve.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import {
  CONFIG_FORMAT_VERSION,
  emptyConfigDocument,
  parseHostingProfile,
  parseSavedPush,
  serializeConfigDocument,
  storedCredential,
} from "../dist/config/schema.js";
import {
  clock,
  coreFixture,
  deferred,
  flush,
} from "./cloudflare-core-support.mjs";

const STORED_ID = "a".repeat(64);

const DOCUMENT = {
  version: CONFIG_FORMAT_VERSION,
  hostingProfiles: {
    production: {
      // A control panel is the only kind that carries an apiBaseUrl.
      provider: "plesk",
      credential: storedCredential("d".repeat(64)),
      companyId: "company-1234",
      apiBaseUrl: "https://panel.example.com:8443",
    },
    staging: {
      provider: "wpengine",
      credential: storedCredential(STORED_ID),
    },
  },
  pushes: {
    "staging-to-production": {
      name: "staging-to-production",
      hostingProfile: "production",
      siteId: "site-1",
      siteLabel: "Example",
      sourceEnvId: "env-staging",
      sourceEnvName: "staging",
      targetEnvId: "env-live",
      targetEnvName: "live",
      pushDb: true,
      pushFiles: true,
      searchReplace: false,
    },
  },
};

function assertNameMapsAreProtoless(document) {
  assert.equal(Object.getPrototypeOf(document.hostingProfiles), null);
  assert.equal(Object.getPrototypeOf(document.pushes), null);
}

function plainDocument(document) {
  assertNameMapsAreProtoless(document);
  return JSON.parse(JSON.stringify(document));
}

const profileRow = (sql, name) =>
  sql.exec("SELECT * FROM hosting_profiles WHERE name = ?", name).one();

/* ------------------------- ported contract tests ------------------------ */

test("a missing configuration loads as an empty version-1 document", async () => {
  const { config } = await coreFixture();
  assert.deepEqual(await config.load(), emptyConfigDocument());
  assert.deepEqual(await config.listHostingProfiles(), []);
  assert.deepEqual(await config.listPushes(), []);
  await assert.rejects(config.requireHostingProfile("production"), {
    code: "profile_not_found",
  });
  await assert.rejects(config.selectHostingProfile(undefined), {
    code: "usage_error",
  });
  assert.equal(config.configFile, "workspace:ws-test");
});

test("hosting account names accept accents and use one NFC key", async () => {
  const { config, sql } = await coreFixture();
  const composed = "Città";
  const decomposed = "Città";
  const profile = DOCUMENT.hostingProfiles.production;
  await config.upsertHostingProfile(decomposed, profile);
  assert.deepEqual(
    (await config.listHostingProfiles()).map(({ name }) => name),
    [composed],
  );
  assert.equal(profileRow(sql, composed).name, composed);
  assert.equal((await config.selectHostingProfile(decomposed)).name, composed);
  assert.equal((await config.requireHostingProfile(decomposed)).name, composed);
  assert.deepEqual(await config.getHostingProfile(decomposed), profile);
  for (const invalid of ["-Città", "Città test", "😀", "a".repeat(65)]) {
    await assert.rejects(config.upsertHostingProfile(invalid, profile), {
      code: "usage_error",
    });
    await assert.rejects(config.getHostingProfile(invalid), {
      code: "usage_error",
    });
  }
  await config.removeHostingProfile(decomposed);
  assert.deepEqual(await config.listHostingProfiles(), []);
});

test("names that collide with Object.prototype members are not found", async () => {
  const { config } = await coreFixture();
  const inherited = [
    "toString",
    "constructor",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
  ];
  await config.upsertHostingProfile(
    "production",
    DOCUMENT.hostingProfiles.production,
  );
  for (const name of inherited) {
    assert.equal(await config.getHostingProfile(name), undefined);
    assert.equal(await config.getSavedPush(name), undefined);
    await assert.rejects(config.requireHostingProfile(name), {
      code: "profile_not_found",
    });
    await assert.rejects(config.selectHostingProfile(name), {
      code: "profile_not_found",
    });
    await assert.rejects(config.requireSavedPush(name), {
      code: "profile_not_found",
    });
    await assert.rejects(config.removeHostingProfile(name), {
      code: "profile_not_found",
    });
    await assert.rejects(config.removeSavedPush(name), {
      code: "profile_not_found",
    });
  }
  assert.deepEqual(
    (await config.listHostingProfiles()).map(({ name }) => name),
    ["production"],
  );
  assertNameMapsAreProtoless(await config.load());
});

test("names such as toString are ordinary names that round-trip", async () => {
  const { config } = await coreFixture();
  const profile = DOCUMENT.hostingProfiles.staging;
  await config.upsertHostingProfile("toString", profile);
  await config.upsertHostingProfile("constructor", profile);
  assert.deepEqual(await config.getHostingProfile("toString"), profile);
  const document = await config.load();
  assertNameMapsAreProtoless(document);
  assert.deepEqual(Object.keys(document.hostingProfiles), [
    "constructor",
    "toString",
  ]);
});

test("profiles and pushes round-trip through the repository", async () => {
  const { config } = await coreFixture();
  await config.upsertHostingProfile(
    "production",
    DOCUMENT.hostingProfiles.production,
  );
  await config.upsertHostingProfile(
    "staging",
    DOCUMENT.hostingProfiles.staging,
  );
  await config.upsertSavedPush(DOCUMENT.pushes["staging-to-production"]);

  assert.deepEqual(
    (await config.listHostingProfiles()).map(({ name }) => name),
    ["production", "staging"],
  );
  assert.deepEqual(plainDocument(await config.load()), DOCUMENT);
  assert.deepEqual(
    await config.requireSavedPush("staging-to-production"),
    DOCUMENT.pushes["staging-to-production"],
  );
  assert.deepEqual(
    (await config.listPushes()).map(({ name }) => name),
    ["staging-to-production"],
  );

  assert.deepEqual(
    await config.removeHostingProfile("staging"),
    DOCUMENT.hostingProfiles.staging,
  );
  await assert.rejects(config.removeHostingProfile("staging"), {
    code: "profile_not_found",
  });
  assert.deepEqual(
    await config.removeSavedPush("staging-to-production"),
    DOCUMENT.pushes["staging-to-production"],
  );
  await assert.rejects(config.requireSavedPush("staging-to-production"), {
    code: "profile_not_found",
  });
});

test("the document serialises exactly as the desktop store would write it", async () => {
  const { config } = await coreFixture();
  for (const [name, profile] of Object.entries(DOCUMENT.hostingProfiles))
    await config.upsertHostingProfile(name, profile);
  for (const push of Object.values(DOCUMENT.pushes))
    await config.upsertSavedPush(push);
  assert.equal(
    serializeConfigDocument(await config.load()),
    serializeConfigDocument(DOCUMENT),
  );
});

test("selectHostingProfile requires an explicit name and lists the choices", async () => {
  const { config } = await coreFixture();
  await config.upsertHostingProfile(
    "staging",
    DOCUMENT.hostingProfiles.staging,
  );
  await config.upsertHostingProfile(
    "production",
    DOCUMENT.hostingProfiles.production,
  );
  for (const missing of [undefined, ""])
    await assert.rejects(config.selectHostingProfile(missing), (error) => {
      assert.equal(error.code, "usage_error");
      assert.deepEqual(error.details.profiles, ["production", "staging"]);
      return true;
    });
  await assert.rejects(config.requireHostingProfile("nope"), (error) => {
    assert.equal(error.code, "profile_not_found");
    assert.deepEqual(error.details.profiles, ["production", "staging"]);
    return true;
  });
});

/* ------------------- shared builders: shape and ordering ---------------- */

test("returned objects come from the shared builders: key order and optional keys match", async () => {
  const { config } = await coreFixture();
  const minimal = {
    provider: "kinsta",
    credential: storedCredential(STORED_ID),
  };
  await config.upsertHostingProfile("minimal", minimal);
  const full = DOCUMENT.hostingProfiles.production;
  await config.upsertHostingProfile("full", full);
  // Extra, unknown keys are dropped; optional keys are omitted, never undefined.
  await config.upsertHostingProfile("legacy", {
    ...minimal,
    legacyField: "ignored",
    companyId: undefined,
  });

  for (const [name, source] of [
    ["minimal", minimal],
    ["full", full],
    ["legacy", minimal],
  ]) {
    const stored = await config.getHostingProfile(name);
    const expected = parseHostingProfile(source, "x");
    assert.equal(JSON.stringify(stored), JSON.stringify(expected), name);
    assert.deepEqual(Object.keys(stored), Object.keys(expected));
  }
  assert.deepEqual(Object.keys(await config.getHostingProfile("minimal")), [
    "provider",
    "credential",
  ]);

  // Saved push: optional domains are tri-state (absent versus empty string).
  const base = DOCUMENT.pushes["staging-to-production"];
  const absent = { ...base, name: "absent" };
  const empty = {
    ...base,
    name: "empty",
    sourceEnvDomain: "",
    targetEnvDomain: "",
  };
  const set = {
    ...base,
    name: "domains",
    sourceEnvDomain: "a.test",
    targetEnvDomain: "b.test",
  };
  for (const push of [absent, empty, set]) await config.upsertSavedPush(push);
  for (const push of [absent, empty, set]) {
    const stored = await config.requireSavedPush(push.name);
    assert.equal(
      JSON.stringify(stored),
      JSON.stringify(parseSavedPush(push, "p", push.name)),
    );
  }
  assert.equal(
    "sourceEnvDomain" in (await config.requireSavedPush("absent")),
    false,
  );
  assert.equal((await config.requireSavedPush("empty")).sourceEnvDomain, "");
  // The plan/apply staleness check compares serialised values: reads are stable.
  assert.equal(
    JSON.stringify(await config.requireSavedPush("domains")),
    JSON.stringify(await config.requireSavedPush("domains")),
  );
});

test("lists sort with localeCompare in JavaScript, not SQL collation", async () => {
  const { config } = await coreFixture();
  const profile = DOCUMENT.hostingProfiles.staging;
  const names = ["b", "a", "Z", "é", "e", "B", "10", "9", "_x"].filter(
    (name) => !name.startsWith("_"),
  );
  for (const name of names) await config.upsertHostingProfile(name, profile);
  const expected = [...names].sort((left, right) => left.localeCompare(right));
  assert.deepEqual(
    (await config.listHostingProfiles()).map(({ name }) => name),
    expected,
  );
  // (Integer-like keys always enumerate first in JavaScript, whatever the
  // insertion order, so only the other names are compared here.)
  const named = (list) => list.filter((name) => !/^\d+$/.test(name));
  assert.deepEqual(
    named(Object.keys((await config.load()).hostingProfiles)),
    named(expected),
  );
  assert.notDeepEqual(
    expected,
    [...names].sort(),
    "locale order differs from binary order",
  );
});

test("the longest valid profile name (64 code points, accents) fits the schema", async () => {
  const { config } = await coreFixture();
  const profile = DOCUMENT.hostingProfiles.staging;
  const longest = "é".repeat(64);
  await config.upsertHostingProfile(longest, profile);
  assert.deepEqual(await config.getHostingProfile(longest), profile);
  await assert.rejects(config.upsertHostingProfile("é".repeat(65), profile), {
    code: "usage_error",
  });
});

test("a push may reference a profile that does not exist", async () => {
  const { config } = await coreFixture();
  await config.upsertSavedPush({
    ...DOCUMENT.pushes["staging-to-production"],
    hostingProfile: "not-created-yet",
  });
  assert.equal(
    (await config.requireSavedPush("staging-to-production")).hostingProfile,
    "not-created-yet",
  );
});

test("invalid records are refused and write nothing", async () => {
  const { config, sql } = await coreFixture();
  const revision = () =>
    sql.exec("SELECT value FROM meta WHERE key = 'config_revision'").one()
      .value;
  const before = revision();
  await assert.rejects(
    config.upsertHostingProfile("p", {
      provider: "nope",
      credential: storedCredential(STORED_ID),
    }),
    { code: "schema_validation_failed" },
  );
  await assert.rejects(
    config.upsertSavedPush({
      ...DOCUMENT.pushes["staging-to-production"],
      targetEnvId: DOCUMENT.pushes["staging-to-production"].sourceEnvId,
    }),
    { code: "schema_validation_failed" },
  );
  await assert.rejects(
    config.upsertSavedPush({
      ...DOCUMENT.pushes["staging-to-production"],
      name: "bad name!",
    }),
    { code: "usage_error" },
  );
  assert.equal(revision(), before);
  assert.deepEqual(await config.load(), emptyConfigDocument());
});

/* --------------------------- hosted credential policy ------------------- */

test("only stored credential references are accepted, on write and in the schema", async () => {
  const { config, sql } = await coreFixture();
  // The type has one member now, so these are the shapes a JavaScript caller or
  // a hand-edited row could still present; they are refused by name.
  for (const credential of [
    { type: "env", name: "KINSTA_API_KEY" },
    { type: "env", name: "MASTER_KEY_V1" },
    { type: "file", path: "/etc/passwd" },
    { type: "weird" },
    {},
    // A foreign type that carries a perfectly well-formed stored id: only the
    // type check can refuse these, so they pin it on its own.
    { type: "env", id: STORED_ID },
    { type: "file", id: STORED_ID },
    { type: "STORED", id: STORED_ID },
  ]) {
    await assert.rejects(
      config.upsertHostingProfile("p", { provider: "kinsta", credential }),
      (error) => {
        assert.ok(error instanceof CredentialPolicyError);
        assert.equal(error.code, "schema_validation_failed");
        assert.equal(error.name, "CredentialPolicyError");
        // The reference type is named; the env name or path is never echoed.
        assert.doesNotMatch(error.message, /MASTER_KEY|KINSTA_API_KEY|passwd/);
        return true;
      },
    );
  }
  assert.deepEqual(await config.load(), emptyConfigDocument());
  assert.throws(
    () => requireStoredReference(storedCredential("short"), "c"),
    CredentialPolicyError,
  );
  // Directly, without the repository's own pre-check in front of it.
  for (const credential of [
    { type: "env", id: STORED_ID },
    { type: "file", id: STORED_ID },
    { type: "env", name: "KINSTA_API_KEY" },
    null,
    undefined,
    "stored",
    42,
  ])
    assert.throws(
      () => requireStoredReference(credential, "c"),
      (error) => {
        assert.ok(error instanceof CredentialPolicyError);
        assert.doesNotMatch(error.message, /KINSTA_API_KEY/);
        return true;
      },
      JSON.stringify(credential) ?? "undefined",
    );
  assert.equal(
    requireStoredReference(storedCredential(STORED_ID), "c").id,
    STORED_ID,
  );

  // And the database itself refuses anything but 'stored'.
  assert.throws(() =>
    sql.exec(
      "INSERT INTO hosting_profiles (name, provider, credential_type, credential_id, json, created_at, updated_at) VALUES ('x', 'kinsta', 'env', ?, '{}', 1, 1)",
      STORED_ID,
    ),
  );
});

test("a stored row that is not a stored reference fails closed on read", async () => {
  const { config, sql } = await coreFixture();
  await config.upsertHostingProfile(
    "production",
    DOCUMENT.hostingProfiles.production,
  );
  sql.exec(
    "UPDATE hosting_profiles SET json = ? WHERE name = 'production'",
    JSON.stringify({
      provider: "kinsta",
      credential: { type: "env", name: "MASTER_KEY_V1" },
    }),
  );
  await assert.rejects(config.getHostingProfile("production"), {
    code: "config_error",
  });
  await assert.rejects(config.load(), { code: "config_error" });
});

/* ------------------------------- corruption ------------------------------ */

test("corrupt rows fail closed and are never rewritten by a read", async () => {
  const { config, sql } = await coreFixture();
  await config.upsertHostingProfile(
    "production",
    DOCUMENT.hostingProfiles.production,
  );
  await config.upsertSavedPush(DOCUMENT.pushes["staging-to-production"]);
  const good = profileRow(sql, "production").json;

  for (const bad of [
    "{ not json",
    "null",
    "[]",
    '{"provider":"nope","credential":{}}',
  ]) {
    sql.exec(
      "UPDATE hosting_profiles SET json = ? WHERE name = 'production'",
      bad,
    );
    await assert.rejects(config.load(), { code: "config_error" }, bad);
    await assert.rejects(config.requireHostingProfile("production"), {
      code: "config_error",
    });
    assert.equal(
      profileRow(sql, "production").json,
      bad,
      "a read never rewrites",
    );
  }
  sql.exec(
    "UPDATE hosting_profiles SET json = ? WHERE name = 'production'",
    good,
  );

  sql.exec(
    "UPDATE saved_pushes SET json = ? WHERE name = 'staging-to-production'",
    '{"name":"other"}',
  );
  await assert.rejects(config.listPushes(), { code: "config_error" });
  await assert.rejects(config.requireSavedPush("staging-to-production"), {
    code: "config_error",
  });
});

test("a row stored under a non-normalised name is refused", async () => {
  const { config, sql } = await coreFixture();
  sql.exec(
    "INSERT INTO hosting_profiles (name, provider, credential_type, credential_id, json, created_at, updated_at) VALUES (?, 'kinsta', 'stored', ?, ?, 1, 1)",
    "Città",
    STORED_ID,
    JSON.stringify(DOCUMENT.hostingProfiles.staging),
  );
  await assert.rejects(config.load(), { code: "config_error" });
});

/* ------------------------- audit columns and revisions ------------------- */

test("created_* survive updates, updated_* track the actor, untouched rows stay untouched", async () => {
  let actor = {
    oid: "00000000-0000-4000-8000-000000000001",
    upn: "ann@s-fx.com",
  };
  const now = clock(1_000_000);
  const { config, sql } = await coreFixture({ now, actor: () => actor });
  await config.upsertHostingProfile(
    "production",
    DOCUMENT.hostingProfiles.production,
  );
  await config.upsertHostingProfile(
    "staging",
    DOCUMENT.hostingProfiles.staging,
  );

  const created = profileRow(sql, "production");
  assert.equal(created.created_by, actor.oid);
  assert.equal(created.updated_by, actor.oid);
  assert.equal(created.created_at, 1_000_000);
  assert.equal(created.revision, 1);

  now.advance(5000);
  actor = { oid: "00000000-0000-4000-8000-000000000002" };
  await config.upsertHostingProfile("production", {
    ...DOCUMENT.hostingProfiles.production,
    companyId: "company-9",
  });
  const updated = profileRow(sql, "production");
  assert.equal(updated.created_by, "00000000-0000-4000-8000-000000000001");
  assert.equal(updated.created_at, 1_000_000);
  assert.equal(updated.updated_by, actor.oid);
  assert.equal(updated.updated_at, 1_005_000);
  assert.equal(updated.revision, 2);
  // The other row was not rewritten by that save.
  const untouched = profileRow(sql, "staging");
  assert.equal(untouched.updated_by, "00000000-0000-4000-8000-000000000001");
  assert.equal(untouched.updated_at, 1_000_000);
  assert.equal(untouched.revision, 1);

  // Saving an identical record changes nothing.
  await config.upsertHostingProfile("production", {
    ...DOCUMENT.hostingProfiles.production,
    companyId: "company-9",
  });
  assert.equal(profileRow(sql, "production").revision, 2);

  // No actor outside a request (an alarm): attribution is simply empty.
  actor = undefined;
  await config.upsertSavedPush(DOCUMENT.pushes["staging-to-production"]);
  const push = sql
    .exec("SELECT created_by, updated_by FROM saved_pushes")
    .one();
  assert.deepEqual({ ...push }, { created_by: null, updated_by: null });
});

/* ------------------------------ serialisation --------------------------- */

test("concurrent mutate calls serialise even when the mutators await", async () => {
  const { config } = await coreFixture();
  let active = 0;
  let maxActive = 0;
  const order = [];
  const add = (name, delay) =>
    config.mutate(async (document) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`read-${name}`);
      await flush(delay);
      active -= 1;
      order.push(`write-${name}`);
      return {
        document: {
          ...document,
          hostingProfiles: {
            ...document.hostingProfiles,
            [name]: DOCUMENT.hostingProfiles.staging,
          },
        },
        result: name,
      };
    });
  const results = await Promise.all([add("a", 3), add("b", 1), add("c", 2)]);
  assert.deepEqual(results, ["a", "b", "c"]);
  assert.equal(maxActive, 1, "mutators never overlap");
  assert.deepEqual(order, [
    "read-a",
    "write-a",
    "read-b",
    "write-b",
    "read-c",
    "write-c",
  ]);
  assert.deepEqual(Object.keys((await config.load()).hostingProfiles), [
    "a",
    "b",
    "c",
  ]);
});

test("concurrent upserts through the public API lose no update", async () => {
  const { config } = await coreFixture();
  await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      config.upsertHostingProfile(
        `profile-${String(index)}`,
        DOCUMENT.hostingProfiles.staging,
      ),
    ),
  );
  assert.equal((await config.listHostingProfiles()).length, 25);
});

test("a failed mutation does not wedge the queue and writes nothing", async () => {
  const { config } = await coreFixture();
  await assert.rejects(
    config.mutate(async () => {
      await flush(1);
      throw new Error("mutator failed");
    }),
    { message: "mutator failed" },
  );
  await config.upsertHostingProfile("ok", DOCUMENT.hostingProfiles.staging);
  assert.equal((await config.listHostingProfiles()).length, 1);
});

test("two repository instances interleaving async mutators both land (revision compare-and-swap)", async () => {
  const { sql, config: a, locks } = await coreFixture();
  const b = new SqlConfigRepository(sql, locks, { workspaceId: "ws-test" });
  const gate = deferred();
  let aRuns = 0;
  const aWrite = a.mutate(async (document) => {
    aRuns += 1;
    if (aRuns === 1) await gate.promise;
    return {
      document: {
        ...document,
        hostingProfiles: {
          ...document.hostingProfiles,
          fromA: DOCUMENT.hostingProfiles.staging,
        },
      },
      result: "a",
    };
  });
  await flush(2);
  // B commits while A's first attempt is parked on its await.
  await b.upsertHostingProfile("fromB", DOCUMENT.hostingProfiles.production);
  gate.resolve();
  assert.equal(await aWrite, "a");
  assert.equal(aRuns, 2, "A's mutator re-ran on the fresh document");
  assert.deepEqual(Object.keys((await a.load()).hostingProfiles), [
    "fromA",
    "fromB",
  ]);
});

test("a configuration that keeps moving ends in a retryable conflict, not a lost update", async () => {
  const { sql, config: a, locks } = await coreFixture();
  const b = new SqlConfigRepository(sql, locks, { workspaceId: "ws-test" });
  let attempts = 0;
  await assert.rejects(
    a.mutate(async (document) => {
      attempts += 1;
      await b.upsertHostingProfile(
        `noise-${String(attempts)}`,
        DOCUMENT.hostingProfiles.staging,
      );
      return { document, result: undefined };
    }),
    (error) => {
      assert.equal(error.code, "conflict");
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.equal(attempts, 5);
  assert.equal(
    (await b.listHostingProfiles()).length,
    5,
    "every competing write survived",
  );
});

/* ----------------------------------- locks ------------------------------- */

test("the repository takes hosting-profile:<NFC name> and push:<name>, never the bare name or config", async () => {
  const keys = [];
  const locks = {
    withLock: (key, operation) => {
      keys.push(key);
      return operation();
    },
  };
  const { config } = await coreFixture({ locks });
  await config.upsertHostingProfile(
    "Città",
    DOCUMENT.hostingProfiles.production,
  );
  await config.removeHostingProfile("Città");
  await config.upsertSavedPush(DOCUMENT.pushes["staging-to-production"]);
  await config.removeSavedPush("staging-to-production");
  await config.withProfileLock("production", async () => undefined);
  assert.deepEqual(keys, [
    "hosting-profile:Città",
    "hosting-profile:Città",
    "push:staging-to-production",
    "push:staging-to-production",
    "hosting-profile:production",
  ]);
  assert.ok(!keys.includes("config"));
  assert.ok(!keys.includes("production"));
  // Reads and the `...Held` mutators take no lock of their own.
  keys.length = 0;
  await config.load();
  await config.upsertHostingProfileWithProfileLockHeld(
    "held",
    DOCUMENT.hostingProfiles.staging,
  );
  await config.upsertSavedPushWithLockHeld(
    DOCUMENT.pushes["staging-to-production"],
  );
  await config.removeSavedPushWithLockHeld("staging-to-production");
  await config.removeHostingProfileWithProfileLockHeld("held");
  assert.deepEqual(keys, []);
});

test("re-taking the profile lock inside its own operation is refused; the Held mutator is the way in", async () => {
  const { config, credentials } = await coreFixture();
  const profile = {
    provider: "kinsta",
    credential: storedCredential(STORED_ID),
  };
  await config.withHostingProfileLock("production", async () => {
    await assert.rejects(config.upsertHostingProfile("production", profile), {
      code: "internal_error",
    });
    await credentials.replace(STORED_ID, "secret-value");
    await config.upsertHostingProfileWithProfileLockHeld("production", profile);
  });
  assert.equal(
    (await config.requireHostingProfile("production")).profile.credential.id,
    STORED_ID,
  );
  assert.equal((await credentials.require(STORED_ID)).reveal(), "secret-value");
  // The same key again through the config entry point works once released.
  await config.withHostingProfileLock("production", async () => undefined);
});

test("two requests for the same profile wait for each other instead of failing", async () => {
  const { config } = await coreFixture();
  const gate = deferred();
  const order = [];
  const first = config.withHostingProfileLock("production", async () => {
    order.push("first");
    await gate.promise;
    order.push("first-done");
  });
  const second = config.withHostingProfileLock("production", async () => {
    order.push("second");
  });
  await flush(3);
  assert.deepEqual(order, ["first"]);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "first-done", "second"]);
});

test("the migration is the only schema: re-running it is a no-op", async () => {
  const { sql } = await coreFixture();
  const { runMigrations } = await import("../dist/cloudflare/do/sql.js");
  const { core } = await import("../dist/cloudflare/do/migrations/001-core.js");
  assert.deepEqual(runMigrations(sql, [core]).applied, []);
  const tables = sql
    .exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .toArray()
    .map((row) => row.name);
  assert.deepEqual(tables, [
    "_sql_schema_migrations",
    "credentials",
    "history",
    "hosting_profiles",
    "meta",
    "saved_pushes",
  ]);
  assert.equal(
    sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
    "1",
  );
});

/* ------------------- real consumers and a real actor mechanism ------------ */

test("actor attribution follows AsyncLocalStorage through the lock queue and the mutate chain", async () => {
  // Production reads the actor from an AsyncLocalStorage holding the verified
  // principal. Writers that queue behind each other must each be attributed to
  // their own caller, not to whoever happens to be running when the write lands.
  const als = new AsyncLocalStorage();
  const { config, history, sql } = await coreFixture({
    actor: () => als.getStore(),
  });
  const ann = {
    oid: "00000000-0000-4000-8000-00000000000a",
    upn: "ann@s-fx.com",
  };
  const bob = {
    oid: "00000000-0000-4000-8000-00000000000b",
    upn: "bob@s-fx.com",
  };
  const profile = DOCUMENT.hostingProfiles.staging;
  const gate = deferred();

  // Ann holds hosting-profile:p1 while Bob queues behind her on the same key.
  const annWrite = als.run(ann, () =>
    config.withHostingProfileLock("p1", async () => {
      await gate.promise;
      await config.upsertHostingProfileWithProfileLockHeld("p1", profile);
    }),
  );
  await flush(2);
  const bobWrite = als.run(bob, () =>
    config.upsertHostingProfile("p1", { ...profile, companyId: "bobs-edit" }),
  );
  const bobOther = als.run(bob, () =>
    config.upsertHostingProfile("p2", profile),
  );
  const annPush = als.run(ann, () =>
    config.mutate(async (document) => {
      await flush(2);
      return {
        document: {
          ...document,
          pushes: {
            ...document.pushes,
            "ann-push": {
              ...DOCUMENT.pushes["staging-to-production"],
              name: "ann-push",
            },
          },
        },
        result: undefined,
      };
    }),
  );
  const bobHistory = als.run(bob, () => history.begin(intentFor("bob")));
  const annHistory = als.run(ann, () => history.begin(intentFor("ann")));
  await flush(2);
  gate.resolve();
  await Promise.all([
    annWrite,
    bobWrite,
    bobOther,
    annPush,
    bobHistory,
    annHistory,
  ]);

  const row = (name) => profileRow(sql, name);
  assert.equal(row("p1").created_by, ann.oid, "Ann wrote first");
  assert.equal(row("p1").updated_by, bob.oid, "Bob edited after her");
  assert.equal(row("p2").created_by, bob.oid);
  assert.equal(
    sql
      .exec("SELECT created_by FROM saved_pushes WHERE name = 'ann-push'")
      .one().created_by,
    ann.oid,
  );
  const byProfile = Object.fromEntries(
    (await history.list()).map((entry) => [
      entry.profile,
      [entry.actorOid, entry.actorUpn],
    ]),
  );
  assert.deepEqual(byProfile, {
    bob: [bob.oid, bob.upn],
    ann: [ann.oid, ann.upn],
  });
});

const intentFor = (profile) => ({
  profile,
  provider: "kinsta",
  channel: "dashboard",
  action: "create-backup",
});

test("stored references resolve through the real resolver, with an empty environment", async () => {
  const { credentials } = await coreFixture();
  const id = "f".repeat(64);
  await assert.rejects(
    resolveCredential(storedCredential(id), { store: credentials, env: {} }),
    { code: "credential_missing" },
  );
  await credentials.replace(id, "provider-secret-value");
  const secret = await resolveCredential(storedCredential(id), {
    store: credentials,
    env: {},
  });
  assert.equal(secret.reveal(), "provider-secret-value");
  assert.equal(secret.source, "stored");
  // No store injected: a stored reference must never silently resolve.
  await assert.rejects(resolveCredential(storedCredential(id), { env: {} }), {
    code: "internal_error",
  });
});

test("the client factory builds from a stored profile and fails closed on a corrupt row before any credential resolves", async () => {
  const { config, credentials, sql } = await coreFixture();
  const id = "9".repeat(64);
  await config.upsertHostingProfileWithSecret(
    "production",
    {
      provider: "kinsta",
      credential: storedCredential(id),
      companyId: "company-1",
    },
    "provider-secret-value",
  );
  let resolutions = 0;
  let revealed;
  const resolver = createCredentialResolver({ env: {}, store: credentials });
  const factory = createHostingClientFactory({
    store: config,
    env: {},
    registry: {
      kinsta: (context) => {
        revealed = context.secret.reveal();
        return { provider: "kinsta" };
      },
    },
    resolver: {
      resolve: async (ref) => {
        resolutions += 1;
        return resolver.resolve(ref);
      },
    },
  });
  await factory.clientFromProfile("production");
  assert.equal(revealed, "provider-secret-value");
  assert.equal(resolutions, 1);

  // The SQL analogue of "config loading fails closed before credentials resolve".
  for (const bad of [
    "{ not json",
    JSON.stringify({
      provider: "kinsta",
      credential: { type: "env", name: "MASTER_KEY_V1" },
    }),
    JSON.stringify({
      provider: "kinsta",
      credential: { type: "stored", id: "short" },
    }),
  ]) {
    sql.exec(
      "UPDATE hosting_profiles SET json = ? WHERE name = 'production'",
      bad,
    );
    resolutions = 0;
    await assert.rejects(
      factory.clientFromProfile("production"),
      { code: "config_error" },
      bad,
    );
    assert.equal(resolutions, 0, "the credential was never resolved");
  }
});
