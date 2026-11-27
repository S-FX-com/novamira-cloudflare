// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Synthetic operation ids (cPanel, WHM, Plesk) across alarm ticks.
 *
 * These providers finish an action synchronously and mint an id of HQ's own; a
 * later tick builds a NEW client, so the only thing that can answer
 * `operationStatus(id)` is the durable receipt. Proven here with the real
 * factory, the real adapters and the real `operation_receipts` table on
 * node:sqlite: a rebuilt client reports the completion; an unknown, expired,
 * foreign or forged receipt is `inconclusive`, never `completed`, and a job
 * that depends on one keeps observing instead of succeeding.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createDoReceiptStore } from "../dist/cloudflare/do/receipt-store.js";
import { storedCredential } from "../dist/config/schema.js";
import { SecretValue } from "../dist/credentials/neutral.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import { CompletedActions } from "../dist/hosting/operation-receipts.js";
import { observeOperation } from "../dist/hosting/operations.js";
import { createCpanelClientWith } from "../dist/hosting/providers/cpanel.js";
import { world } from "./cloudflare-runtime-harness.mjs";
import {
  DOMAINS_DATA,
  NO_TOOLKIT,
  VERSION_PHP,
  ok,
} from "./helpers/cpanel-fixture.mjs";
import {
  human,
  jobsWorld,
  makeClock,
  makeProvider,
  ROUTE,
} from "./cloudflare-jobs-harness.mjs";

const ENV = "domain:wp.example.test";
const BACKUP_FILE = "backup-11.27.2026_12-00-00_wptest.tar.gz";
const BASE = "https://cpanel.example.test:2083";

/** The cPanel account: a backup that appears and stabilises over three listings. */
function cpanelFetch() {
  let listing = 0;
  const routes = {
    ...NO_TOOLKIT,
    "GET /execute/DomainInfo/domains_data": () => ok(DOMAINS_DATA),
    "GET /execute/Fileman/get_file_content": () => ok({ content: VERSION_PHP }),
    "POST /execute/Backup/fullbackup_to_homedir": () => ok({ pid: "83248" }),
    "GET /execute/Fileman/list_files": (url) => {
      if (url.searchParams.get("dir") !== "")
        return ok([{ file: "wp-config.php", type: "file" }]);
      listing += 1;
      return ok(
        listing === 1
          ? []
          : [
              {
                file: BACKUP_FILE,
                type: "file",
                size: listing === 2 ? "10" : "20",
                mtime: 1,
              },
            ],
      );
    },
  };
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push(`${init.method ?? "GET"} ${url.pathname}`);
    const handler = routes[`${init.method ?? "GET"} ${url.pathname}`];
    const [status, body] = handler
      ? await handler(url, init)
      : [404, { error: "unexpected" }];
    return Response.json(body, { status });
  };
  return { fetch, calls };
}

/** A fresh factory: no token cache, no client, nothing shared but the receipts. */
function newFactory(receipts, fetch) {
  return createHostingClientFactory({
    store: {
      requireHostingProfile: async (name) => ({
        name,
        profile: {
          provider: "cpanel",
          credential: storedCredential("a".repeat(64)),
          companyId: "wptest",
          apiBaseUrl: BASE,
        },
      }),
    },
    registry: {
      cpanel: (context) =>
        createCpanelClientWith(context, { sleep: async () => undefined }),
    },
    resolver: {
      resolve: async () =>
        new SecretValue("fake-cpanel-token", "stored", "stored:fake"),
    },
    http: { fetch },
    receipts,
  });
}

/* -------------------------------------------------------------------------- */
/* The rebuilt client                                                          */
/* -------------------------------------------------------------------------- */

