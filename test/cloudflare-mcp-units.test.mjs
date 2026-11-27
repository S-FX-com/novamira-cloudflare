// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { parseAuthConfig } from "../dist/cloudflare/auth/config.js";
import { checkClientId } from "../dist/cloudflare/mcp/client-policy.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  GRANT_MAX_AGE_SECONDS,
  McpConfigError,
  parseMcpOAuthConfig,
} from "../dist/cloudflare/mcp/config.js";
import {
  displayText,
  escapeHtml,
  renderConsentPage,
  renderDeniedPage,
  renderProblemPage,
} from "../dist/cloudflare/mcp/consent-page.js";
import { DEFAULT_RATE_LIMITS } from "../dist/cloudflare/mcp/rate-limit.js";
import {
  accessTokenPropsOf,
  parseAccessTokenProps,
  parseGrantProps,
} from "../dist/cloudflare/mcp/props.js";
import { AuthDenied } from "../dist/cloudflare/auth/errors.js";
import { loadMcp } from "./cloudflare-mcp-support.mjs";
import { authEnv } from "./helpers/mock-entra.mjs";

const ORIGIN = "https://hq.s-fx.com";
const OID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const TID = "11111111-2222-4333-8444-555555555555";

/* -------------------------------- config -------------------------------- */

test("the lifetimes are the documented ones", () => {
  assert.equal(ACCESS_TOKEN_TTL_SECONDS, 15 * 60);
  assert.equal(GRANT_MAX_AGE_SECONDS, 30 * 24 * 60 * 60);
});

