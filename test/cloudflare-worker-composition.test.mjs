// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The seams the OAuth / MCP composition builds on (the guards in front of the
 * library, the signed Workspace request for `/mcp`), and the invariant that no
 * failure answer echoes a credential or an internal header.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  csrfTokenFor,
  verifyActorHeaders,
} from "../dist/cloudflare/auth/index.js";
import { SECURITY_HEADERS } from "../dist/cloudflare/http/guards.js";
import { createWorkerHandler } from "../dist/cloudflare/worker/pipeline.js";
import {
  PUBLIC_ORIGIN,
  SESSION_COOKIE,
  createWorld,
  sidOfCookie,
} from "./cloudflare-worker-support.mjs";
import { cookieString } from "./helpers/mock-entra.mjs";

const OID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("the handler exposes the guards and a signed Workspace request for the MCP composition", async () => {
  const world = await createWorld();
  const handler = createWorkerHandler({
    workspace: () => world.stub,
    assets: () => world.assets,
    fetch: world.mock.fetch,
    now: world.clock.now,
  });
  const env = world.env;

  // The guards, in front of the library: pass, 421 and the security headers.
  assert.equal(handler.guard(new Request(`${PUBLIC_ORIGIN}/mcp`), env), null);
  assert.equal(
    handler.guard(
      new Request(`${PUBLIC_ORIGIN}/oauth/token`, { method: "POST" }),
      env,
    ),
    null,
  );
  const hostile = handler.guard(new Request("https://evil.example/mcp"), env);
  assert.equal(hostile.status, 421);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    assert.equal(hostile.headers.get(name), value, name);
  }
  const crossSite = handler.guard(
    new Request(`${PUBLIC_ORIGIN}/authorize`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    }),
    env,
  );
  assert.equal(
    crossSite.status,
    403,
    "Origin / Fetch-Site apply to /authorize",
  );

  // The signed request for an authenticated MCP call.
  const tid = world.config.tenantId;
  await world.stub.registerGrant({
    identity: { tid, oid: OID },
    grantId: "g1",
    clientId: "client-1",
    scopes: ["hq:read"],
    createdAt: world.clock.now(),
  });
  const original = new Request(`${PUBLIC_ORIGIN}/mcp`, {
    method: "POST",
    body: '{"jsonrpc":"2.0"}',
    headers: {
      cookie: "__Host-hq_session=x",
      authorization: "Bearer library-token",
      "x-hq-actor": "forged",
      "content-type": "application/json",
    },
  });
  const signed = await handler.workspaceRequest(original, env, {
    channel: "mcp",
    oid: OID,
    tid,
    clientId: "client-1",
    grantId: "g1",
    scopes: ["hq:read"],
  });
  assert.equal(signed.headers.get("cookie"), null);
  assert.equal(signed.headers.get("authorization"), null);
  assert.notEqual(signed.headers.get("x-hq-actor"), "forged");
  assert.equal(signed.headers.get("content-type"), "application/json");
  const verified = await verifyActorHeaders(
    signed.headers,
    world.config.sessionKey,
    world.clock.now(),
  );
  assert.equal(verified.ok, true);
  assert.equal(verified.actor.channel, "mcp");

  const answer = await world.stub.fetch(signed);
  assert.equal(answer.status, 200);
  assert.equal(world.app.mcpCalls.length, 1);
  assert.equal(world.app.mcpCalls[0].context.actor.channel, "mcp");
  assert.equal(world.app.mcpCalls[0].headers["x-hq-actor"], undefined);

  // A broken configuration: the guard answers the generic 503, nothing is signed.
  const broken = { ...env, ENTRA_TENANT_ID: "nope" };
  const failing = createWorkerHandler({
    workspace: () => world.stub,
    assets: () => world.assets,
  });
  assert.equal(
    failing.guard(new Request(`${PUBLIC_ORIGIN}/mcp`), broken).status,
    503,
  );
  await assert.rejects(
    failing.workspaceRequest(original, broken, { channel: "mcp" }),
    /configuration_invalid/u,
  );
});

test("no failure answer echoes the session cookie, its id, the CSRF token or an internal header", async () => {
  const world = await createWorld();
  const cookies = await world.signedInCookies();
  const cookieValue = cookies.get(SESSION_COOKIE);
  const sid = sidOfCookie(cookieValue);
  const csrf = await csrfTokenFor(sid, world.config.sessionKey);
  const secrets = [cookieValue, sid, csrf, cookieValue.split(".")[1]];
  const jar = { cookie: cookieString(cookies) };
  const bundle = [];

  // Failures the Worker itself produces, with the credentials in the request.
  bundle.push(
    await world.pipeline(
      world.xhr("/_dashboard/x", { method: "POST", headers: jar }),
    ),
  );
  bundle.push(
    await world.pipeline(world.xhr("/assets/nope", { headers: jar })),
  );
  bundle.push(
    await world.pipeline(
      world.xhr("/assets/app.css", {
        method: "POST",
        headers: { ...jar, "x-novamira-dashboard-token": csrf },
      }),
    ),
  );
  bundle.push(
    await world.pipeline(
      new Request("https://evil.example/", { headers: jar }),
    ),
  );
  bundle.push(
    await world.pipeline(
      world.xhr("/_dashboard/y", {
        headers: { ...jar, origin: "https://evil.example" },
      }),
    ),
  );
  // And the Workspace's refusals, seen through the Worker.
  world.workspace.stores.runtime.principals.disable(
    `${world.config.tenantId}:${OID}`,
  );
  bundle.push(await world.pipeline(world.nav("/providers", { cookies })));
  bundle.push(
    await world.pipeline(world.xhr("/_dashboard/sites", { headers: jar })),
  );
  world.stub.fetch = () => Promise.reject(new Error(`boom ${cookieValue}`));
  bundle.push(
    await world.pipeline(world.xhr("/_dashboard/sites", { headers: jar })),
  );

  for (const response of bundle) {
    const text = await response.text();
    const headers = [...response.headers]
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n");
    for (const secret of secrets) {
      assert.ok(
        !text.includes(secret),
        `a body echoed ${secret.slice(0, 8)}...`,
      );
      assert.ok(
        !headers.includes(secret),
        `a header echoed ${secret.slice(0, 8)}...`,
      );
    }
    assert.ok(!/x-hq-/iu.test(headers), "an internal header escaped");
    assert.ok(
      !/\bat \S+\(.*:\d+:\d+\)|node:internal|\.js:\d+/u.test(text),
      "a stack trace escaped",
    );
  }
  assert.ok(!JSON.stringify(world.logs).includes(cookieValue));
  assert.ok(!JSON.stringify(world.logs).includes(csrf));
});
