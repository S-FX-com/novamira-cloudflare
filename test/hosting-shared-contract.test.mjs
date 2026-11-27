// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Contract tests for the shared hosting helpers that outlived the command line.
 *
 * These cases were harvested from the deleted CLI foundations suite: they
 * exercise modules that stay (`src/hosting/capabilities.ts`, `shell.ts`,
 * `operations.ts` and `src/json.ts`), and the first of them is the executable
 * form of the positive capability allowlist, a product boundary that must not
 * silently weaken.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  HQ_PUBLIC_CAPABILITIES,
  applyHqCapabilityPolicy,
  isHqPublicCapability,
} from "../dist/hosting/capabilities.js";
import {
  operationFailure,
  waitForOperationStatus,
} from "../dist/hosting/operations.js";
import { shellJoin, shellQuote } from "../dist/hosting/shell.js";
import { jsonPointerLookupString } from "../dist/json.js";

function throwsWithCode(code, body) {
  let thrown;
  assert.throws(body, (error) => {
    thrown = error;
    return true;
  });
  assert.equal(thrown.code, code, thrown.message);
  return thrown;
}

async function rejectsWithCode(code, body) {
  let thrown;
  await assert.rejects(body, (error) => {
    thrown = error;
    return true;
  });
  assert.equal(thrown.code, code, thrown.message);
  return thrown;
}

test("jsonPointerLookupString walks a parsed provider response", () => {
  const value = {
    environment: { sftp_password: "hunter2", port: 22 },
    "a/b": { "c~d": "escaped" },
  };
  assert.equal(
    jsonPointerLookupString(value, "/environment/sftp_password"),
    "hunter2",
  );
  assert.equal(jsonPointerLookupString(value, "/a~1b/c~0d"), "escaped");
  assert.equal(jsonPointerLookupString(value, "/environment/port"), undefined);
  assert.equal(jsonPointerLookupString(value, "/nope"), undefined);
  assert.equal(jsonPointerLookupString(value, "environment"), undefined);
  assert.equal(jsonPointerLookupString(value, "/a~9b"), undefined);
  assert.equal(jsonPointerLookupString([1, 2], "/0"), undefined);
  // Inherited members are not payload members.
  assert.equal(jsonPointerLookupString({}, "/constructor"), undefined);
});

test("shell quoting is strict", () => {
  assert.equal(shellQuote(""), "''");
  assert.equal(shellQuote("novamira"), "novamira");
  assert.equal(shellQuote("two words"), "'two words'");
  throwsWithCode("usage_error", () => shellQuote("it's"));
  throwsWithCode("usage_error", () => shellQuote("a;b"));
  throwsWithCode("usage_error", () => shellQuote("a$b"));
  assert.equal(
    shellJoin(["wp", "option", "get", "siteurl"]),
    "wp option get siteurl",
  );
});

test("HQ publishes only explicitly allowed capabilities", () => {
  const value = applyHqCapabilityPolicy([
    { name: "sites.list", supported: true },
    { name: "provider.internal-operation", supported: true },
  ]);
  assert.deepEqual(value, [{ name: "sites.list", supported: true }]);
  assert.equal(HQ_PUBLIC_CAPABILITIES.has("sites.list"), true);
  assert.equal(HQ_PUBLIC_CAPABILITIES.has("backups.restore"), true);
  assert.equal(isHqPublicCapability("sites.list"), true);
  assert.equal(isHqPublicCapability("provider.internal-operation"), false);
});

test("a response that is not a capability list is passed through unchanged", () => {
  for (const value of [
    null,
    { message: "not a list" },
    [{ unexpected: true }],
    [{ name: "sites.list", supported: "yes" }],
    "text",
  ]) {
    assert.equal(applyHqCapabilityPolicy(value), value);
  }
  // Notes on unrelated capabilities survive the round trip.
  assert.deepEqual(
    applyHqCapabilityPolicy([
      { name: "sites.list", supported: false, notes: "read-only key" },
    ]),
    [{ name: "sites.list", supported: false, notes: "read-only key" }],
  );
  assert.deepEqual(
    applyHqCapabilityPolicy([
      { unexpected: true },
      { name: "provider.internal-operation", supported: "yes" },
    ]),
    [{ unexpected: true }],
  );
});