test("a status read by a REBUILT client in a later tick reports the completion (new factory, same durable table)", async () => {
  const runtime = world();
  const receipts = createDoReceiptStore(runtime.receipts);
  const { fetch } = cpanelFetch();

  // Tick 1: dispatch with the first client.
  const first = await newFactory(receipts, fetch).clientFromProfile("shared");
  const result = await first.action({ kind: "create-backup", envId: ENV });
  assert.equal(result.action, "backups.create");
  assert.match(result.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(
    runtime.receipts.get("shared", result.operationId)?.provider,
    "cpanel",
    "the receipt is in the table before the id was handed back",
  );

  // Tick 2, much later: a brand new factory and client.
  runtime.now.advance(3 * 60 * 60_000);
  const second = await newFactory(receipts, fetch).clientFromProfile("shared");
  assert.notEqual(second, first);
  const status = await second.operationStatus(result.operationId);
  assert.equal(status.done, true);
  assert.equal(status.failed, false);
  const observed = await observeOperation(second, result.operationId);
  assert.equal(observed.state, "completed");
});

test("the same id means nothing to another profile's client", async () => {
  const runtime = world();
  const receipts = createDoReceiptStore(runtime.receipts);
  const { fetch } = cpanelFetch();
  const first = await newFactory(receipts, fetch).clientFromProfile("shared");
  const { operationId } = await first.action({
    kind: "create-backup",
    envId: ENV,
  });
  const other = await newFactory(receipts, fetch).clientFromProfile("other");
  const observed = await observeOperation(other, operationId);
  assert.deepEqual(observed, {
    state: "inconclusive",
    reason: "unknown_state",
  });
});

/* -------------------------------------------------------------------------- */
/* Unknown, expired, foreign, forged                                           */
/* -------------------------------------------------------------------------- */

const completed = (provider, operationId, extra = {}) => ({
  provider,
  operationId,
  status: 200,
  done: true,
  failed: false,
  raw: { completed: true },
  ...extra,
});

test("an unknown id is inconclusive, never completed and never failed", async () => {
  const runtime = world();
  const actions = new CompletedActions("plesk", {
    profile: "p",
    receipts: createDoReceiptStore(runtime.receipts),
  });
  const client = {
    provider: "plesk",
    operationStatus: (id) => actions.status(id),
  };
  for (const id of ["never-minted", "", "0".repeat(36), "x".repeat(600)]) {
    const observed = await observeOperation(client, id).catch((error) => error);
    assert.deepEqual(
      observed,
      { state: "inconclusive", reason: "unknown_state" },
      JSON.stringify(id.slice(0, 12)),
    );
  }
});

test("an expired receipt is inconclusive", async () => {
  const runtime = world({ stores: { allowShortReceiptTtl: true } });
  const receipts = createDoReceiptStore(runtime.receipts, { ttlMs: 1000 });
  const writer = new CompletedActions("whm", { profile: "p", receipts });
  const { operationId } = await writer.record("backups.create", {
    backup_id: "b",
  });
  const reader = new CompletedActions("whm", { profile: "p", receipts });
  const client = {
    provider: "whm",
    operationStatus: (id) => reader.status(id),
  };
  assert.equal(
    (await observeOperation(client, operationId)).state,
    "completed",
  );
  runtime.now.advance(5000);
  assert.deepEqual(await observeOperation(client, operationId), {
    state: "inconclusive",
    reason: "unknown_state",
  });
});

test("a foreign or forged receipt is inconclusive: only exactly what the adapter wrote counts", async () => {
  const runtime = world();
  const receipts = createDoReceiptStore(runtime.receipts);
  const put = (operationId, provider, receipt) =>
    runtime.receipts.put({ profile: "p", operationId, provider, receipt });
  const forged = {
    "other-provider": completed("cpanel", "id-1"),
    "other-id": completed("plesk", "someone-else"),
    "extra-raw-key": completed("plesk", "id-3", {
      raw: { completed: true, more: 1 },
    }),
    "not-done": completed("plesk", "id-4", { done: false }),
    failed: completed("plesk", "id-5", { failed: true }),
    "wrong-status": completed("plesk", "id-6", { status: 500 }),
    "raw-not-completed": completed("plesk", "id-7", {
      raw: { completed: false },
    }),
    "no-raw": {
      provider: "plesk",
      operationId: "id-8",
      status: 200,
      done: true,
      failed: false,
    },
    "a string": "completed",
    "an array": [completed("plesk", "id-10")],
    null: null,
  };
  let n = 0;
  for (const [label, receipt] of Object.entries(forged)) {
    n += 1;
    const id = label === "other-id" ? "id-2" : `id-${String(n)}`;
    put(id, "plesk", receipt);
    const actions = new CompletedActions("plesk", { profile: "p", receipts });
    const client = {
      provider: "plesk",
      operationStatus: (x) => actions.status(x),
    };
    const observed = await observeOperation(client, id);
    assert.deepEqual(
      observed,
      { state: "inconclusive", reason: "unknown_state" },
      label,
    );
  }
  // And the genuine article still works beside them.
  put("genuine", "plesk", completed("plesk", "genuine"));
  const actions = new CompletedActions("plesk", { profile: "p", receipts });
  const status = await actions.status("genuine");
  assert.equal(status.done, true);
});

test("a receipt store that cannot be read is a failure to check, not an outcome", async () => {
  const actions = new CompletedActions("plesk", {
    profile: "p",
    receipts: {
      put: () => undefined,
      get: () => {
        throw new Error("sqlite is unavailable");
      },
    },
  });
  const client = {
    provider: "plesk",
    operationStatus: (id) => actions.status(id),
  };
  await assert.rejects(observeOperation(client, "anything"), {
    code: "config_error",
  });
});

/* -------------------------------------------------------------------------- */
/* A job across ticks                                                          */
/* -------------------------------------------------------------------------- */

const ALICE = human("alice");

/**
 * A Plesk-like adapter: a push finishes synchronously and mints an id whose
 * receipt goes to the durable table. Every `client()` call is a REBUILT adapter
 * (new `CompletedActions`, nothing in memory); the first one cannot read its
 * own status (the immediate read after the dispatch fails), so the job has to
 * be finished by a later tick's rebuilt client.
 */
function pleskLike(receipts, options = {}) {
  const base = makeProvider({ provider: "plesk" });
  let built = 0;
  const provider = {
    ...base,
    built: () => built,
    client() {
      built += 1;
      // The client that dispatched is the one that cannot read its own receipt.
      let dispatched = false;
      const actions = new CompletedActions("plesk", {
        profile: "main",
        receipts,
      });
      const real = base.client();
      return {
        ...real,
        provider: "plesk",
        action: async (request) => {
          base.requests.push(request);
          if (request.kind !== "push-environment") return real.action(request);
          dispatched = true;
          return actions.record("envs.push", { pushed: true });
        },
        operationStatus: async (id) => {
          if (dispatched && options.firstReadFails)
            throw new Error("socket hang up");
          return actions.status(id);
        },
      };
    },
  };
  return provider;
}

test("a push on a synthetic id is finished by a later tick's rebuilt client", async () => {
  const now = makeClock();
  const probe = await jobsWorld({ now });
  const receipts = createDoReceiptStore(probe.runtime.receipts);
  const provider = pleskLike(receipts, { firstReadFails: true });
  const w = await jobsWorld({ now, provider });
  const planned = await w.ops.planPush(ALICE, { route: ROUTE.name });
  const { jobId } = await w.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  await w.engine.runAlarm();
  // The dispatching client could not read its own receipt: observing, not done.
  assert.equal(w.runtime.jobs.get(jobId).status, "observing");
  const sent = () =>
    provider.requests.filter((request) => request.kind === "push-environment")
      .length;
  assert.equal(sent(), 1);

  // A later tick: a rebuilt client answers from the durable receipt.
  now.advance(60_000);
  await w.engine.runAlarm();
  assert.equal(w.runtime.jobs.get(jobId).status, "succeeded");
  assert.ok(provider.built() >= 3, "each phase built its own client");
  assert.equal(sent(), 1, "never re-sent");
});

test("a push whose receipt is unknown keeps observing and is NEVER marked succeeded; it ends needs_verification at the window", async () => {
  const now = makeClock();
  const probe = await jobsWorld({ now });
  const receipts = createDoReceiptStore(probe.runtime.receipts);
  const provider = pleskLike(receipts, { firstReadFails: true });
  const w = await jobsWorld({ now, provider });
  const planned = await w.ops.planPush(ALICE, { route: ROUTE.name });
  const { jobId } = await w.ops.applyPush(ALICE, {
    confirmationId: planned.confirmationId,
  });
  await w.engine.runAlarm();
  assert.equal(w.runtime.jobs.get(jobId).status, "observing");
  // The receipt is lost (swept, or never written to this table).
  probe.sql.exec("DELETE FROM operation_receipts");
  for (let tick = 0; tick < 6; tick += 1) {
    now.advance(10 * 60_000);
    await w.engine.runAlarm();
    assert.notEqual(
      w.runtime.jobs.get(jobId).status,
      "succeeded",
      `tick ${String(tick)}`,
    );
    assert.notEqual(
      w.runtime.jobs.get(jobId).status,
      "failed",
      `tick ${String(tick)}`,
    );
  }
  assert.equal(w.runtime.jobs.get(jobId).status, "observing");
  now.advance(25 * 60 * 60_000);
  await w.engine.runAlarm();
  assert.equal(w.runtime.jobs.get(jobId).status, "needs_verification");
  const sent = provider.requests.filter(
    (request) => request.kind === "push-environment",
  );
  assert.equal(sent.length, 1, "never re-sent to find out");
});
