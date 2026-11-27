// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { test } from "node:test";

import { AuthDenied } from "../dist/cloudflare/auth/errors.js";
import { createJwksCache, verifyJwt } from "../dist/cloudflare/auth/jwt.js";
import {
  TENANT_ID,
  b64url,
  createClock,
  createMockEntra,
  generateSigningKey,
} from "./helpers/mock-entra.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function setup(mockOptions = {}, cacheOptions = {}) {
  const clock = createClock();
  const mock = await createMockEntra({ now: clock.now, ...mockOptions });
  const cache = createJwksCache({
    tenantId: TENANT_ID,
    fetch: mock.fetch,
    now: clock.now,
    ...cacheOptions,
  });
  return { clock, mock, cache };
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(
      error instanceof AuthDenied,
      `expected AuthDenied, got ${String(error)}`,
    );
    return error;
  }
  return assert.fail("expected a rejection");
}

test("a genuine RS256 token verifies and yields its payload", async () => {
  const { mock, cache } = await setup();
  const token = await mock.mintIdToken({ custom: "value" });
  const { header, payload } = await verifyJwt(token, cache);
  assert.equal(header.alg, "RS256");
  assert.equal(header.kid, mock.activeKid);
  assert.equal(payload.custom, "value");
  assert.equal(payload.tid, TENANT_ID);
});

test("only RS256 is accepted, and the header is judged before any key is fetched", async () => {
  const { mock, cache } = await setup();
  const cases = [
    ["alg none, unsigned", { alg: "none" }, { signWith: "unsigned" }],
    ["alg none, with a signature", { alg: "none" }, { signWith: "garbage" }],
    [
      "HS256 keyed with the public JWK (alg confusion)",
      { alg: "HS256" },
      { signWith: "hs256-public-jwk" },
    ],
    ["PS256, genuinely signed", { alg: "PS256" }, { signWith: "ps256" }],
    ["ES256", { alg: "ES256" }, { signWith: "garbage" }],
    ["RS384", { alg: "RS384" }, { signWith: "garbage" }],
    ["lower-case rs256", { alg: "rs256" }, { signWith: "rs256" }],
  ];
  for (const [label, header, sign] of cases) {
    const token = await mock.mintIdToken({}, { alg: header.alg, ...sign });
    const error = await rejection(verifyJwt(token, cache));
    assert.equal(error.code, "token_invalid", label);
    assert.equal(error.reason, "alg_not_allowed", label);
  }
  assert.equal(
    mock.state.stats.jwksFetches,
    0,
    "no key lookup for a rejected alg",
  );
});

test("kid: missing and unknown are both rejected", async () => {
  const { mock, cache } = await setup();
  const missing = await rejection(
    verifyJwt(await mock.mintIdToken({}, { omitKid: true }), cache),
  );
  assert.equal(missing.reason, "kid_missing");
  for (const kid of ["", 7, null]) {
    const token = await mock.mintIdToken({}, { header: { kid } });
    assert.equal(
      (await rejection(verifyJwt(token, cache))).reason,
      "kid_missing",
    );
  }
  const unknown = await mock.mintIdToken(
    {},
    { header: { kid: "never-published" } },
  );
  assert.equal(
    (await rejection(verifyJwt(unknown, cache))).reason,
    "kid_unknown",
  );
});

test("key-location and key-embedding headers, crit and odd typ are rejected", async () => {
  const { mock, cache } = await setup();
  const jwk = { kty: "RSA", n: "AQAB", e: "AQAB" };
  const cases = [
    [
      "jku",
      { jku: "https://evil.example/jwks.json" },
      "header_forbidden_field",
    ],
    ["x5u", { x5u: "https://evil.example/cert.pem" }, "header_forbidden_field"],
    ["jwk", { jwk }, "header_forbidden_field"],
    ["x5c", { x5c: ["AAAA"] }, "header_forbidden_field"],
    ["crit", { crit: ["exp"] }, "header_crit"],
    ["typ at+jwt", { typ: "at+jwt" }, "typ_not_allowed"],
    ["typ non-string", { typ: 5 }, "typ_not_allowed"],
  ];
  for (const [label, header, reason] of cases) {
    const token = await mock.mintIdToken({}, { header });
    const error = await rejection(verifyJwt(token, cache));
    assert.equal(error.reason, reason, label);
  }
  assert.equal(mock.state.stats.jwksFetches, 0);
  // A well-formed JWT typ in any case is fine.
  const ok = await mock.mintIdToken({}, { header: { typ: "jwt" } });
  await verifyJwt(ok, cache);
});

