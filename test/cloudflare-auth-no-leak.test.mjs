// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The "nothing secret ever leaves" contract of the auth path: across success and
 * every failure mode, no log call, response header, response body, audit event
 * or error surface may contain a client secret, the signing key, an
 * authorization code, a PKCE verifier, an id/refresh/access token, a nonce or
 * Entra's free-text error description.
 */

import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";

import {
  ACCESS_TOKEN_SENTINEL,
  ERROR_DESCRIPTION_SENTINEL,
  b64url,
  cookieJarAfter,
  cookieString,
  createAuthHarness,
  createRandom,
} from "./helpers/mock-entra.mjs";

const SECRET = "SENTINEL-client-secret-8f3a91c2e7b44d0aa1";
const SEED = 7;

async function withConsoleSpy(fn) {
  const names = ["log", "info", "warn", "error", "debug", "trace", "dir"];
  const originals = Object.fromEntries(
    names.map((name) => [name, console[name]]),
  );
  const seen = [];
  for (const name of names) {
    console[name] = (...args) => seen.push([name, args]);
  }
  try {
    return { result: await fn(), seen };
  } finally {
    for (const name of names) console[name] = originals[name];
  }
}

function snapshot(response, body) {
  return `${response.status}\n${[...response.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${body}`;
}

test("no secret, code, token or free text appears in any output of any flow", async () => {
  const outputs = [];
  const forbidden = new Map();
  const forbid = (label, value) => {
    if (typeof value === "string" && value.length >= 8)
      forbidden.set(label, value);
  };

  const { seen } = await withConsoleSpy(async () => {
    const h = await createAuthHarness({
      seed: SEED,
      env: { ENTRA_CLIENT_SECRET: SECRET },
      mock: { clientSecret: SECRET },
    });

    forbid("client secret", SECRET);
    forbid("signing key (base64)", h.env.SESSION_SIGNING_KEY);
    forbid(
      "signing key (base64url)",
      Buffer.from(h.env.SESSION_SIGNING_KEY, "base64").toString("base64url"),
    );
    forbid(
      "signing key (hex)",
      Buffer.from(h.env.SESSION_SIGNING_KEY, "base64").toString("hex"),
    );
    forbid("PKCE verifier", b64url(createRandom(SEED)(32)));
    forbid("error_description", ERROR_DESCRIPTION_SENTINEL);
    forbid("access token", ACCESS_TOKEN_SENTINEL);

    // Capture what Entra answered so its tokens can be searched for downstream.
    const realFetch = h.deps.fetch;
    h.deps.fetch = async (url, init) => {
      const response = await realFetch(url, init);
      if (String(url).endsWith("/oauth2/v2.0/token")) {
        const body = await response
          .clone()
          .json()
          .catch(() => ({}));
        forbid("id_token", body.id_token);
        forbid("id_token signature", body.id_token?.split(".")[2]);
        forbid("refresh token", body.refresh_token);
      }
      return response;
    };

    const record = async (label, response) => {
      outputs.push({
        label,
        text: snapshot(response, await response.clone().text()),
      });
    };
    const note = (callbackUrl) => {
      const url = new URL(callbackUrl);
      forbid("authorization code", url.searchParams.get("code"));
    };

    // Success.
    {
      const flow = await h.signIn();
      note(flow.callbackUrl);
      await record("begin", flow.begin);
      await record("success", flow.callback);
      await record("success redirect", flow.callback);
      forbid(
        "nonce",
        new URL(flow.begin.headers.get("location")).searchParams.get("nonce"),
      );
      forbid(
        "state",
        new URL(flow.begin.headers.get("location")).searchParams.get("state"),
      );
    }

    // Failures that reach the token endpoint or the id_token rules.
    const failures = [
      ["acct absent", () => (h.mock.state.extraClaims = { acct: undefined })],
      [
        "guest",
        () =>
          (h.mock.state.extraClaims = {
            acct: 1,
            preferred_username: "bob#EXT#@s-fx.com",
          }),
      ],
      [
        "wrong tenant",
        () =>
          (h.mock.state.extraClaims = {
            tid: "99999999-8888-4777-8666-555555555555",
          }),
      ],
      [
        "wrong audience",
        () =>
          (h.mock.state.extraClaims = {
            aud: "ffffffff-ffff-4fff-8fff-ffffffffffff",
          }),
      ],
      ["no nonce", () => (h.mock.state.omitNonce = true)],
      ["invalid client", () => (h.mock.state.tokenMode = "invalid_client")],
      ["unavailable", () => (h.mock.state.tokenMode = "unavailable")],
      ["network", () => (h.mock.state.tokenMode = "network")],
      ["html gateway", () => (h.mock.state.tokenMode = "html")],
      ["no id_token", () => (h.mock.state.tokenMode = "no_id_token")],
    ];
    for (const [label, arrange] of failures) {
      h.mock.state.extraClaims = {};
      h.mock.state.omitNonce = false;
      h.mock.state.tokenMode = "ok";
      arrange();
      const flow = await h.signIn();
      note(flow.callbackUrl);
      await record(`begin (${label})`, flow.begin);
      await record(label, flow.callback);
    }
    h.mock.state.extraClaims = {};
    h.mock.state.tokenMode = "ok";
    h.mock.state.omitNonce = false;

    // Entra reports an error on the redirect (free text sentinel in error_description).
    {
      const begun = await h.auth.beginLogin(h.request("/auth/login"), h.deps);
      const jar = cookieJarAfter(begun);
      const url = h.mock.authorize(begun.headers.get("location"), {
        error: "access_denied",
      });
      await record(
        "idp error",
        await h.auth.completeLogin(
          new Request(url, { headers: { cookie: cookieString(jar) } }),
          h.deps,
        ),
      );
    }
    // Replay.
    {
      const begun = await h.auth.beginLogin(h.request("/auth/login"), h.deps);
      const jar = cookieJarAfter(begun);
      const url = h.mock.authorize(begun.headers.get("location"));
      note(url);
      await h.auth.completeLogin(
        new Request(url, { headers: { cookie: cookieString(jar) } }),
        h.deps,
      );
      await record(
        "replay",
        await h.auth.completeLogin(
          new Request(url, { headers: { cookie: cookieString(jar) } }),
          h.deps,
        ),
      );
    }
    // A store that throws with secret-looking text.
    {
      const leaky = await createAuthHarness({
        seed: SEED,
        env: { ENTRA_CLIENT_SECRET: SECRET },
        mock: { clientSecret: SECRET },
        createSession: () => {
          throw new Error(`INSERT failed for ${SECRET}`);
        },
      });
      const flow = await leaky.signIn();
      await record("store failure", flow.callback);
      outputs.push({
        label: "store failure events",
        text: JSON.stringify(leaky.events),
      });
    }

    // Logout paths.
    {
      const flow = await h.signIn();
      const sid = flow.cookies.get("__Host-hq_session").split(".")[0];
      const csrf = await h.auth.csrfTokenFor(sid, h.config.sessionKey);
      forbid("csrf token", csrf);
      const post = (headers) =>
        h.auth.logout(
          h.request("/auth/logout", {
            method: "POST",
            headers: { cookie: cookieString(flow.cookies), ...headers },
          }),
          h.deps,
        );
      const refused = await post({});
      await record("logout without csrf", refused);
      const accepted = await post({ "X-Novamira-Dashboard-Token": csrf });
      await record("logout", accepted);
    }

    outputs.push({ label: "events", text: JSON.stringify(h.events) });
    outputs.push({
      label: "events (inspect)",
      text: inspect(h.events, { depth: 10, showHidden: true }),
    });
  });

  assert.deepEqual(seen, [], "the auth path must never call console.*");
  assert.ok(outputs.length >= 20, "the battery ran");
  assert.ok(
    forbidden.size >= 10,
    "the battery collected real secrets to look for",
  );

  for (const { label, text } of outputs) {
    for (const [what, value] of forbidden) {
      // A state/nonce legitimately appears in the redirect to Entra that carries it.
      if ((what === "nonce" || what === "state") && label.startsWith("begin"))
        continue;
      // The CSRF token is for the caller; it must not show up outside its own flow.
      assert.ok(!text.includes(value), `${what} leaked into "${label}"`);
    }
  }
});

