// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// The configuration schema: what a document, a hosting profile and a credential
// reference may contain, and what is refused. The store that persists it is the
// Workspace Durable Object's SQL repository, pinned in
// `cloudflare-core-config.test.mjs`; nothing here touches a file or a database.

import assert from "node:assert/strict";
import test from "node:test";
import {
  CONFIG_FORMAT_VERSION,
  credentialSource,
  isCredentialRef,
  parseConfigDocument,
  parseCredentialRef,
  parseHostingProfile,
  serializeConfigDocument,
  storedCredential,
  validateProfileName,
} from "../dist/config/schema.js";

// Never a real-looking secret: every credential here is a *reference*, which is
// all `config.json` is ever allowed to contain.
const STORED_ID = "a".repeat(64);

const DOCUMENT = {
  version: CONFIG_FORMAT_VERSION,
  hostingProfiles: {
    production: {
      // Only a control panel carries an apiBaseUrl; its credential is stored.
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

// Name maps are built with `Object.create(null)`, so a document compares equal
// to a plain literal only after the prototypes are normalised. `assertMaps`
// asserts the prototype-less shape itself; it is never dropped silently.
function assertNameMapsAreProtoless(document) {
  assert.equal(Object.getPrototypeOf(document.hostingProfiles), null);
  assert.equal(Object.getPrototypeOf(document.pushes), null);
}

function plainDocument(document) {
  assertNameMapsAreProtoless(document);
  return JSON.parse(JSON.stringify(document));
}

test("a version-1 document round-trips through serialize and parse", () => {
  const serialized = serializeConfigDocument(DOCUMENT);
  assert.ok(serialized.endsWith("\n"));
  const reparsed = parseConfigDocument(JSON.parse(serialized));
  assert.deepEqual(plainDocument(reparsed), DOCUMENT);
  // Stable ordering keeps config diffs readable.
  assert.deepEqual(Object.keys(JSON.parse(serialized)), [
    "version",
    "hostingProfiles",
    "pushes",
  ]);
  assert.deepEqual(Object.keys(JSON.parse(serialized).hostingProfiles), [
    "production",
    "staging",
  ]);
  assert.equal(serializeConfigDocument(reparsed), serialized);

  assert.equal(
    credentialSource(storedCredential(STORED_ID)),
    `stored:${STORED_ID}`,
  );
});

test("hosting account names accept accents and use one NFC key", () => {
  const composed = "Città";
  const decomposed = "Citta\u0300";
  assert.equal(validateProfileName(decomposed), composed);
  for (const invalid of ["-Città", "Città test", "😀", "a".repeat(65)])
    assert.throws(() => validateProfileName(invalid), { code: "usage_error" });
  assert.throws(
    () =>
      parseConfigDocument({
        version: 1,
        hostingProfiles: {
          [decomposed]: DOCUMENT.hostingProfiles.production,
        },
        pushes: {},
      }),
    { code: "schema_validation_failed" },
  );
});

test("only version 1 exists and structural damage is refused", () => {
  assert.throws(
    () => parseConfigDocument({ ...DOCUMENT, version: 2 }),
    (error) => {
      assert.equal(error.code, "config_error");
      assert.match(error.message, /version 2 is not supported/);
      return true;
    },
  );
  assert.throws(() => parseConfigDocument({ ...DOCUMENT, version: "1" }), {
    code: "config_error",
  });
  assert.throws(() => parseConfigDocument([]), { code: "config_error" });
  assert.throws(
    () =>
      parseConfigDocument({
        version: 1,
        hostingProfiles: { production: { provider: "nope", credential: {} } },
      }),
    { code: "schema_validation_failed" },
  );
});

test("a credential reference never carries an inline secret", () => {
  // A hand-migrated `config.toml` stored `stored` credentials as plaintext.
  // Loading one must fail loudly rather than silently dropping or persisting it.
  assert.throws(
    () =>
      parseCredentialRef(
        { type: "stored", id: STORED_ID, value: "inline-value-placeholder" },
        "hostingProfiles.production.credential",
      ),
    (error) => {
      assert.equal(error.code, "schema_validation_failed");
      assert.match(error.message, /must not carry an inline secret/);
      assert.doesNotMatch(error.message, /inline-value-placeholder/);
      return true;
    },
  );
  assert.throws(
    () =>
      parseCredentialRef({ type: "env", name: "K", value: "x" }, "credential"),
    { code: "schema_validation_failed" },
  );
  assert.throws(() => parseCredentialRef({ type: "inline" }, "credential"), {
    code: "schema_validation_failed",
  });
});

test("env and file credential references are refused; only stored ones parse", () => {
  for (const reference of [
    { type: "env", name: "KINSTA_API_KEY" },
    { type: "env", name: "MASTER_KEY_V1" },
    { type: "file", path: "/etc/passwd" },
  ]) {
    assert.throws(
      () => parseCredentialRef(reference, "credential"),
      (error) => {
        assert.equal(error.code, "schema_validation_failed");
        assert.match(error.message, /must be "stored"/);
        // The type is named; the variable name or path is never echoed.
        assert.doesNotMatch(error.message, /KINSTA_API_KEY|MASTER_KEY|passwd/);
        assert.doesNotMatch(
          JSON.stringify(error.details),
          /KINSTA|MASTER|passwd/,
        );
        return true;
      },
    );
    assert.equal(isCredentialRef(reference), false);
  }
  assert.equal(isCredentialRef(storedCredential(STORED_ID)), true);
  // And a whole profile naming one is rejected at its credential path.
  assert.throws(
    () =>
      parseHostingProfile(
        { provider: "kinsta", credential: { type: "env", name: "X" } },
        "hostingProfiles.p",
      ),
    /hostingProfiles\.p\.credential\.type/,
  );
});

test("a stored credential id must match the store's hexadecimal grammar", () => {
  assert.deepEqual(
    parseCredentialRef({ type: "stored", id: STORED_ID }, "credential"),
    { type: "stored", id: STORED_ID },
  );
  for (const id of [
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64), // uppercase is not in the lowercase hexadecimal grammar
    "g".repeat(64),
    "g".padEnd(64, "0"),
    `${STORED_ID.slice(0, -1)} `, // trailing control-free but non-hex space
    "../../etc/passwd",
    "",
  ]) {
    assert.throws(
      () => parseCredentialRef({ type: "stored", id }, "credential"),
      (error) => {
        assert.equal(error.code, "schema_validation_failed", id);
        return true;
      },
      id,
    );
  }
});

test("unknown fields are dropped when a document is parsed, so the next save omits them", () => {
  const parsed = parseConfigDocument({
    version: 1,
    hostingProfiles: {
      production: {
        provider: "kinsta",
        credential: storedCredential(STORED_ID),
        legacyField: "ignored",
      },
    },
    // Left over from a hand-migrated `config.toml`; HQ has no such concept.
    siteProfiles: { example: { siteUrl: "https://example.test" } },
  });
  assert.deepEqual(Object.keys(parsed), [
    "version",
    "hostingProfiles",
    "pushes",
  ]);
  assert.equal(parsed.hostingProfiles.production.legacyField, undefined);
  const rewritten = JSON.parse(serializeConfigDocument(parsed));
  assert.equal(rewritten.siteProfiles, undefined);
  assert.deepEqual(Object.keys(rewritten.hostingProfiles.production), [
    "provider",
    "credential",
  ]);
});

test("names that collide with Object.prototype members are not found in a parsed document", () => {
  const parsed = parseConfigDocument(DOCUMENT);
  for (const name of [
    "toString",
    "constructor",
    "valueOf",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
  ]) {
    assert.equal(Object.hasOwn(parsed.hostingProfiles, name), false, name);
    assert.equal(Object.hasOwn(parsed.pushes, name), false, name);
  }
});
