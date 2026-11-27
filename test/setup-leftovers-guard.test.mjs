// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The wrapper chain and the classification of a cleanup:
 *
 * - a cleanup is a mutation of ONE allowed kind (a run's own temporary artefact)
 *   and never anything else;
 * - the placement flag, not the error code, decides a refusal before sending;
 * - secretSafeProviderClient, the history client and the at-most-once guard all
 *   forward the optional methods without exposing per-operation secrets and
 *   without journalling housekeeping;
 * - the public capability allowlist and the action/read vocabularies did not
 *   grow.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DispatchRefusedError,
  classifyCleanup,
  guardCleanupClient,
  guardProviderClient,
  refusedBeforeSend,
} from "../dist/cloudflare/jobs/guarded-client.js";
import { CliError } from "../dist/errors.js";
import {
  ACTION_REQUEST_KINDS,
  READ_REQUEST_KINDS,
} from "../dist/hosting/client.js";
import { HQ_PUBLIC_CAPABILITIES } from "../dist/hosting/capabilities.js";
import { secretSafeProviderClient } from "../dist/hosting/redaction.js";
import {
  stampSetupError,
  placementOf,
  temporaryOf,
} from "../dist/hosting/setup-run.js";
import { historyClient } from "../dist/history/client.js";
import { RUN_ID, OTHER_RUN_ID } from "./helpers/setup-leftovers-fixtures.mjs";

const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
};

function baseClient(extra = {}) {
  const calls = [];
  return {
    calls,
    client: {
      provider: "hostinger",
      validate: async () => ({}),
      listSites: async () => [],
      getSite: async () => ({}),
      listEnvironments: async () => [],
      read: async () => [],
      action: async (request) => {
        calls.push(["action", request.kind]);
        return {
          provider: "hostinger",
          action: request.kind,
          status: 200,
          raw: {},
        };
      },
      operationStatus: async () => ({}),
      ...extra,
    },
  };
}

/** The slice of the job store the guard uses, recording every intent. */
function jobStore(verdict = { state: "proceed" }) {
  const intents = [];
  return {
    intents,
    recordIntent: (jobId, step, digest) => {
      intents.push({ jobId, step, digest });
      return verdict;
    },
    recordOperation: () => ({ applied: true }),
  };
}

/* -------------------------------------------------------------------------- */
/* The placement flag decides                                                  */
/* -------------------------------------------------------------------------- */

test("refusedBeforeSend: the adapter's flag wins over the error code, in both directions", () => {
  const error = (code, details) => new CliError(code, "x", { details });
  // A 401 before anything was placed is a clean refusal ...
  assert.equal(
    refusedBeforeSend(error("credential_invalid", { placed: false })),
    true,
  );
  assert.equal(
    refusedBeforeSend(error("network_error", { placed: false })),
    true,
  );
  // ... the same 401 after a placement (or when it is unknown) is not.
  assert.equal(
    refusedBeforeSend(error("credential_invalid", { placed: true })),
    false,
  );
  assert.equal(
    refusedBeforeSend(error("credential_invalid", { placed: "unknown" })),
    false,
  );
  // A code that used to mean "refused" is not, once the adapter says it placed.
  for (const code of [
    "usage_error",
    "confirmation_required",
    "provider_unsupported",
    "credential_missing",
    "server_unsupported",
  ]) {
    assert.equal(refusedBeforeSend(error(code, { placed: true })), false, code);
    assert.equal(
      refusedBeforeSend(error(code, { placed: "unknown" })),
      false,
      code,
    );
    // Without a flag the old list still applies.
    assert.equal(refusedBeforeSend(error(code)), true, code);
  }
  for (const code of [
    "credential_invalid",
    "timeout",
    "network_error",
    "provider_error",
  ])
    assert.equal(
      refusedBeforeSend(error(code)),
      false,
      `${code} without a flag`,
    );
  assert.equal(refusedBeforeSend(new Error("boom")), false);
  assert.equal(refusedBeforeSend(undefined), false);
});