test("denials from every id_token rule are free of the token and its claim values", async () => {
  const h = await createAuthHarness({
    env: { ENTRA_REQUIRED_ROLES: "HQ.Member" },
  });
  const nonce = "nonce-0123456789abcdefghij";
  const seconds = Math.floor(h.clock.now() / 1000);
  const variants = [
    {},
    { iss: "https://evil.example/leaky-issuer-value" },
    { tid: "99999999-8888-4777-8666-555555555555" },
    { aud: "leaky-audience-value" },
    { ver: "leaky-version-value" },
    { exp: seconds - 7200 },
    { nbf: seconds + 7200 },
    { nonce: "leaky-nonce-value-0123456789" },
    { oid: "leaky-oid-value" },
    { acct: 1 },
    { acct: undefined },
    { idp: "https://leaky.example/idp" },
    { preferred_username: "leaky.user#EXT#@evil.example" },
    { preferred_username: "leaky.user@evil.example" },
    { roles: ["leaky-role"] },
  ];
  for (const claims of variants) {
    const token = await h.mock.mintIdToken({ ...claims }, { nonce });
    let caught;
    try {
      await h.auth.validateIdToken(token, {
        config: h.config,
        jwks: h.jwks,
        nonce,
        now: h.clock.now(),
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof h.auth.AuthDenied, JSON.stringify(claims));
    const surfaces = [
      caught.message,
      caught.stack,
      JSON.stringify(caught),
      inspect(caught, { depth: 10, showHidden: true }),
    ];
    const secrets = [
      token,
      ...token.split("."),
      nonce,
      ...Object.values(claims).filter(
        (v) => typeof v === "string" && v.length > 8,
      ),
      "alice@s-fx.com",
      "Alice Example",
    ];
    for (const text of surfaces) {
      for (const secret of secrets) {
        assert.ok(
          !text.includes(secret),
          `a value leaked: ${secret.slice(0, 12)}`,
        );
      }
    }
  }
  // A malformed token's value is not echoed either.
  for (const garbage of [
    "x.y.z",
    "not-a-token",
    `${"a".repeat(30)}.${"b".repeat(30)}.${"c".repeat(30)}`,
  ]) {
    let caught;
    try {
      await h.auth.validateIdToken(garbage, {
        config: h.config,
        jwks: h.jwks,
        nonce,
        now: h.clock.now(),
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof h.auth.AuthDenied);
    assert.ok(!`${caught.message}${caught.stack}`.includes(garbage));
  }
});

test("the configuration error never contains a configured value", async () => {
  const { parseAuthConfig } = await import("../dist/cloudflare/auth/index.js");
  const values = [
    "SENTINEL-origin-value",
    "SENTINEL-tenant-value",
    "SENTINEL-client-value",
    "SENTINEL-domains",
    "SENTINEL-roles",
    "SENTINEL-admins",
    "SENTINEL-flag",
  ];
  try {
    parseAuthConfig({
      PUBLIC_ORIGIN: values[0],
      ENTRA_TENANT_ID: values[1],
      ENTRA_CLIENT_ID: values[2],
      ALLOWED_UPN_DOMAINS: values[3],
      ENTRA_REQUIRED_ROLES: `${values[4]}!`,
      ADMIN_OIDS: values[5],
      ENTRA_REQUIRE_ACCT: values[6],
      ENTRA_CLIENT_SECRET: ` ${SECRET}`,
      SESSION_SIGNING_KEY: "c2VjcmV0LXNlbnRpbmVs",
    });
    assert.fail("expected a throw");
  } catch (error) {
    assert.equal(error.name, "AuthConfigError");
    const text = `${error.message}\n${error.stack}\n${inspect(error, { depth: 5 })}`;
    for (const value of [...values, SECRET, "c2VjcmV0LXNlbnRpbmVs"]) {
      assert.ok(!text.includes(value), `${value} leaked into the config error`);
    }
  }
});
