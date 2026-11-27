// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { AuthDenied } from "../dist/cloudflare/auth/errors.js";
import {
  LOGIN_SEAL_LABEL,
  LOGIN_TRANSACTION_TTL_MS,
  openJson,
  openLoginTransaction,
  parseReturnTo,
  safeReturnTo,
  sealJson,
  sealLoginTransaction,
} from "../dist/cloudflare/auth/seal.js";
import { SESSION_SIGNING_KEY, createRandom } from "./helpers/mock-entra.mjs";

const key = new Uint8Array(Buffer.from(SESSION_SIGNING_KEY, "base64"));
const otherKey = new Uint8Array(key.map((byte) => byte ^ 0x5a));
const NOW = 1_800_000_000_000;

const transaction = (overrides = {}) => ({
  state: "state-0123456789abcdefghij",
  verifier: "verifier-0123456789abcdefghijklmnopqrstuvwxyz0",
  nonce: "nonce-0123456789abcdefghij",
  returnTo: "/sites?tab=1",
  silent: false,
  expiresAt: NOW + LOGIN_TRANSACTION_TTL_MS,
  ...overrides,
});

async function denial(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof AuthDenied);
    return error;
  }
  return assert.fail("expected AuthDenied");
}

test("a sealed value round-trips and is not readable", async () => {
  const sealed = await sealJson(
    key,
    "label",
    { a: 1, secret: "PLAINTEXT-SENTINEL" },
    createRandom(1),
  );
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u);
  assert.deepEqual(await openJson(key, "label", sealed), {
    a: 1,
    secret: "PLAINTEXT-SENTINEL",
  });
  const decoded = Buffer.from(sealed.split(".")[2], "base64url").toString(
    "latin1",
  );
  assert.ok(!sealed.includes("PLAINTEXT-SENTINEL"));
  assert.ok(
    !decoded.includes("PLAINTEXT-SENTINEL"),
    "ciphertext does not contain the plaintext",
  );
});

test("every seal uses a fresh IV", async () => {
  const a = await sealJson(key, "label", { n: 1 });
  const b = await sealJson(key, "label", { n: 1 });
  assert.notEqual(a, b);
  assert.notEqual(a.split(".")[1], b.split(".")[1]);
});

test("tampering with any part makes the seal fail to open", async () => {
  const sealed = await sealJson(key, "label", { n: 1 });
  const [version, iv, body] = sealed.split(".");
  const flip = (text, index) =>
    `${text.slice(0, index)}${text[index] === "A" ? "B" : "A"}${text.slice(index + 1)}`;
  const variants = [
    `${version}.${iv}.${flip(body, 0)}`,
    `${version}.${iv}.${flip(body, body.length - 2)}`,
    `${version}.${flip(iv, 3)}.${body}`,
    `v2.${iv}.${body}`,
    `${version}.${iv}.${body.slice(0, -4)}`,
    `${version}.${iv}`,
    `${version}.${iv}.${body}.extra`,
    `${version}..${body}`,
    `${version}.${iv}.`,
    "",
    "v1",
    `${sealed}A`,
    "x".repeat(5000),
  ];
  for (const variant of variants) {
    assert.equal(
      await openJson(key, "label", variant),
      null,
      variant.slice(0, 30),
    );
  }
  assert.deepEqual(await openJson(key, "label", sealed), { n: 1 });
});

test("a seal opens only under its own key and its own purpose label", async () => {
  const sealed = await sealJson(key, "purpose-a", { n: 1 });
  assert.equal(await openJson(otherKey, "purpose-a", sealed), null);
  assert.equal(await openJson(key, "purpose-b", sealed), null);
  assert.deepEqual(await openJson(key, "purpose-a", sealed), { n: 1 });
});

test("the login transaction round-trips", async () => {
  const sealed = await sealLoginTransaction(
    key,
    transaction(),
    createRandom(3),
  );
  assert.deepEqual(
    { ...(await openLoginTransaction(key, sealed, NOW)) },
    transaction(),
  );
  assert.ok(sealed.length < 1024, "fits comfortably in a cookie");
  for (const secret of [
    "verifier-0123456789",
    "state-0123456789",
    "nonce-0123456789",
    "/sites",
  ]) {
    assert.ok(!sealed.includes(secret));
  }
});

test("an expired transaction is login_expired; a tampered or foreign one is state_invalid", async () => {
  const sealed = await sealLoginTransaction(key, transaction());
  const expired = await denial(
    openLoginTransaction(key, sealed, NOW + LOGIN_TRANSACTION_TTL_MS),
  );
  assert.deepEqual(
    [expired.code, expired.reason],
    ["login_expired", "login_expired"],
  );
  await openLoginTransaction(key, sealed, NOW + LOGIN_TRANSACTION_TTL_MS - 1);

  const [version, iv, body] = sealed.split(".");
  const tampered = `${version}.${iv}.${body.slice(0, 10)}${body[10] === "A" ? "B" : "A"}${body.slice(11)}`;
  const forged = await denial(openLoginTransaction(key, tampered, NOW));
  assert.deepEqual(
    [forged.code, forged.reason],
    ["state_invalid", "login_cookie_invalid"],
  );

  const wrongKey = await denial(openLoginTransaction(otherKey, sealed, NOW));
  assert.equal(wrongKey.code, "state_invalid");

  const garbage = await denial(openLoginTransaction(key, "not-a-seal", NOW));
  assert.equal(garbage.code, "state_invalid");
});