test("size and shape: over 16 KiB, wrong segment count, bad alphabet, bad JSON", async () => {
  const { mock, cache } = await setup();
  const big = await mock.mintIdToken({ pad: "x".repeat(17 * 1024) });
  assert.equal(
    (await rejection(verifyJwt(big, cache))).reason,
    "token_too_large",
  );
  const valid = await mock.mintIdToken();
  const [h, p, s] = valid.split(".");
  const malformed = [
    "",
    "abc",
    `${h}.${p}`,
    `${h}.${p}.${s}.extra`,
    `.${p}.${s}`,
    `${h}.${p}.${s}=`,
    `${h}. ${p}.${s}`,
    `${h}.${p}.${s}\n`,
    `${h}.${p}.${s}é`,
    `${h}.${p}!.${s}`,
  ];
  for (const token of malformed) {
    const error = await rejection(verifyJwt(token, cache));
    assert.equal(
      error.code,
      "token_invalid",
      JSON.stringify(token).slice(0, 40),
    );
    assert.equal(error.reason, "token_malformed");
  }
  for (const badHeader of [
    b64url("not json"),
    b64url("[]"),
    b64url("null"),
    b64url('"str"'),
  ]) {
    const error = await rejection(verifyJwt(`${badHeader}.${p}.${s}`, cache));
    assert.equal(error.reason, "header_malformed");
  }
  assert.equal(
    mock.state.stats.jwksFetches,
    0,
    "structural failures never reach the key lookup",
  );
  // An empty signature on a proper RS256 token is a failed signature, not a parse error.
  assert.equal(
    (await rejection(verifyJwt(`${h}.${p}.`, cache))).reason,
    "signature_invalid",
  );
});

test("signature: tampered payload, foreign key, truncated or garbage signature", async () => {
  const { mock, cache } = await setup();
  const valid = await mock.mintIdToken();
  const [h, p, s] = valid.split(".");
  const evilPayload = b64url(
    JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url")), oid: "evil" }),
  );
  const tampered = [
    `${h}.${evilPayload}.${s}`,
    `${h}.${p}.${s.slice(0, -4)}AAAA`,
    `${h}.${p}.${s.slice(0, 100)}`,
    `${h}.${p}.${b64url(new Uint8Array(256))}`,
    await mock.mintIdToken({}, { signWith: "foreign" }),
    await mock.mintIdToken({}, { signWith: "garbage" }),
  ];
  for (const token of tampered) {
    const error = await rejection(verifyJwt(token, cache));
    assert.equal(error.code, "token_invalid");
    assert.equal(error.reason, "signature_invalid");
  }
  // And the untouched original still verifies: the failures above were real.
  await verifyJwt(valid, cache);
});

test("the payload is not parsed until the signature has been verified", async () => {
  const { mock, cache } = await setup();
  const valid = await mock.mintIdToken();
  const [h, , s] = valid.split(".");
  const error = await rejection(
    verifyJwt(`${h}.${b64url("not json")}.${s}`, cache),
  );
  assert.equal(
    error.reason,
    "signature_invalid",
    "a forged payload fails on the signature, not its JSON",
  );
});

test("keys are cached: one fetch serves many verifications", async () => {
  const { mock, cache } = await setup();
  for (let index = 0; index < 5; index += 1) {
    await verifyJwt(await mock.mintIdToken(), cache);
  }
  assert.equal(mock.state.stats.jwksFetches, 1);
  const [call] = mock.state.calls;
  assert.equal(call.method, "GET");
  assert.equal(
    call.url,
    `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`,
  );
  assert.equal(call.redirect, "manual", "redirects are never followed");
  assert.equal(call.headers.origin, undefined);
  assert.equal(call.headers.authorization, undefined);
});