test("parseMcpOAuthConfig derives every URL from the public origin", () => {
  const config = parseMcpOAuthConfig({}, ORIGIN);
  assert.equal(config.origin, ORIGIN);
  assert.equal(config.issuer, ORIGIN);
  assert.equal(config.resource, `${ORIGIN}/mcp`);
  assert.equal(
    config.protectedResourceMetadataUrl,
    `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
  );
  assert.deepEqual([...config.allowedOrigins], [ORIGIN]);
  assert.deepEqual([...config.trustedClientHosts], []);
  assert.throws(() => {
    config.origin = "x";
  }, TypeError);
});

test("the optional MCP settings are validated and normalised", () => {
  const config = parseMcpOAuthConfig(
    {
      MCP_ALLOWED_ORIGINS:
        "http://localhost:6274, https://inspector.example.com  http://127.0.0.1:3000",
      MCP_TRUSTED_CLIENT_HOSTS: "Claude.AI chatgpt.com, claude.ai",
    },
    ORIGIN,
  );
  assert.deepEqual(
    [...config.allowedOrigins],
    [
      ORIGIN,
      "http://localhost:6274",
      "https://inspector.example.com",
      "http://127.0.0.1:3000",
    ],
  );
  assert.deepEqual(
    [...config.trustedClientHosts],
    ["claude.ai", "chatgpt.com"],
  );
  const bad = [
    { MCP_ALLOWED_ORIGINS: "http://evil.example.com" },
    { MCP_ALLOWED_ORIGINS: "https://example.com/path" },
    { MCP_ALLOWED_ORIGINS: "https://example.com/" },
    { MCP_ALLOWED_ORIGINS: "not a url" },
    { MCP_ALLOWED_ORIGINS: "null" },
    { MCP_ALLOWED_ORIGINS: "*" },
    { MCP_TRUSTED_CLIENT_HOSTS: "https://claude.ai" },
    { MCP_TRUSTED_CLIENT_HOSTS: "claude.ai:443" },
    { MCP_TRUSTED_CLIENT_HOSTS: "*.claude.ai" },
    { MCP_TRUSTED_CLIENT_HOSTS: "10.0.0.1" },
    { MCP_TRUSTED_CLIENT_HOSTS: "localhost" },
  ];
  for (const env of bad) {
    assert.throws(
      () => parseMcpOAuthConfig(env, ORIGIN),
      (error) => {
        assert.ok(error instanceof McpConfigError);
        const value = Object.values(env)[0];
        assert.ok(
          !error.message.includes(value) || value.length < 4,
          "the message never echoes the value",
        );
        return true;
      },
      JSON.stringify(env),
    );
  }
});

test("the auth config's public origin feeds the MCP config", () => {
  const auth = parseAuthConfig(authEnv());
  const config = parseMcpOAuthConfig({}, auth.origin);
  assert.equal(config.resource, `${auth.origin}/mcp`);
});

/* ------------------------------- client ids ------------------------------ */

test("checkClientId accepts public https client-id documents and plain registered ids only", () => {
  const policy = { trustedClientHosts: [] };
  const ok = [
    "https://app.example.com/oauth/client.json",
    "https://claude.ai/oauth/mcp-oauth-client-metadata",
    "https://sub.domain.example.org/a/b?c=d",
    "registered-client-01",
  ];
  for (const value of ok)
    assert.deepEqual(checkClientId([value], policy), { ok: true }, value);
  const bad = [
    [[], "missing"],
    [[""], "missing"],
    [["a", "b"], "repeated"],
    [["https://app.example.com/" + "x".repeat(300)], "too_long"],
    [["not valid"], "malformed"],
    [["http://app.example.com/x"], "not_https"],
    [["https://u:p@app.example.com/x"], "has_userinfo"],
    [["https://app.example.com:444/x"], "has_port"],
    [["https://127.0.0.1/x"], "bad_host"],
    [["https://[::1]/x"], "bad_host"],
    [["https://localhost/x"], "bad_host"],
    [["https://metadata.google.internal/x"], "bad_host"],
    [["https://x.test/x"], "bad_host"],
  ];
  for (const [values, reason] of bad) {
    assert.deepEqual(
      checkClientId(values, policy),
      { ok: false, reason },
      JSON.stringify(values),
    );
  }
  assert.deepEqual(
    checkClientId(["https://app.example.com/x"], {
      trustedClientHosts: ["claude.ai"],
    }),
    { ok: false, reason: "host_not_trusted" },
  );
  assert.deepEqual(
    checkClientId(["https://CLAUDE.ai/x"], {
      trustedClientHosts: ["claude.ai"],
    }),
    { ok: true },
  );
});

/* -------------------------------- props --------------------------------- */

const grantProps = {
  v: 1,
  tid: TID,
  oid: OID,
  upn: "alice@s-fx.com",
  name: "Alice",
  authorizedAt: 1_700_000_000_000,
  entraRefreshToken: "entra-refresh-token-value",
  grantId: "grant-abcdefgh",
};

test("grant props are validated and an access token's props never carry a credential", () => {
  const parsed = parseGrantProps(grantProps);
  assert.equal(parsed.entraRefreshToken, "entra-refresh-token-value");
  const access = accessTokenPropsOf(parsed, "grant-abcdefgh");
  assert.deepEqual(Object.keys(access).sort(), [
    "authorizedAt",
    "grantId",
    "name",
    "oid",
    "tid",
    "upn",
    "v",
  ]);
  assert.ok(!JSON.stringify(access).includes("entra-refresh-token"));
  assert.deepEqual(parseAccessTokenProps(access), access);
  // Lower-casing of GUIDs.
  assert.equal(
    parseGrantProps({ ...grantProps, oid: OID.toUpperCase() }).oid,
    OID,
  );
  const invalid = [
    null,
    [],
    "x",
    { ...grantProps, v: 2 },
    { ...grantProps, oid: "nope" },
    { ...grantProps, oid: `${OID}:x` },
    { ...grantProps, tid: undefined },
    { ...grantProps, authorizedAt: "1" },
    { ...grantProps, authorizedAt: -1 },
    { ...grantProps, authorizedAt: 1.5 },
    { ...grantProps, entraRefreshToken: "" },
    { ...grantProps, entraRefreshToken: undefined },
    { ...grantProps, grantId: "bad id" },
    { ...grantProps, grantId: 7 },
  ];
  for (const value of invalid)
    assert.equal(parseGrantProps(value), null, JSON.stringify(value));
  // Display fields are optional and bounded.
  const withoutDisplay = parseGrantProps({
    ...grantProps,
    upn: undefined,
    name: "x".repeat(300),
  });
  assert.equal("upn" in withoutDisplay, false);
  assert.equal("name" in withoutDisplay, false);
  // Access-token props need a grant id.
  assert.equal(parseAccessTokenProps({ ...access, grantId: undefined }), null);
  assert.equal(parseAccessTokenProps({ ...access, v: 2 }), null);
  assert.equal(parseAccessTokenProps({ ...access, oid: "x" }), null);
});

/* ------------------------------ consent page ----------------------------- */

test("the consent page lists only the offered scopes and escapes everything from the client", () => {
  const html = renderConsentPage({
    clientId: 'https://a.example.com/"><script>x</script>',
    clientName: "<b>Name</b> ‮​",
    clientDomain: "a.example.com",
    redirectHost: "a.example.com",
    redirectIsLoopback: false,
    scopes: ["hq:read", "hq:backup"],
    handle: 'h"andle',
  });
  assert.doesNotMatch(html, /<script|<b>/u);
  assert.match(html, /value="h&quot;andle"/u);
  assert.match(html, /value="hq:read" checked>/u);
  assert.match(html, /value="hq:backup">/u);
  assert.doesNotMatch(html, /value="hq:push"/u);
  assert.ok(!html.includes("‮") && !html.includes("​"));
  assert.doesNotMatch(html, /This app registered itself/u);
  const registered = renderConsentPage({
    clientId: "c",
    clientName: "c",
    redirectHost: "x",
    redirectIsLoopback: true,
    scopes: ["hq:read"],
    handle: "h",
  });
  assert.match(registered, /registered itself, so its name is not verified/u);
  assert.match(registered, /app running on your own computer/u);
  assert.equal(escapeHtml(`<>&"'`), "&lt;&gt;&amp;&quot;&#39;");
  assert.equal(displayText("a".repeat(500), 10), `${"a".repeat(9)}…`);
  assert.equal(displayText("  x\u0007y  ", 10), "xy");
});

test("the fixed error pages interpolate nothing", () => {
  for (const problem of [
    "invalid_request",
    "client_unverified",
    "expired",
    "csrf",
    "rate_limited",
    "unavailable",
  ]) {
    const html = renderProblemPage(problem);
    assert.doesNotMatch(html, /<script|<style/u);
    assert.match(html, /<h1>/u);
  }
  for (const code of [
    "auth_misconfigured",
    "not_a_member",
    "domain_not_allowed",
    "tenant_mismatch",
    "role_required",
    "token_invalid",
    "state_invalid",
    "login_expired",
    "idp_error",
    "idp_unavailable",
    "csrf_invalid",
    "internal_error",
  ]) {
    const html = renderDeniedPage(new AuthDenied(code, "internal"));
    assert.match(html, /<h1>/u);
    assert.doesNotMatch(
      html,
      /href=/u,
      "no link to the dashboard sign-in from an MCP authorization",
    );
  }
});

/* ---------------------------- provider options --------------------------- */

test("createMcpOAuthOptions pins the contract and instantiates nothing", async () => {
  const { createMcpOAuthOptions } = await loadMcp();
  const auth = parseAuthConfig(authEnv());
  const mcp = parseMcpOAuthConfig({}, auth.origin);
  const deps = {
    auth,
    mcp,
    jwks: { getKey: async () => undefined, refresh: async () => false },
    workspace: () => {
      throw new Error("not used at construction");
    },
  };
  const options = createMcpOAuthOptions(deps);
  assert.equal(options.apiRoute, "/mcp");
  assert.equal(options.authorizeEndpoint, "/authorize");
  assert.equal(options.tokenEndpoint, "/oauth/token");
  assert.equal("clientRegistrationEndpoint" in options, false, "DCR is off");
  assert.equal(options.clientIdMetadataDocumentEnabled, true);
  assert.equal(options.accessTokenTTL, 900);
  assert.equal(options.refreshTokenTTL, 2_592_000);
  assert.equal(
    "refreshTokenIdleTTL" in options,
    false,
    "the 30-day age must not slide",
  );
  for (const removed of [
    "allowPlainPKCE",
    "allowImplicitFlow",
    "allowTokenExchangeGrant",
    "resolveExternalToken",
    "enterpriseManagedAuthorization",
  ]) {
    assert.equal(options[removed], undefined, removed);
  }
  assert.deepEqual(options.scopesSupported, [
    "hq:read",
    "hq:backup",
    "hq:setup",
    "hq:push",
    "hq:restore",
  ]);
  assert.deepEqual(options.requiredScopes, ["hq:read"]);
  assert.equal(options.resourceMetadata.resource, `${auth.origin}/mcp`);
  assert.deepEqual(options.resourceMetadata.authorization_servers, [
    auth.origin,
  ]);
  assert.equal(typeof options.tokenExchangeCallback, "function");
  assert.equal(typeof options.onError, "function");
  assert.equal(typeof options.apiHandler.fetch, "function");
  assert.equal(typeof options.defaultHandler.fetch, "function");
  // Pure: a second call builds an independent object.
  assert.notEqual(createMcpOAuthOptions(deps), options);
  // No Worker default is exported by the barrel.
  const barrel = await loadMcp();
  assert.equal("default" in barrel, false);
});

test("the anonymous routes have conservative default limits", () => {
  for (const route of ["authorize", "token", "callback"]) {
    const rule = DEFAULT_RATE_LIMITS[route];
    assert.ok(rule.perKey >= 1 && rule.perKey <= 120, route);
    assert.ok(rule.global >= rule.perKey, route);
    assert.equal(rule.windowMs, 60_000);
  }
  assert.ok(DEFAULT_RATE_LIMITS.authorize.perKey <= 30);
});