test("an authentic seal of the wrong purpose or shape is not a login transaction", async () => {
  const wrongPurpose = await sealJson(key, "something-else", { v: 1 });
  assert.equal(
    (await denial(openLoginTransaction(key, wrongPurpose, NOW))).code,
    "state_invalid",
  );

  const shapes = [
    null,
    [],
    "string",
    { v: 2, s: "x", c: "y", n: "z", r: "/", q: false, e: NOW + 1000 },
    {
      v: 1,
      s: "short",
      c: "verifier-0123456789abcdefghij",
      n: "nonce-0123456789abcdefghij",
      r: "/",
      q: false,
      e: NOW + 1000,
    },
    {
      v: 1,
      s: "state-0123456789abcdefghij",
      c: "verifier-0123456789abcdefghij",
      n: "nonce-0123456789abcdefghij",
      r: "/",
      q: "no",
      e: NOW + 1000,
    },
    {
      v: 1,
      s: "state-0123456789abcdefghij",
      c: "verifier-0123456789abcdefghij",
      n: "nonce-0123456789abcdefghij",
      r: "/",
      q: false,
      e: "soon",
    },
    // A bad returnTo sealed by a buggy issuer is rejected on open too.
    {
      v: 1,
      s: "state-0123456789abcdefghij",
      c: "verifier-0123456789abcdefghij",
      n: "nonce-0123456789abcdefghij",
      r: "//evil.com",
      q: false,
      e: NOW + 1000,
    },
    {
      v: 1,
      s: "state-0123456789abcdefghij",
      c: "verifier-0123456789abcdefghij",
      n: "nonce-0123456789abcdefghij",
      r: "/auth/login",
      q: false,
      e: NOW + 1000,
    },
  ];
  for (const shape of shapes) {
    const sealed = await sealJson(key, LOGIN_SEAL_LABEL, shape);
    const error = await denial(openLoginTransaction(key, sealed, NOW));
    assert.deepEqual(
      [error.code, error.reason],
      ["state_invalid", "login_cookie_invalid"],
      JSON.stringify(shape),
    );
  }
});

/* -------------------------------------------------------------------------- */
/* returnTo                                                                    */
/* -------------------------------------------------------------------------- */

const ACCEPTED = [
  "/",
  "/sites",
  "/sites?x=1&y=2",
  "/a/b-c_d.e",
  "/push/abc%20def",
  "/?x=1",
  "/sites/Some-Site?tab=backups",
  // Percent-encoded slashes and backslashes stay literal in a path: harmless.
  "/%5Cevil.com",
  "/%2F%2Fevil.com",
  "/authors",
  "/author/x",
  "/mcpx",
];

const REJECTED = [
  // Absolute and protocol-relative URLs.
  "//evil.com",
  "///evil.com",
  "http://evil.com",
  "https://evil.com/x",
  "https:evil.com",
  "javascript:alert(1)",
  "data:text/html,x",
  "evil.com",
  "sites",
  "?x=1",
  "#x",
  "",
  " /x",
  "/ x",
  // Backslash and control-character tricks (the URL parser would "repair" these).
  "/\\evil.com",
  "\\\\evil.com",
  "\\/evil.com",
  "/\t/evil.com",
  "/\n/evil.com",
  "/\r\n/evil.com",
  "/a\r\nSet-Cookie: x=y",
  "/a\nLocation: https://evil.com",
  "/\u0000x",
  "/\u007fx",
  "/\u2028x",
  "/é",
  "/a b",
  "/a b",
  // Non-canonical forms: dot segments, encoded dots, fragments, empty query.
  "/a/../b",
  "/./x",
  "/..",
  "/%2e%2e/auth/login",
  "/%2E%2E/%2E%2E/x",
  "/x#frag",
  "/x?",
  // Flow, protocol and fragment endpoints are never destinations.
  "/auth",
  "/auth/",
  "/auth/login",
  "/auth/callback?code=1",
  "/auth?x=1",
  "/AUTH/login",
  "/Auth",
  "/oauth/token",
  "/oauth",
  "/authorize",
  "/authorize?client_id=x",
  "/mcp",
  "/mcp/x",
  "/.well-known/oauth-authorization-server",
  "/_dashboard",
  "/_dashboard/sites",
  // Not strings at all, or absurdly long.
  null,
  undefined,
  42,
  {},
  ["/x"],
  `/${"a".repeat(2048)}`,
];

test("returnTo accepts ordinary same-origin paths unchanged", () => {
  for (const path of ACCEPTED) {
    assert.equal(parseReturnTo(path), path, path);
  }
});

test("returnTo rejects open redirects, header injection and flow endpoints", () => {
  for (const path of REJECTED) {
    assert.equal(parseReturnTo(path), null, JSON.stringify(path)?.slice(0, 60));
  }
});

test("safeReturnTo falls back to / and every accepted value stays on the origin", () => {
  for (const path of REJECTED) {
    assert.equal(safeReturnTo(path), "/");
  }
  for (const path of ACCEPTED) {
    const resolved = new URL(safeReturnTo(path), "https://hq.s-fx.com");
    assert.equal(resolved.origin, "https://hq.s-fx.com", path);
    assert.ok(!/[\r\n]/u.test(resolved.href));
  }
});

test("an accepted returnTo cannot smuggle a header into a redirect", () => {
  for (const path of [
    "/a%0d%0aSet-Cookie:x=y",
    "/%0aLocation:%20https://evil.com",
  ]) {
    const accepted = parseReturnTo(path);
    assert.equal(
      accepted,
      path,
      "percent-encoded text is literal, not a newline",
    );
    const response = new Response(null, {
      status: 303,
      headers: { Location: `https://hq.s-fx.com${accepted}` },
    });
    assert.equal(response.headers.get("set-cookie"), null);
    assert.ok(!/[\r\n]/u.test(response.headers.get("location")));
  }
});