test("a stamp is never made more hopeful, and a non-CliError is stamped on the side", () => {
  const placed = new CliError("provider_error", "x", {
    details: { placed: true },
  });
  assert.equal(placementOf(stampSetupError(placed, false)), true);
  const unknown = new CliError("provider_error", "x", {
    details: { placed: "unknown" },
  });
  assert.equal(placementOf(stampSetupError(unknown, true)), true);
  assert.equal(placementOf(stampSetupError(unknown, false)), "unknown");
  const plain = new CliError("provider_error", "x", {
    details: { status: 401, other: 1 },
  });
  const stamped = stampSetupError(plain, false, {
    "cpanel-installer": "never_placed",
  });
  assert.equal(stamped.details.status, 401, "every other detail survives");
  assert.deepEqual(temporaryOf(stamped), {
    "cpanel-installer": "never_placed",
  });
  const abort = new DOMException("aborted", "AbortError");
  assert.equal(stampSetupError(abort, "unknown"), abort);
  assert.equal(placementOf(abort), "unknown");
  assert.equal(placementOf(new DOMException("other", "AbortError")), undefined);
  // Junk in details is not a flag.
  assert.equal(
    placementOf(
      new CliError("provider_error", "x", { details: { placed: "yes" } }),
    ),
    undefined,
  );
});

test("the guard treats a placed:false setup error as resolved and a placed one as unresolved, whatever the code", async () => {
  for (const [details, code, resolved] of [
    [{ placed: false }, "credential_invalid", true],
    [{ placed: true }, "usage_error", false],
    [{ placed: "unknown" }, "confirmation_required", false],
    [undefined, "usage_error", true],
    [undefined, "credential_invalid", false],
  ]) {
    const { client } = baseClient({
      action: async () => {
        throw new CliError(code, "stop", { details });
      },
    });
    const refused = [];
    const errored = [];
    const guarded = guardProviderClient(client, jobStore(), RUN_ID, {
      onRefused: (_step, _request, error) => refused.push(error.code),
      onError: (_step, _request, error) => errored.push(error.code),
    });
    await assert.rejects(
      guarded.action({ kind: "setup-novamira", envId: "e" }),
    );
    assert.equal(
      guarded.unresolvedSteps().length === 0,
      resolved,
      `${code} ${JSON.stringify(details)}`,
    );
    assert.deepEqual(refused, resolved ? [code] : []);
    assert.deepEqual(errored, resolved ? [] : [code]);
  }
});

/* -------------------------------------------------------------------------- */
/* Classification                                                              */
/* -------------------------------------------------------------------------- */

test("classifyCleanup allows HQ's own temporary artefacts and nothing else", () => {
  for (const kind of ["hostinger-helper", "cpanel-installer", "whm-session"]) {
    const classified = classifyCleanup(kind);
    assert.equal(classified.mutating, true);
    assert.equal(classified.allowed, "temporary-artefact");
    assert.equal(classified.step, `cleanup:${kind}`);
  }
  for (const kind of [
    "site",
    "environment",
    "backup",
    "domain",
    "dns-record",
    "ssh-key",
    "sftp",
    "novamira",
    "plugin",
    "",
    "cpanel-installer ",
    "CPANEL-INSTALLER",
    "../cpanel-installer",
  ])
    assert.equal(classifyCleanup(kind), undefined, JSON.stringify(kind));
});

/* -------------------------------------------------------------------------- */
/* The at-most-once guard around cleanup                                       */
/* -------------------------------------------------------------------------- */

test("the guard records an intent before the provider is asked to remove this run's artefact", async () => {
  const order = [];
  const store = {
    intents: [],
    recordIntent(jobId, step, digest) {
      order.push(`intent:${step}`);
      this.intents.push({ jobId, step, digest });
      return { state: "proceed" };
    },
    recordOperation: () => ({ applied: true }),
  };
  const { client } = baseClient({
    cleanupSetupLeftovers: async () => {
      order.push("provider");
    },
  });
  const guarded = guardProviderClient(client, store, RUN_ID);
  await guarded.cleanupSetupLeftovers({
    envId: "e",
    runId: RUN_ID,
    kind: "hostinger-helper",
  });
  assert.deepEqual(order, ["intent:cleanup:hostinger-helper", "provider"]);
  assert.deepEqual(guarded.unresolvedSteps(), [], "verified absent: resolved");
  assert.deepEqual(
    guarded.dispatchedSteps().map((step) => step.step),
    ["cleanup:hostinger-helper"],
  );
});

