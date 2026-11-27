// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The "nothing secret ever leaves" contract of the MCP OAuth server and the
 * /mcp handler: across a success and a spread of failures, no response, log
 * event, console call, KV value or Durable Object request may contain
 *
 * - the Entra client secret or the signing key;
 * - an Entra ID token, access token, refresh token, authorization code, PKCE
 *   verifier or Entra's free-text error description;
 * - the Entra `state` or `nonce` (except in the one redirect to Microsoft that
 *   must carry them);
 * - a library access or refresh token (except in the token endpoint's own
 *   answer), the library's authorization code (except in the redirect that
 *   delivers it), the client's PKCE verifier, the consent handle (except in
 *   the consent page), or a confirmation id (except in the plan tool's result).
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  ERROR_DESCRIPTION_SENTINEL,
  ACCESS_TOKEN_SENTINEL,
  CLIENT_SECRET,
  SESSION_SIGNING_KEY,
} from "./helpers/mock-entra.mjs";
import {
  ORIGIN,
  authorize,
  authorizeUrl,
  consentHandle,
  createBrowser,
  createHarness,
  exchangeCode,
  mcpCall,
  pkce,
  refreshToken,
  revokeToken,
  signInAndExchange,
} from "./cloudflare-mcp-support.mjs";

const PLAN_CONFIRMATION = "push-confirmation-secret-0123456789abcdefghijklmno";

function snapshot(request, response, body) {
  return `${response.status}\n${[...response.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n${body}`;
}

async function withConsoleSpy(fn) {
  const names = ["log", "info", "warn", "error", "debug", "trace", "dir"];
  const originals = Object.fromEntries(
    names.map((name) => [name, console[name]]),
  );
  const seen = [];
  for (const name of names)
    console[name] = (...args) => seen.push(args.map(String).join(" "));
  try {
    return { result: await fn(), seen };
  } finally {
    for (const name of names) console[name] = originals[name];
  }
}