test("concurrent lookups share one in-flight fetch", async () => {
  const { mock, cache } = await setup();
  const token = await mock.mintIdToken();
  await Promise.all(Array.from({ length: 8 }, () => verifyJwt(token, cache)));
  assert.equal(mock.state.stats.jwksFetches, 1);
});

test("keys refresh hourly, not before", async () => {
  const { mock, cache, clock } = await setup();
  const token = await mock.mintIdToken();
  await verifyJwt(token, cache);
  clock.advance(59 * MINUTE);
  await verifyJwt(token, cache);
  assert.equal(mock.state.stats.jwksFetches, 1, "still fresh at 59 minutes");
  clock.advance(2 * MINUTE);
  await verifyJwt(token, cache);
  assert.equal(mock.state.stats.jwksFetches, 2, "refreshed once past the hour");
  await verifyJwt(token, cache);
  assert.equal(mock.state.stats.jwksFetches, 2);
});

test("an unknown kid forces one refresh, floored at once per five minutes", async () => {
  const { mock, cache, clock } = await setup();
  await verifyJwt(await mock.mintIdToken(), cache); // fetch 1 at t=0
  const rotated = await mock.addKey({ kid: "rotated-key" }); // published now
  const token = await mock.mintIdToken({}, { kid: rotated });

  // Inside the floor: the fresh key set is not re-fetched, so the token fails.
  clock.advance(30_000);
  assert.equal(
    (await rejection(verifyJwt(token, cache))).reason,
    "kid_unknown",
  );
  clock.advance(60_000);
  assert.equal(
    (await rejection(verifyJwt(token, cache))).reason,
    "kid_unknown",
  );
  assert.equal(
    mock.state.stats.jwksFetches,
    1,
    "no fetch inside the five-minute floor",
  );

  // Past the floor: one forced refresh picks the new key up.
  clock.advance(4 * MINUTE);
  await verifyJwt(token, cache);
  assert.equal(mock.state.stats.jwksFetches, 2);

  // A flood of random kids costs at most one fetch per floor window.
  for (let index = 0; index < 20; index += 1) {
    const junk = await mock.mintIdToken(
      {},
      { header: { kid: `junk-${String(index)}` } },
    );
    await rejection(verifyJwt(junk, cache));
  }
  assert.equal(mock.state.stats.jwksFetches, 2, "forced refresh is floored");
  clock.advance(5 * MINUTE + 1);
  const junk = await mock.mintIdToken(
    {},
    { header: { kid: "junk-after-floor" } },
  );
  await rejection(verifyJwt(junk, cache));
  assert.equal(
    mock.state.stats.jwksFetches,
    3,
    "allowed again after the floor",
  );
});

test("a failed refresh keeps the last-known-good keys", async () => {
  const { mock, cache, clock } = await setup();
  const token = await mock.mintIdToken();
  await verifyJwt(token, cache);
  for (const mode of ["status503", "network", "redirect", "empty", "huge"]) {
    mock.state.jwksMode = mode;
    clock.advance(2 * HOUR);
    await verifyJwt(token, cache); // refresh attempted, fails, old keys serve
  }
  assert.ok(mock.state.stats.jwksFetches >= 6);
  mock.state.jwksMode = "ok";
  clock.advance(HOUR);
  await verifyJwt(token, cache);
});

test("last-known-good keys are not served past the 24 hour TTL", async () => {
  const { mock, cache, clock } = await setup();
  const token = await mock.mintIdToken();
  await verifyJwt(token, cache);
  mock.state.jwksMode = "status503";
  clock.advance(23 * HOUR);
  await verifyJwt(token, cache); // within TTL: last known good still serves
  clock.advance(2 * HOUR);
  const error = await rejection(verifyJwt(token, cache));
  assert.equal(error.code, "idp_unavailable");
  assert.equal(error.reason, "jwks_unavailable");
  mock.state.jwksMode = "ok";
  clock.advance(MINUTE);
  await verifyJwt(token, cache); // recovers when Entra does
});