test("the guard refuses a cleanup of another run, of a kind HQ does not own, or with a malformed id, before any intent", async () => {
  const store = jobStore();
  let sent = 0;
  const { client } = baseClient({
    cleanupSetupLeftovers: async () => {
      sent += 1;
    },
  });
  const guarded = guardProviderClient(client, store, RUN_ID);
  for (const input of [
    { runId: OTHER_RUN_ID, kind: "hostinger-helper" },
    { runId: RUN_ID, kind: "site" },
    { runId: RUN_ID, kind: "backup" },
    { runId: "../etc", kind: "hostinger-helper" },
    { runId: "", kind: "hostinger-helper" },
  ]) {
    const error = await rejection(
      guarded.cleanupSetupLeftovers({ envId: "e", ...input }),
    );
    assert.equal(error.code, "provider_unsupported", JSON.stringify(input));
  }
  assert.equal(sent, 0);
  assert.equal(store.intents.length, 0);
});

test("a cleanup that ends in an error stays unresolved (ambiguous), and is not sent twice under the same step", async () => {
  const store = jobStore();
  let attempts = 0;
  const { client } = baseClient({
    cleanupSetupLeftovers: async () => {
      attempts += 1;
      throw new CliError("network_error", "reset");
    },
  });
  const guarded = guardProviderClient(client, store, RUN_ID);
  const input = { envId: "e", runId: RUN_ID, kind: "cpanel-installer" };
  await assert.rejects(guarded.cleanupSetupLeftovers(input));
  assert.deepEqual(guarded.unresolvedSteps(), ["cleanup:cpanel-installer"]);
  await assert.rejects(guarded.cleanupSetupLeftovers(input));
  // A second call is a new, separately recorded step: the first is never replayed.
  assert.deepEqual(
    store.intents.map((entry) => entry.step),
    ["cleanup:cpanel-installer", "cleanup:cpanel-installer#2"],
  );
  assert.equal(attempts, 2);
});

test("the guard does not send a cleanup the job store refuses", async () => {
  for (const verdict of [
    { state: "refused", reason: "not_running" },
    { state: "already_dispatched", operationId: "x" },
    { state: "needs_verification", reason: "intent_without_operation" },
  ]) {
    let sent = 0;
    const { client } = baseClient({
      cleanupSetupLeftovers: async () => {
        sent += 1;
      },
    });
    const guarded = guardProviderClient(client, jobStore(verdict), RUN_ID);
    const error = await rejection(
      guarded.cleanupSetupLeftovers({
        envId: "e",
        runId: RUN_ID,
        kind: "whm-session",
      }),
    );
    assert.ok(error instanceof DispatchRefusedError, verdict.state);
    assert.equal(sent, 0, verdict.state);
  }
});

test("the guard forwards inspection as a read (no intent) and offers no cleanup when the client has none", async () => {
  const store = jobStore();
  const { client } = baseClient({
    inspectNovamira: async () => ({ plugin: "absent" }),
  });
  const guarded = guardProviderClient(client, store, RUN_ID);
  assert.deepEqual(await guarded.inspectNovamira({ envId: "e" }), {
    plugin: "absent",
  });
  assert.equal(store.intents.length, 0);
  assert.equal("cleanupSetupLeftovers" in guarded, false);
  const bare = guardProviderClient(baseClient().client, store, RUN_ID);
  assert.equal("inspectNovamira" in bare, false);
});

/* -------------------------------------------------------------------------- */
/* The client the cleanup runner hands an executor                             */
/* -------------------------------------------------------------------------- */

test("guardCleanupClient: classified, announced before it is sent, single-shot", async () => {
  const order = [];
  const { client } = baseClient({
    cleanupSetupLeftovers: async () => {
      order.push("provider");
    },
  });
  const guarded = guardCleanupClient(
    client,
    { runId: RUN_ID, kind: "hostinger-helper" },
    (kind) => order.push(`announce:${kind.step}`),
  );
  const input = { envId: "e", runId: RUN_ID, kind: "hostinger-helper" };
  await guarded.cleanupSetupLeftovers(input);
  assert.deepEqual(order, ["announce:cleanup:hostinger-helper", "provider"]);
  const again = await rejection(guarded.cleanupSetupLeftovers(input));
  assert.equal(again.code, "conflict", "never sent twice by one attempt");
  assert.deepEqual(order, ["announce:cleanup:hostinger-helper", "provider"]);
});

