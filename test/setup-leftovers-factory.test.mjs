// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The production chain for cleanup: the real hosting factory (egress policy,
 * secret-safe wrapper) around the real adapters, then the cleanup runner's
 * default executors behind `guardCleanupClient`. A cleanup that works on a
 * hand-made client proves nothing about this chain: a spread of a client
 * instance once dropped these methods in this very suite.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultCleanupExecutors,
  isSetupCleanupClient,
} from "../dist/cloudflare/jobs/runners/cleanup.js";
import { guardCleanupClient } from "../dist/cloudflare/jobs/guarded-client.js";
import { storedCredential } from "../dist/config/schema.js";
import { SecretValue } from "../dist/credentials/neutral.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import { PROVIDER_REGISTRY } from "../dist/hosting/providers/index.js";
import { createCpanelClientWith } from "../dist/hosting/providers/cpanel.js";
import { createWhmClientWith } from "../dist/hosting/providers/whm.js";
import {
  CleanupNotAutomaticError,
  MANUAL_CLEANUP_RETRY_MS,
} from "../dist/hosting/setup-run.js";
import {
  RUN_ID,
  memoryAccount,
  slugFor,
  whmServer,
} from "./helpers/setup-leftovers-fixtures.mjs";

const sleep = async () => undefined;
const CPANEL_BASE = "https://cpanel.example.test:2083";
const WHM_BASE = "https://whm.example.test:2087";

function factory(provider, registry, fetch, extra = {}) {
  return createHostingClientFactory({
    store: {
      requireHostingProfile: async (name) => ({
        name,
        profile: {
          provider,
          credential: storedCredential("a".repeat(64)),
          companyId: provider === "whm" ? "root" : "wptest",
          ...extra,
        },
      }),
    },
    registry,
    resolver: {
      resolve: async () =>
        new SecretValue("fake-token-value", "stored", "stored:fake"),
    },
    http: { fetch },
  });
}

/** Routes keyed `METHOD /path` (cPanel) or `METHOD origin/path` (WHM). */
function router(routes, withOrigin) {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const key = `${init.method ?? "GET"} ${withOrigin ? url.origin : ""}${url.pathname}`;
    const handler = routes[key];
    const [status, body, type] = handler
      ? await handler(url, init)
      : [404, { error: "unexpected", key }];
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      {
        status,
        headers: { "content-type": type ?? "application/json" },
      },
    );
  };
}

const executorInput = (
  client,
  kind,
  obligation = {},
  envId = "wptest:wp.example.test",
) => ({
  obligation: { id: "o", jobId: RUN_ID, kind, ...obligation },
  payload: {
    runId: RUN_ID,
    envId,
    profile: "p",
    kind,
  },
  client,
  signal: new AbortController().signal,
});

test("the factory's clients expose the cleanup and inspection hooks for exactly the three provider-API setups", async () => {
  const hooks = {};
  for (const [provider, apiBaseUrl] of [
    ["hostinger", undefined],
    ["cpanel", CPANEL_BASE],
    ["whm", WHM_BASE],
    ["kinsta", undefined],
    ["plesk", "https://plesk.example.test:8443"],
    ["cloudways", undefined],
  ]) {
    const client = await factory(
      provider,
      PROVIDER_REGISTRY,
      async () => new Response("{}"),
      apiBaseUrl === undefined ? {} : { apiBaseUrl },
    ).clientFromProfile("p");
    hooks[provider] = [
      isSetupCleanupClient(client),
      typeof client.inspectNovamira === "function",
    ];
  }
  assert.deepEqual(hooks, {
    hostinger: [true, true],
    cpanel: [true, true],
    whm: [true, true],
    kinsta: [false, false],
    plesk: [false, false],
    cloudways: [false, false],
  });
});

test("cPanel: the default executor removes a run's installer through the factory chain, behind the guard", async () => {
  const account = memoryAccount();
  account.seed(RUN_ID, { "novamira.zip": "zip" });
  const client = await factory(
    "cpanel",
    { cpanel: (context) => createCpanelClientWith(context, { sleep }) },
    router(account.routes, false),
    { apiBaseUrl: CPANEL_BASE },
  ).clientFromProfile("p");
  const announced = [];
  const guarded = guardCleanupClient(
    client,
    { runId: RUN_ID, kind: "cpanel-installer" },
    (kind) => announced.push(kind.step),
  );
  await defaultCleanupExecutors["cpanel-installer"](
    executorInput(
      guarded,
      "cpanel-installer",
      { provider: "cpanel" },
      "domain:wp.example.test",
    ),
  );
  assert.deepEqual(announced, ["cleanup:cpanel-installer"]);
  assert.deepEqual(account.leftovers(), []);
  assert.equal(
    account.deleted.every((path) => path.includes(slugFor())),
    true,
  );
});

test("cPanel: a cleanup that cannot be verified rejects through the chain and removes nothing else", async () => {
  const account = memoryAccount({ deleteFails: /novamira-hq-setup/ });
  account.seed(RUN_ID);
  const client = await factory(
    "cpanel",
    { cpanel: (context) => createCpanelClientWith(context, { sleep }) },
    router(account.routes, false),
    { apiBaseUrl: CPANEL_BASE },
  ).clientFromProfile("p");
  const guarded = guardCleanupClient(
    client,
    { runId: RUN_ID, kind: "cpanel-installer" },
    () => undefined,
  );
  await assert.rejects(
    defaultCleanupExecutors["cpanel-installer"](
      executorInput(guarded, "cpanel-installer", {}, "domain:wp.example.test"),
    ),
    /still on the site/,
  );
  assert.ok(account.leftovers().length > 0);
});

test("WHM: the session cleanup reaches the operator path with its retry delay intact, and never touches the server", async () => {
  const server = whmServer();
  const calls = [];
  const fetch = router(server.routes, true);
  const client = await factory(
    "whm",
    { whm: (context) => createWhmClientWith(context, { sleep }) },
    async (input, init) => {
      calls.push(String(input));
      return fetch(input, init);
    },
    { apiBaseUrl: WHM_BASE },
  ).clientFromProfile("p");
  const guarded = guardCleanupClient(
    client,
    { runId: RUN_ID, kind: "whm-session" },
    () => undefined,
  );
  const error = await defaultCleanupExecutors["whm-session"](
    executorInput(guarded, "whm-session"),
  ).catch((caught) => caught);
  assert.ok(error instanceof CleanupNotAutomaticError);
  assert.equal(error.retryAfterMs, MANUAL_CLEANUP_RETRY_MS);
  assert.equal(JSON.stringify(error).includes("COOKIE"), false);
  assert.equal(calls.length, 0, "nothing was asked of the server");
});

test("WHM: the installer a run left on an account is removed through the factory chain", async () => {
  const server = whmServer();
  server.account.seed(RUN_ID);
  const client = await factory(
    "whm",
    { whm: (context) => createWhmClientWith(context, { sleep }) },
    router(server.routes, true),
    { apiBaseUrl: WHM_BASE },
  ).clientFromProfile("p");
  const guarded = guardCleanupClient(
    client,
    { runId: RUN_ID, kind: "cpanel-installer" },
    () => undefined,
  );
  await defaultCleanupExecutors["cpanel-installer"](
    executorInput(guarded, "cpanel-installer"),
  );
  assert.deepEqual(server.account.leftovers(), []);
  assert.equal(server.session.logins, 0);
});
