// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";

import {
  AuthConfigError,
  parseAuthConfig,
} from "../dist/cloudflare/auth/index.js";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  PUBLIC_ORIGIN,
  SESSION_SIGNING_KEY,
  TENANT_ID,
  authEnv,
} from "./helpers/mock-entra.mjs";

function problemsOf(env) {
  try {
    parseAuthConfig(env);
  } catch (error) {
    assert.ok(error instanceof AuthConfigError, "expected an AuthConfigError");
    return error;
  }
  return assert.fail("expected parseAuthConfig to throw");
}

test("a valid environment yields the tenant-pinned configuration", () => {
  const config = parseAuthConfig(authEnv());
  assert.equal(config.origin, "https://hq.s-fx.com");
  assert.equal(config.host, "hq.s-fx.com");
  assert.equal(config.tenantId, TENANT_ID);
  assert.equal(config.clientId, CLIENT_ID);
  assert.equal(
    config.issuer,
    `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
  );
  assert.deepEqual(config.endpoints, {
    authorize: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize`,
    token: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
    jwks: `https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`,
    endSession: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/logout`,
  });
  assert.equal(config.loginRedirectUri, "https://hq.s-fx.com/auth/callback");
  assert.equal(
    config.mcpRedirectUri,
    "https://hq.s-fx.com/oauth/entra/callback",
  );
  assert.equal(
    config.postLogoutRedirectUri,
    "https://hq.s-fx.com/auth/signed-out",
  );
  for (const endpoint of Object.values(config.endpoints)) {
    assert.ok(!/\/(common|organizations|consumers)\//u.test(endpoint));
  }
  assert.equal(Object.isFrozen(config), true);
});

test("defaults: s-fx.com, acct required, no roles, no admins", () => {
  const config = parseAuthConfig(authEnv({ ALLOWED_UPN_DOMAINS: undefined }));
  assert.deepEqual([...config.allowedUpnDomains], ["s-fx.com"]);
  assert.equal(config.requireAcct, true);
  assert.deepEqual([...config.requiredRoles], []);
  assert.deepEqual([...config.adminOids], []);
  const blank = parseAuthConfig(
    authEnv({
      ALLOWED_UPN_DOMAINS: " ",
      ENTRA_REQUIRED_ROLES: "",
      ADMIN_OIDS: " ",
    }),
  );
  assert.deepEqual([...blank.allowedUpnDomains], ["s-fx.com"]);
  assert.deepEqual([...blank.requiredRoles], []);
});

test("GUIDs and domains are normalised to lower case", () => {
  const config = parseAuthConfig(
    authEnv({
      ENTRA_TENANT_ID: TENANT_ID.toUpperCase(),
      ENTRA_CLIENT_ID: CLIENT_ID.toUpperCase(),
      ALLOWED_UPN_DOMAINS: "S-FX.com, @Example.ORG ,s-fx.com",
      ADMIN_OIDS:
        "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D, 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      ENTRA_REQUIRED_ROLES: "HQ.Member HQ.Admin,HQ.Member",
      ENTRA_REQUIRE_ACCT: "FALSE",
    }),
  );
  assert.equal(config.tenantId, TENANT_ID);
  assert.equal(config.clientId, CLIENT_ID);
  assert.deepEqual([...config.allowedUpnDomains], ["s-fx.com", "example.org"]);
  assert.deepEqual(
    [...config.adminOids],
    ["0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"],
  );
  assert.deepEqual([...config.requiredRoles], ["HQ.Member", "HQ.Admin"]);
  assert.equal(config.requireAcct, false);
});

test("one error lists every problem and never echoes a value", () => {
  const secretLooking = "sk-live-SENTINEL-do-not-echo";
  const error = problemsOf({
    PUBLIC_ORIGIN: "http://hq.example.com/path",
    ENTRA_TENANT_ID: secretLooking,
    ENTRA_CLIENT_ID: "also-not-a-guid-SENTINEL",
    ENTRA_CLIENT_SECRET: undefined,
    ALLOWED_UPN_DOMAINS: "not a domain, SENTINEL",
    ENTRA_REQUIRE_ACCT: "maybe-SENTINEL",
    ENTRA_REQUIRED_ROLES: "bad role!SENTINEL",
    ADMIN_OIDS: "SENTINEL-not-guid",
    SESSION_SIGNING_KEY: "c2hvcnQ=",
  });
  const names = [
    "PUBLIC_ORIGIN",
    "ENTRA_TENANT_ID",
    "ENTRA_CLIENT_ID",
    "ENTRA_CLIENT_SECRET",
    "ALLOWED_UPN_DOMAINS",
    "ENTRA_REQUIRE_ACCT",
    "ENTRA_REQUIRED_ROLES",
    "ADMIN_OIDS",
    "SESSION_SIGNING_KEY",
  ];
  assert.equal(error.problems.length, names.length);
  for (const name of names) {
    assert.ok(
      error.problems.some((problem) => problem.startsWith(name)),
      `${name} must be reported`,
    );
    assert.ok(error.message.includes(name));
  }
  assert.ok(!error.message.includes("SENTINEL"));
  assert.ok(!error.message.includes("c2hvcnQ"));
  assert.ok(!error.message.includes("hq.example.com"));
  assert.ok(!error.stack.includes("SENTINEL"));
});

test("PUBLIC_ORIGIN must be a canonical https origin", () => {
  for (const bad of [
    undefined,
    "",
    "hq.s-fx.com",
    "http://hq.s-fx.com",
    "https://hq.s-fx.com/",
    "https://hq.s-fx.com/app",
    "https://hq.s-fx.com?x=1",
    "https://hq.s-fx.com#frag",
    "https://user:pw@hq.s-fx.com",
    "https://HQ.S-FX.COM",
    "https://hq.s-fx.com:443",
    "https://127.0.0.1",
    "https://localhost",
    "https://[::1]",
    "ftp://hq.s-fx.com",
  ]) {
    const error = problemsOf(authEnv({ PUBLIC_ORIGIN: bad }));
    assert.ok(
      error.problems.some((problem) => problem.startsWith("PUBLIC_ORIGIN")),
      `${String(bad)} must be rejected`,
    );
  }
  const withPort = parseAuthConfig(
    authEnv({ PUBLIC_ORIGIN: "https://hq.s-fx.com:8443" }),
  );
  assert.equal(withPort.host, "hq.s-fx.com:8443");
  assert.equal(
    withPort.loginRedirectUri,
    "https://hq.s-fx.com:8443/auth/callback",
  );
});

test("tenant and client ids must be real GUIDs; the consumer tenant is refused", () => {
  for (const bad of [
    "common",
    "organizations",
    "contoso.onmicrosoft.com",
    "1234",
    "11111111-2222-4333-8444-55555555555",
  ]) {
    const error = problemsOf(authEnv({ ENTRA_TENANT_ID: bad }));
    assert.ok(
      error.problems.some((problem) => problem.startsWith("ENTRA_TENANT_ID")),
    );
  }
  assert.ok(
    problemsOf(
      authEnv({ ENTRA_TENANT_ID: "9188040d-6c67-4c5b-b112-36a304b66dad" }),
    ).problems.some((problem) => problem.includes("Microsoft-account")),
  );
  assert.ok(
    problemsOf(
      authEnv({ ENTRA_CLIENT_ID: "00000000-0000-0000-0000-000000000000" }),
    ).problems.some((problem) => problem.startsWith("ENTRA_CLIENT_ID")),
  );
});

test("ALLOWED_UPN_DOMAINS, roles, admins and the acct flag are strictly parsed", () => {
  for (const domains of [
    "*.s-fx.com",
    "s-fx",
    "s-fx.com/evil",
    "a@b.com",
    "-bad.com",
    "s-fx.com,",
  ]) {
    if (domains === "s-fx.com,") {
      // A trailing comma is harmless: the list is simply one domain.
      assert.deepEqual(
        [
          ...parseAuthConfig(authEnv({ ALLOWED_UPN_DOMAINS: domains }))
            .allowedUpnDomains,
        ],
        ["s-fx.com"],
      );
      continue;
    }
    assert.ok(
      problemsOf(authEnv({ ALLOWED_UPN_DOMAINS: domains })).problems.some(
        (problem) => problem.startsWith("ALLOWED_UPN_DOMAINS"),
      ),
      domains,
    );
  }
  assert.ok(
    problemsOf(authEnv({ ENTRA_REQUIRED_ROLES: "has space,ok;bad" })).problems
      .length >= 1,
  );
  assert.ok(problemsOf(authEnv({ ADMIN_OIDS: "123" })).problems.length === 1);
  assert.ok(
    problemsOf(authEnv({ ENTRA_REQUIRE_ACCT: "2" })).problems.length === 1,
  );
  for (const [raw, expected] of [
    ["true", true],
    ["1", true],
    ["0", false],
    ["false", false],
    [undefined, true],
    ["", true],
  ]) {
    assert.equal(
      parseAuthConfig(authEnv({ ENTRA_REQUIRE_ACCT: raw })).requireAcct,
      expected,
    );
  }
});

test("SESSION_SIGNING_KEY must decode to at least 32 random-looking bytes", () => {
  const key = (bytes) => Buffer.from(bytes).toString("base64");
  const good = Array.from({ length: 32 }, (_, index) => index * 3 + 1);
  assert.doesNotThrow(() =>
    parseAuthConfig(authEnv({ SESSION_SIGNING_KEY: key(good) })),
  );
  assert.doesNotThrow(() =>
    parseAuthConfig(
      authEnv({ SESSION_SIGNING_KEY: Buffer.from(good).toString("base64url") }),
    ),
  );
  assert.doesNotThrow(() =>
    parseAuthConfig(
      authEnv({
        SESSION_SIGNING_KEY: key(Array.from({ length: 64 }, (_, i) => i + 1)),
      }),
    ),
  );
  for (const bad of [
    undefined,
    "",
    "!!!not base64!!!",
    key(good.slice(0, 31)),
    key(new Array(32).fill(65)),
    `${key(good)}=extra`,
  ]) {
    assert.ok(
      problemsOf(authEnv({ SESSION_SIGNING_KEY: bad })).problems.some(
        (problem) => problem.startsWith("SESSION_SIGNING_KEY"),
      ),
      String(bad),
    );
  }
});

test("ENTRA_CLIENT_SECRET is required and must not carry stray whitespace", () => {
  for (const bad of [
    undefined,
    "",
    `${CLIENT_SECRET}\n`,
    ` ${CLIENT_SECRET}`,
  ]) {
    const error = problemsOf(authEnv({ ENTRA_CLIENT_SECRET: bad }));
    assert.ok(
      error.problems.some((problem) =>
        problem.startsWith("ENTRA_CLIENT_SECRET"),
      ),
    );
    assert.ok(!error.message.includes(CLIENT_SECRET));
  }
});

test("secret material is invisible to serialisation and inspection", () => {
  const config = parseAuthConfig(authEnv());
  assert.equal(
    config.clientSecret,
    CLIENT_SECRET,
    "readable by the code that needs it",
  );
  assert.equal(config.sessionKey.length, 32);
  for (const rendered of [
    JSON.stringify(config),
    inspect(config, { depth: 6, showHidden: false }),
    String(Object.keys(config)),
    JSON.stringify(Object.entries(config)),
  ]) {
    assert.ok(!rendered.includes(CLIENT_SECRET));
    assert.ok(!rendered.includes(SESSION_SIGNING_KEY));
  }
  assert.equal(
    Object.getOwnPropertyDescriptor(config, "clientSecret").enumerable,
    false,
  );
  assert.equal(
    Object.getOwnPropertyDescriptor(config, "sessionKey").enumerable,
    false,
  );
  assert.ok(PUBLIC_ORIGIN.startsWith("https://"));
});