test("guardCleanupClient: only its own run id and kind; no other provider action can pass through it", async () => {
  let removals = 0;
  const { client, calls } = baseClient({
    cleanupSetupLeftovers: async () => {
      removals += 1;
    },
  });
  const guarded = guardCleanupClient(
    client,
    { runId: RUN_ID, kind: "cpanel-installer" },
    () => undefined,
  );
  for (const input of [
    { runId: OTHER_RUN_ID, kind: "cpanel-installer" },
    { runId: RUN_ID, kind: "hostinger-helper" },
    { runId: RUN_ID, kind: "site" },
  ])
    await assert.rejects(
      guarded.cleanupSetupLeftovers({ envId: "e", ...input }),
      /Only the temporary files/,
    );
  assert.equal(removals, 0);
  // The executor cannot use it to send a setup, a push, a restore or anything else.
  for (const request of [
    { kind: "setup-novamira", envId: "e" },
    { kind: "restore-backup", targetEnvId: "e" },
    { kind: "push-environment", siteId: "s" },
    {
      kind: "run-wp-cli",
      envId: "e",
      body: { wp_command: "wp plugin uninstall novamira" },
    },
  ])
    await assert.rejects(guarded.action(request), /Only the temporary files/);
  assert.deepEqual(calls, []);
});

/* -------------------------------------------------------------------------- */
/* The other wrappers                                                          */
/* -------------------------------------------------------------------------- */

test("secretSafeProviderClient forwards both optional methods, exposes nothing it should not, and adds none the client lacks", async () => {
  const seen = [];
  const secret = "S3CR3T-TOKEN-VALUE";
  const { client } = baseClient({
    cleanupSetupLeftovers: async (input) => {
      seen.push(input);
    },
    inspectNovamira: async () => ({ plugin: "absent" }),
    action: async (request) => ({
      provider: "hostinger",
      action: request.kind,
      status: 200,
      operationId: "op-1",
      message: `created with ${request.body?.password}`,
      raw: {},
    }),
  });
  const safe = secretSafeProviderClient(client);
  const input = { envId: "e", runId: RUN_ID, kind: "hostinger-helper" };
  await safe.cleanupSetupLeftovers(input);
  assert.deepEqual(seen, [input]);
  assert.deepEqual(await safe.inspectNovamira({ envId: "e" }), {
    plugin: "absent",
  });
  // An action's secret is still redacted from its result (the wrapper still works).
  const result = await safe.action({
    kind: "create-site",
    mode: "plain",
    body: { password: secret },
  });
  assert.equal(result.message.includes(secret), false);
  // A client without the hooks gets none.
  const bare = secretSafeProviderClient(baseClient().client);
  assert.equal("cleanupSetupLeftovers" in bare, false);
  assert.equal("inspectNovamira" in bare, false);
});

test("secretSafeProviderClient keeps the placement flag on an error it redacts", async () => {
  const { client } = baseClient({
    action: async () => {
      throw new CliError("provider_error", "leaked SECRETSECRET here", {
        details: {
          placed: true,
          temporary: { "hostinger-helper": "unverified" },
          note: "SECRETSECRET",
        },
      });
    },
  });
  const safe = secretSafeProviderClient(client);
  const error = await rejection(
    safe.action({
      kind: "create-site",
      mode: "plain",
      body: { token: "SECRETSECRET" },
    }),
  );
  assert.equal(error.message.includes("SECRETSECRET"), false);
  assert.equal(JSON.stringify(error.details).includes("SECRETSECRET"), false);
  assert.equal(placementOf(error), true, "the flag survives redaction");
  assert.deepEqual(temporaryOf(error), { "hostinger-helper": "unverified" });
});