test("a refresh failure with an empty cache is idp_unavailable and is not hammered", async () => {
  const { mock, cache, clock } = await setup();
  mock.state.jwksMode = "status503";
  const token = await mock.mintIdToken();
  assert.equal(
    (await rejection(verifyJwt(token, cache))).code,
    "idp_unavailable",
  );
  assert.equal(
    (await rejection(verifyJwt(token, cache))).code,
    "idp_unavailable",
  );
  assert.equal(
    mock.state.stats.jwksFetches,
    1,
    "one attempt per minute at most",
  );
  clock.advance(61_000);
  mock.state.jwksMode = "ok";
  await verifyJwt(token, cache);
  assert.equal(mock.state.stats.jwksFetches, 2);
});

test("a key Microsoft retires stops validating after the next refresh", async () => {
  const { mock, cache, clock } = await setup();
  const oldKid = mock.activeKid;
  const old = await mock.mintIdToken();
  await verifyJwt(old, cache);
  await mock.addKey({ kid: "new-key" });
  mock.unpublish(oldKid);
  clock.advance(HOUR + MINUTE);
  const error = await rejection(verifyJwt(old, cache));
  assert.equal(error.reason, "kid_unknown");
  await verifyJwt(await mock.mintIdToken(), cache);
});

test("the response body is bounded by streaming, not by Content-Length", async () => {
  const { mock, cache } = await setup();
  mock.state.jwksMode = "huge";
  const error = await rejection(verifyJwt(await mock.mintIdToken(), cache));
  assert.equal(error.code, "idp_unavailable");
});

test("JWKS entries are filtered: only RSA signing keys of 2048 bits or more", async () => {
  const clock = createClock();
  const good = await generateSigningKey("good");
  const weakN = b64url(new Uint8Array(128).fill(5));
  const body = JSON.stringify({
    keys: [
      { kty: "RSA", kid: "weak", use: "sig", n: weakN, e: "AQAB" },
      { kty: "EC", kid: "ec", crv: "P-256", x: "AA", y: "AA" },
      { kty: "RSA", kid: "enc", use: "enc", n: good.publicJwk.n, e: "AQAB" },
      { kty: "RSA", kid: "ps", alg: "PS256", n: good.publicJwk.n, e: "AQAB" },
      good.publicJwk,
    ],
  });
  const seen = [];
  const cache = createJwksCache({
    tenantId: TENANT_ID,
    now: clock.now,
    fetch: async (url, init) => {
      seen.push([url, init?.redirect]);
      return new Response(body, { status: 200 });
    },
  });
  await cache.getKey("good");
  for (const kid of ["weak", "ec", "enc", "ps"]) {
    clock.advance(6 * MINUTE);
    assert.equal(
      (await rejection(cache.getKey(kid))).reason,
      "kid_unknown",
      kid,
    );
  }
  assert.ok(
    seen.every(
      ([url]) =>
        url ===
        `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`,
    ),
  );
});

test("the cache is pinned to a tenant GUID and cannot be pointed elsewhere", () => {
  for (const tenantId of [
    "common",
    "organizations",
    "evil.example/x",
    "",
    "../../x",
  ]) {
    assert.throws(() => createJwksCache({ tenantId }), TypeError);
  }
});

test("the global fetch is wrapped, not stored: a default cache works as a free function", async () => {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = function (input) {
    // An unbound method call would have `this` set to something other than the global.
    assert.ok(this === undefined || this === globalThis);
    seen.push(String(input));
    return Promise.resolve(
      new Response(JSON.stringify({ keys: [] }), { status: 200 }),
    );
  };
  try {
    const cache = createJwksCache({ tenantId: TENANT_ID });
    await rejection(cache.getKey("x"));
    assert.equal(seen.length, 1);
  } finally {
    globalThis.fetch = original;
  }
});