test("waitForOperationStatus polls until done, failed, or the budget is spent", async () => {
  const statuses = [
    { done: false, failed: false },
    { done: false, failed: false },
    { done: true, failed: false, operationId: "op-1" },
  ];
  let index = 0;
  const slept = [];
  const client = {
    provider: "kinsta",
    async operationStatus() {
      return {
        provider: "kinsta",
        operationId: "op-1",
        status: 200,
        raw: null,
        ...statuses[index++],
      };
    },
  };
  const status = await waitForOperationStatus(client, "op-1", {
    intervalSeconds: 5,
    timeoutSeconds: 300,
    sleep: async (ms) => void slept.push(ms),
    now: () => 0,
  });
  assert.equal(status.done, true);
  assert.deepEqual(slept, [5000, 5000]);

  // A failed operation is returned, not thrown: callers decide.
  const failing = {
    provider: "kinsta",
    async operationStatus() {
      return {
        provider: "kinsta",
        operationId: "op-2",
        status: 500,
        done: false,
        failed: true,
        message: "provider exploded",
        raw: null,
      };
    },
  };
  const failed = await waitForOperationStatus(failing, "op-2", {
    intervalSeconds: 5,
    timeoutSeconds: 300,
    sleep: async () => undefined,
    now: () => 0,
  });
  assert.equal(failed.failed, true);
  const error = operationFailure(failed);
  assert.equal(error.code, "provider_error");
  assert.equal(error.message, "Operation op-2 failed: provider exploded");
  assert.equal(
    operationFailure({ ...failed, message: undefined }).message,
    "Operation op-2 failed: provider reported failure",
  );
});

test("waitForOperationStatus times out and refuses a zero interval", async () => {
  const pending = {
    provider: "kinsta",
    async operationStatus() {
      return {
        provider: "kinsta",
        operationId: "op-3",
        status: 200,
        done: false,
        failed: false,
        raw: null,
      };
    },
  };
  let clock = 0;
  const timeout = await rejectsWithCode("timeout", () =>
    waitForOperationStatus(pending, "op-3", {
      intervalSeconds: 5,
      timeoutSeconds: 10,
      sleep: async () => {
        clock += 5000;
      },
      now: () => clock,
    }),
  );
  assert.equal(timeout.retryable, true);
  assert.equal(timeout.details.operationId, "op-3");

  const usage = await rejectsWithCode("usage_error", () =>
    waitForOperationStatus(pending, "op-3", {
      intervalSeconds: 0,
      timeoutSeconds: 10,
    }),
  );
  assert.equal(usage.message, "--interval-seconds must be greater than zero.");
});

test("waitForOperationStatus clamps sleeps and never polls at the deadline", async () => {
  let clock = 0;
  let requests = 0;
  const slept = [];
  const pending = {
    provider: "kinsta",
    async operationStatus() {
      requests += 1;
      return {
        provider: "kinsta",
        operationId: "op-clamped",
        status: 200,
        done: false,
        failed: false,
        raw: null,
      };
    },
  };

  await rejectsWithCode("timeout", () =>
    waitForOperationStatus(pending, "op-clamped", {
      intervalSeconds: 5,
      timeoutSeconds: 3,
      sleep: async (milliseconds) => {
        slept.push(milliseconds);
        clock += milliseconds;
      },
      now: () => clock,
    }),
  );
  assert.deepEqual(slept, [3000]);
  assert.equal(requests, 1);

  requests = 0;
  await rejectsWithCode("timeout", () =>
    waitForOperationStatus(pending, "op-zero", {
      intervalSeconds: 5,
      timeoutSeconds: 0,
      now: () => clock,
    }),
  );
  assert.equal(requests, 0);
});

test("waitForOperationStatus rejects terminal answers at or after the deadline", async () => {
  for (const elapsed of [1000, 1001]) {
    for (const terminal of [
      { done: true, failed: false },
      { done: false, failed: true },
    ]) {
      let clock = 0;
      let requests = 0;
      await rejectsWithCode("timeout", () =>
        waitForOperationStatus(
          {
            provider: "kinsta",
            async operationStatus() {
              requests += 1;
              clock = elapsed;
              return {
                provider: "kinsta",
                operationId: "op-late",
                status: 200,
                raw: null,
                ...terminal,
              };
            },
          },
          "op-late",
          {
            intervalSeconds: 1,
            timeoutSeconds: 1,
            now: () => clock,
          },
        ),
      );
      assert.equal(requests, 1);
    }
  }
});

test("waitForOperationStatus aborts an injected polling sleep", async () => {
  const controller = new AbortController();
  const waiting = waitForOperationStatus(
    {
      provider: "kinsta",
      async operationStatus() {
        return {
          provider: "kinsta",
          operationId: "op-abort",
          status: 200,
          done: false,
          failed: false,
          raw: null,
        };
      },
    },
    "op-abort",
    {
      intervalSeconds: 5,
      timeoutSeconds: 300,
      sleep: () => new Promise(() => undefined),
      signal: controller.signal,
    },
  );
  await Promise.resolve();
  controller.abort(new Error("dashboard stopped"));
  await assert.rejects(waiting, /dashboard stopped/);
});