test("the history client forwards housekeeping without journalling it, and follows the placement flag", async () => {
  const journal = { begins: [], finishes: [] };
  const history = {
    begin: async (entry) => {
      journal.begins.push(entry.action);
      return `row-${journal.begins.length}`;
    },
    finish: async (id, status) => {
      journal.finishes.push(status);
    },
    list: async () => [],
    observe: async () => undefined,
    finishWorkflow: async () => undefined,
  };
  const cleaned = [];
  const make = (errorOf) =>
    historyClient(
      baseClient({
        cleanupSetupLeftovers: async (input) => {
          cleaned.push(input.runId);
        },
        inspectNovamira: async () => ({ plugin: "absent" }),
        action: async () => {
          throw errorOf();
        },
      }).client,
      "main",
      history,
      () => "dashboard",
    );
  const wrapped = make(() => new CliError("credential_invalid", "x"));
  await wrapped.cleanupSetupLeftovers({
    envId: "e",
    runId: RUN_ID,
    kind: "hostinger-helper",
  });
  await wrapped.inspectNovamira({ envId: "e" });
  assert.deepEqual(cleaned, [RUN_ID]);
  assert.deepEqual(journal.begins, [], "housekeeping is not a user action");

  const request = { kind: "setup-novamira", envId: "e" };
  const outcome = async (errorOf) => {
    journal.finishes.length = 0;
    await assert.rejects(make(errorOf).action(request));
    return journal.finishes[0];
  };
  // No flag: the code list (credential_invalid is a rejection).
  assert.equal(
    await outcome(() => new CliError("credential_invalid", "x")),
    "failed",
  );
  // Before anything was placed: failed. After: needs_verification, even for a 401.
  assert.equal(
    await outcome(
      () =>
        new CliError("credential_invalid", "x", { details: { placed: false } }),
    ),
    "failed",
  );
  assert.equal(
    await outcome(
      () =>
        new CliError("credential_invalid", "x", { details: { placed: true } }),
    ),
    "needs_verification",
  );
  assert.equal(
    await outcome(
      () =>
        new CliError("usage_error", "x", { details: { placed: "unknown" } }),
    ),
    "needs_verification",
  );
});

/* -------------------------------------------------------------------------- */
/* The allowlists did not grow                                                 */
/* -------------------------------------------------------------------------- */

const PUBLIC_CAPABILITIES = [
  "novamira.setup",
  "providers.validate",
  "providers.capabilities",
  "regions.list",
  "activity.list",
  "sites.list",
  "sites.get",
  "sites.create",
  "sites.create-plain",
  "sites.clone",
  "envs.list",
  "envs.get",
  "envs.create",
  "envs.create-plain",
  "envs.clone",
  "envs.push",
  "ops.get",
  "ops.wait",
  "domains.list",
  "domains.add",
  "domains.verify",
  "domains.primary",
  "dns.domains.list",
  "dns.records.list",
  "backups.list",
  "backups.downloadable",
  "backups.create",
  "backups.restore",
  "cache.clear",
  "php.restart",
  "php.set-version",
  "redirects.list",
  "redirects.apply",
  "denied-ips.list",
  "denied-ips.set",
  "wp.plugins.list",
  "wp.plugins.install",
  "wp.plugins.update",
  "wp.plugins.update-all",
  "wp.themes.list",
  "wp.themes.update",
  "wp.themes.update-all",
  "wp-cli.run",
  "logs.get",
  "analytics.usage",
  "analytics.env",
];

test("the public capability allowlist and the request vocabularies are exactly what they were: cleanup is a client method, not a capability or an action", () => {
  assert.deepEqual(
    [...HQ_PUBLIC_CAPABILITIES].sort(),
    [...PUBLIC_CAPABILITIES].sort(),
  );
  for (const name of HQ_PUBLIC_CAPABILITIES)
    assert.doesNotMatch(
      name,
      /clean|delete|remove|uninstall|destroy|reset|ssh|sftp|session/i,
      name,
    );
  assert.deepEqual(
    [...ACTION_REQUEST_KINDS],
    [
      "setup-novamira",
      "create-site",
      "create-environment",
      "push-environment",
      "clear-cache",
      "restart-php",
      "set-php-version",
      "add-domain",
      "change-primary-domain",
      "create-backup",
      "restore-backup",
      "update-plugin",
      "bulk-update-plugins",
      "update-theme",
      "bulk-update-themes",
      "run-wp-cli",
      "set-denied-ips",
      "apply-redirects",
    ],
  );
  assert.equal(READ_REQUEST_KINDS.length, 19);
  for (const kind of [...ACTION_REQUEST_KINDS, ...READ_REQUEST_KINDS])
    assert.doesNotMatch(kind, /clean|delete|remove|uninstall|destroy/i, kind);
});
