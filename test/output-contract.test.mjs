// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The JSON envelope every dashboard failure and MCP-adjacent response is built
 * from. The command-line renderer that used to wrap it (stdout, stderr, exit
 * codes, `--json`, `--quiet`) was a desktop concern and is gone; the envelope's
 * shape, its redaction and the error taxonomy are what remain.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  CliError,
  ERROR_CODES,
  asCliError,
  exitCodeFor,
} from "../dist/errors.js";
import * as output from "../dist/output/render.js";
import { failureEnvelope, successEnvelope } from "../dist/output/render.js";

// The documented taxonomy (plan §5.7). Hard-coded so a silent remapping fails
// here rather than surprising an agent that branches on the exit code.
const EXIT_CODES = {
  usage_error: 2,
  config_error: 2,
  profile_not_found: 2,
  credential_missing: 3,
  credential_invalid: 3,
  provider_unsupported: 4,
  provider_error: 4,
  network_error: 4,
  timeout: 4,
  rate_limited: 4,
  not_found: 4,
  conflict: 4,
  schema_validation_failed: 5,
  confirmation_required: 6,
  integration_unavailable: 4,
  server_unsupported: 4,
  internal_error: 1,
};

test("the success envelope is byte-for-byte the documented shape", () => {
  assert.equal(
    JSON.stringify(
      successEnvelope(
        { sites: [{ id: "site-1" }] },
        { requestId: "request-id-fixed" },
      ),
    ),
    '{"ok":true,"data":{"sites":[{"id":"site-1"}]},"meta":{"requestId":"request-id-fixed"}}',
  );
  assert.deepEqual(
    successEnvelope(null, {
      requestId: "request-id-fixed",
      profile: "production",
      provider: "kinsta",
      warnings: [{ code: "fallback", message: "Using a fallback." }],
    }),
    {
      ok: true,
      data: null,
      meta: {
        requestId: "request-id-fixed",
        profile: "production",
        provider: "kinsta",
        warnings: [{ code: "fallback", message: "Using a fallback." }],
      },
    },
  );
  assert.deepEqual(successEnvelope({ a: 1 }, { requestId: "r" }), {
    ok: true,
    data: { a: 1 },
    meta: { requestId: "r" },
  });
});

test("the failure envelope is byte-for-byte the documented shape", () => {
  assert.equal(
    JSON.stringify(
      failureEnvelope(new CliError("not_found", "The site was not found.")),
    ),
    '{"ok":false,"error":{"code":"not_found","message":"The site was not found.","retryable":false}}',
  );

  assert.deepEqual(
    failureEnvelope(
      new CliError("rate_limited", "Slow down.", {
        retryable: true,
        remoteCode: "429",
        details: { provider: "kinsta", retryAfterMs: 1000 },
      }),
    ),
    {
      ok: false,
      error: {
        code: "rate_limited",
        message: "Slow down.",
        retryable: true,
        remoteCode: "429",
        details: { provider: "kinsta", retryAfterMs: 1000 },
      },
    },
  );

  // Details are redacted before they reach the envelope.
  const envelope = failureEnvelope(
    new CliError(
      "credential_invalid",
      "The provider rejected the credential.",
      {
        details: { apiKey: "placeholder-not-a-secret", provider: "kinsta" },
      },
    ),
  );
  assert.equal(envelope.error.details.provider, "kinsta");
  assert.equal(
    JSON.stringify(envelope).includes("placeholder-not-a-secret"),
    false,
  );
});

test("failure messages redact URL userinfo and signed query secrets", () => {
  const source =
    "https://admin:hunter2@example.test/plugin.zip?X-Amz-Credential=temporary-access&X-Amz-%53ignature=signed-value";
  const error = new CliError(
    "network_error",
    `Failed to validate the plugin source ${source}.`,
    { details: { source } },
  );

  const serialized = JSON.stringify(failureEnvelope(error));
  assert.equal(serialized.includes("admin"), false, serialized);
  assert.equal(serialized.includes("hunter2"), false, serialized);
  assert.equal(serialized.includes("temporary-access"), false, serialized);
  assert.equal(serialized.includes("signed-value"), false, serialized);
  assert.match(serialized, /\[REDACTED\]/);

  const ftp = failureEnvelope(
    new CliError(
      "network_error",
      "Failed to read ftp://deploy:ftp-password@example.test/plugin.zip.",
    ),
  );
  assert.equal(JSON.stringify(ftp).includes("ftp-password"), false);
});

test("every error code maps to its documented exit code", () => {
  assert.deepEqual([...ERROR_CODES].sort(), Object.keys(EXIT_CODES).sort());
  for (const [code, expected] of Object.entries(EXIT_CODES)) {
    assert.equal(exitCodeFor(new CliError(code, "message")), expected, code);
    assert.equal(
      failureEnvelope(new CliError(code, "message")).error.code,
      code,
    );
  }

  // Anything that is not a CliError is an internal error, never a crash.
  const wrapped = asCliError(new TypeError("boom"));
  assert.equal(wrapped.code, "internal_error");
  assert.equal(exitCodeFor(wrapped), 1);
  assert.equal(wrapped.cause instanceof TypeError, true);
  assert.equal(failureEnvelope(wrapped).error.message.includes("boom"), false);
});

test("the module is the envelope and nothing else: no stdout renderer survives", () => {
  assert.deepEqual(Object.keys(output).sort(), [
    "failureEnvelope",
    "successEnvelope",
  ]);
});