test("no secret, code, token or free text appears in any output of any flow", async (t) => {
  const outputs = []; // { route, text }
  const entra = new Map(); // label -> value, forbidden everywhere
  const forbid = (label, value) => {
    if (typeof value === "string" && value.length >= 8) entra.set(label, value);
  };

  const { seen: consoleOutput } = await withConsoleSpy(async () => {
    let harness;
    harness = await createHarness(t, {
      entraTransform: async (response) => {
        const body = await response
          .clone()
          .json()
          .catch(() => ({}));
        forbid(`entra id_token ${String(entra.size)}`, body.id_token);
        forbid(
          `entra id_token signature ${String(entra.size)}`,
          body.id_token?.split(".")[2],
        );
        forbid(`entra refresh ${String(entra.size)}`, body.refresh_token);
        return response;
      },
    });
    const original = harness.fetch;
    harness.fetch = async (request) => {
      const clone = request.clone();
      const response = await original(request);
      outputs.push({
        route: `${clone.method} ${new URL(clone.url).pathname}`,
        text: snapshot(clone, response.clone(), await response.clone().text()),
      });
      return response;
    };

    // Plan results legitimately carry the confirmation id.
    const planned = [];

    // ---- success: consent, upstream, callback, token, /mcp, refresh, revoke ----
    const browser = createBrowser(harness);
    const flow = await authorize(harness, browser, {
      scope: "hq:read hq:push",
      tick: ["hq:read", "hq:push"],
    });
    const upstream = new URL(flow.location);
    const entraState = upstream.searchParams.get("state");
    const entraNonce = upstream.searchParams.get("nonce");
    const handle = consentHandle(flow.consentHtml);
    const token = await exchangeCode(harness, {
      code: flow.code,
      verifier: flow.pkce.verifier,
    });
    const tokens = token.json;
    const plan = await mcpCall(harness, tokens.access_token, "tools/call", {
      name: "hosting_environment_push_plan",
      arguments: { route: "Publish" },
    });
    planned.push(plan.text);
    await mcpCall(harness, tokens.access_token, "tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    });
    await mcpCall(harness, tokens.access_token, "tools/call", {
      name: "hosting_environment_push_apply",
      arguments: { confirmationId: 12345 },
    });
    const refreshed = await refreshToken(harness, tokens.refresh_token);
    await revokeToken(harness, refreshed.json.refresh_token, "refresh_token");

    // ---- failures ----
    // Membership denials, Entra failures, cancellation, replay, CSRF, bad redirect.
    for (const claims of [
      { acct: 1 },
      { acct: undefined },
      { preferred_username: "x@evil.example.com" },
    ]) {
      harness.mock.state.extraClaims = claims;
      await authorize(harness, createBrowser(harness), {});
    }
    harness.mock.state.extraClaims = {};
    for (const mode of ["unavailable", "invalid_client"]) {
      harness.mock.state.tokenMode = mode;
      await authorize(harness, createBrowser(harness), {});
    }
    harness.mock.state.tokenMode = "ok";
    {
      const cancelled = createBrowser(harness);
      const pair = await pkce();
      const page = await cancelled.get(
        authorizeUrl({ challenge: pair.challenge }),
      );
      const posted = await cancelled.post(`${ORIGIN}/authorize`, {
        handle: consentHandle(await page.text()),
        decision: "approve",
        scope: "hq:read",
      });
      await cancelled.get(
        harness.mock.authorize(posted.headers.get("location"), {
          error: "access_denied",
        }),
      );
    }
    const second = await signInAndExchange(harness, {});
    await exchangeCode(harness, {
      code: second.flow.code,
      verifier: second.flow.pkce.verifier,
    }); // replay
    await createBrowser(harness).post(`${ORIGIN}/authorize`, {
      handle,
      decision: "approve",
      scope: "hq:read",
    }); // stolen handle
    await createBrowser(harness).get(
      authorizeUrl({
        redirectUri: "https://evil.example.com/cb",
        challenge: "x".repeat(43),
      }),
    );
    await harness.fetch(
      new Request(
        `https://evil.example.com/.well-known/oauth-authorization-server`,
      ),
    );
    await harness.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.access_token}`,
          origin: "https://evil.example.com",
        },
        body: "{}",
      }),
    );

    // Refresh failures and the kill switch.
    const third = await signInAndExchange(harness, {});
    harness.mock.state.refreshMode = "unavailable";
    await refreshToken(harness, third.tokens.refresh_token);
    harness.mock.state.refreshMode = "invalid_grant";
    await refreshToken(harness, third.tokens.refresh_token);
    harness.mock.state.refreshMode = "ok";
    const fourth = await signInAndExchange(harness, {});
    await harness.workspace.killPrincipal({
      principalKey: harness.actorKeyFor(),
      by: "system",
    });
    await mcpCall(harness, fourth.tokens.access_token, "tools/call", {
      name: "hosting_profiles_list",
      arguments: {},
    });

    // Scope failure and malformed / oversize /mcp traffic.
    const readOnly = await signInAndExchange(harness, {});
    await harness.workspace.enablePrincipal({
      principalKey: harness.actorKeyFor(),
      by: "system",
    });
    const fifth = await signInAndExchange(harness, {});
    await mcpCall(harness, fifth.tokens.access_token, "tools/call", {
      name: "hosting_environment_push_apply",
      arguments: { confirmationId: PLAN_CONFIRMATION },
    });
    await harness.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fifth.tokens.access_token}`,
          "content-type": "application/json",
        },
        body: "{ not json",
      }),
    );
    await harness.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fifth.tokens.access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ pad: "x".repeat(200_000) }),
      }),
    );
    void readOnly;

    // ---- the registry of forbidden values ----
    forbid("client secret", CLIENT_SECRET);
    forbid("signing key (base64)", SESSION_SIGNING_KEY);
    forbid(
      "signing key (base64url)",
      Buffer.from(SESSION_SIGNING_KEY, "base64").toString("base64url"),
    );
    forbid(
      "signing key (hex)",
      Buffer.from(SESSION_SIGNING_KEY, "base64").toString("hex"),
    );
    forbid("entra error_description", ERROR_DESCRIPTION_SENTINEL);
    forbid("entra access token", ACCESS_TOKEN_SENTINEL);
    for (const [index, call] of harness.mock.calls.entries()) {
      const form = new URLSearchParams(call.body);
      forbid(`entra code ${String(index)}`, form.get("code"));
      forbid(`entra verifier ${String(index)}`, form.get("code_verifier"));
      forbid(`entra refresh in ${String(index)}`, form.get("refresh_token"));
    }

    // Values forbidden everywhere except the one place they must travel.
    const scoped = [
      ["entra state", entraState, "POST /authorize"],
      ["entra nonce", entraNonce, "POST /authorize"],
      ["consent handle", handle, "GET /authorize"],
      ["library access token", tokens.access_token, "POST /oauth/token"],
      ["library refresh token", tokens.refresh_token, "POST /oauth/token"],
      [
        "library refresh token (rotated)",
        refreshed.json.refresh_token,
        "POST /oauth/token",
      ],
      [
        "library access token (rotated)",
        refreshed.json.access_token,
        "POST /oauth/token",
      ],
      ["client pkce verifier", flow.pkce.verifier, "never"],
      ["client second pkce verifier", second.flow.pkce.verifier, "never"],
      ["library authorization code", flow.code, "GET /oauth/entra/callback"],
      ["confirmation id", PLAN_CONFIRMATION, "POST /mcp"],
    ];

    for (const [label, value] of entra) {
      for (const output of outputs) {
        assert.ok(
          !output.text.includes(value),
          `${label} leaked in the response of ${output.route}`,
        );
      }
      assert.ok(
        !JSON.stringify(harness.events).includes(value),
        `${label} leaked in an event`,
      );
      assert.ok(
        !harness.kv.dump().includes(value),
        `${label} is stored in plaintext in KV`,
      );
    }
    for (const [label, value, allowedRoute] of scoped) {
      for (const output of outputs) {
        if (output.route.startsWith(allowedRoute)) continue;
        assert.ok(
          !output.text.includes(value),
          `${label} leaked in the response of ${output.route}`,
        );
      }
      assert.ok(
        !JSON.stringify(harness.events).includes(value),
        `${label} leaked in an event`,
      );
      const forwarded = JSON.stringify(
        harness.seen.map((entry) => [...entry.headers]),
      );
      assert.ok(
        !forwarded.includes(value),
        `${label} reached the Durable Object in a header`,
      );
      if (
        label.startsWith("library") ||
        label.includes("pkce") ||
        label.includes("state") ||
        label.includes("nonce")
      ) {
        assert.ok(
          !harness.kv.dump().includes(value),
          `${label} is stored in plaintext in KV`,
        );
      }
    }
    // The confirmation id only ever appears in the plan result, never in an error or event.
    assert.ok(planned[0].includes(PLAN_CONFIRMATION));
    assert.ok(!JSON.stringify(harness.events).includes("confirmation"));
    return undefined;
  });

  for (const line of consoleOutput) {
    for (const [label, value] of entra) {
      assert.ok(!line.includes(value), `${label} reached the console`);
    }
  }
  assert.deepEqual(
    consoleOutput.filter((line) =>
      /secret|token|refresh|verifier|SENTINEL/iu.test(line),
    ),
    [],
  );
});

test("events and errors carry only closed-set, non-secret fields", async (t) => {
  const harness = await createHarness(t);
  await signInAndExchange(harness, {});
  harness.mock.state.extraClaims = { acct: 1 };
  await authorize(harness, createBrowser(harness), {});
  const allowedKeys = new Set([
    "type",
    "clientId",
    "scopes",
    "principalKey",
    "grantId",
    "reason",
    "cause",
    "code",
    "diagnostics",
    "errorName",
    "route",
    "status",
    "category",
    "failures",
    "grantsRevoked",
  ]);
  for (const event of harness.events) {
    for (const key of Object.keys(event)) {
      assert.ok(
        allowedKeys.has(key),
        `unexpected event field ${key} on ${event.type}`,
      );
    }
    for (const value of Object.values(event)) {
      assert.notEqual(typeof value, "function");
      assert.ok(!(value instanceof Error), "an Error object in an event");
    }
  }
});
