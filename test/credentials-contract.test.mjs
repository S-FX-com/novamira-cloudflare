// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The credential resolver's refusals.
 *
 * Storage is the Workspace Durable Object's encrypted SQL table, pinned in
 * `cloudflare-core-credentials.test.mjs` (ids, rollback, locking, the wrapper
 * that keeps a secret out of logs). What is pinned here is the one rule that
 * holds the whole design together: a credential reference resolves from the
 * credential store and from nothing else.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createCredentialResolver,
  resolveCredential,
} from "../dist/credentials/resolve.js";

// Deliberately not a plausible provider key: nothing in this file may look like
// a secret that could be mistaken for a real one if it ever leaked into a log.
const PLACEHOLDER = "placeholder-not-a-secret";
const STORED_ID = "a".repeat(64);

// `CredentialRef` has one member, so these are the shapes a JavaScript caller or
// a hand-edited row could still present.
const FOREIGN_REFERENCES = [
  { type: "env", name: "HQ_TEST_API_KEY" },
  { type: "env", name: "MASTER_KEY_V1" },
  { type: "file", path: "/etc/passwd" },
  { type: "weird", id: STORED_ID },
  { value: PLACEHOLDER },
  {},
];

test("env and file references are refused by the resolver, never read", async () => {
  process.env.HQ_TEST_API_KEY = PLACEHOLDER;
  try {
    for (const reference of FOREIGN_REFERENCES) {
      await assert.rejects(
        resolveCredential(reference, {
          // A store that would happily answer anything must not be reached.
          store: {
            require: async () => assert.fail("the store must not be asked"),
          },
        }),
        (error) => {
          assert.equal(error.code, "config_error");
          assert.match(error.message, /not supported/);
          // The type is named; the variable name or the path is not echoed.
          assert.doesNotMatch(error.message, /HQ_TEST|MASTER_KEY|passwd/);
          assert.doesNotMatch(error.message, new RegExp(PLACEHOLDER));
          return true;
        },
        JSON.stringify(reference),
      );
      await assert.rejects(createCredentialResolver().resolve(reference), {
        code: "config_error",
      });
    }
  } finally {
    delete process.env.HQ_TEST_API_KEY;
  }
});

test("a stored reference resolves from the injected store only, and never without one", async () => {
  const asked = [];
  const store = {
    require: async (id) => {
      asked.push(id);
      return { reveal: () => PLACEHOLDER, source: "stored" };
    },
  };
  const secret = await resolveCredential(
    { type: "stored", id: STORED_ID },
    { store },
  );
  assert.equal(secret.reveal(), PLACEHOLDER);
  assert.deepEqual(asked, [STORED_ID]);
  // No store injected: a stored reference must never silently resolve.
  await assert.rejects(
    resolveCredential({ type: "stored", id: STORED_ID }, {}),
    { code: "internal_error" },
  );
});
