// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The at-most-once interposition on ProviderClient.action: what counts as a
 * mutation (fail closed), the intent and operation rows it writes, and the
 * refusals that keep a request from ever being sent twice.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyAction,
  DispatchRefusedError,
  guardProviderClient,
  requestDigest,
} from "../dist/cloudflare/jobs/guarded-client.js";
import { human, jobsWorld, makeProvider } from "./cloudflare-jobs-harness.mjs";

const wp = (command) => ({
  kind: "run-wp-cli",
  envId: "env",
  body: { wp_command: command },
});

test("only allow-listed read-only WP-CLI lines are reads; everything else is a write", () => {
  const reads = [
    "wp cli info",
    "wp plugin list --name=novamira --format=json",
    "wp plugin is-installed novamira",
    "wp plugin is-active novamira",
    "wp plugin status novamira",
    "wp option get home",
    "wp option get siteurl",
    "wp option list --search=novamira_ai_abilities_enabled --format=json",
    "wp config get DB_HOST",
  ];
  for (const command of reads)
    assert.equal(classifyAction(wp(command)).mutating, false, command);

  const writes = [
    "wp plugin install https://license.dynamic.ooo/api/novamira/download",
    "wp plugin activate novamira",
    "wp option update novamira_ai_abilities_enabled 1",
    "wp option update novamira_ai_abilities_domain example.com",
    "wp plugin delete novamira",
    "wp eval phpinfo();",
    "wp db reset --yes",
    "wp",
    "",
    // Chained or smuggled statements never look like a read.
    "wp option get home; wp plugin delete novamira",
    "wp option get home && wp db drop",
    "wp option get home | sh",
    "wp option get $(whoami)",
    "wp option get home\nwp plugin delete x",
    "WP OPTION GET HOME",
    "wp option getx",
    "wp plugin list`id`",
  ];
  for (const command of writes)
    assert.equal(classifyAction(wp(command)).mutating, true, command);
  // A run-wp-cli request without a command is a write too.
  assert.equal(
    classifyAction({ kind: "run-wp-cli", envId: "e" }).mutating,
    true,
  );
  assert.equal(
    classifyAction({ kind: "run-wp-cli", envId: "e", body: 5 }).mutating,
    true,
  );
  for (const kind of [
    "setup-novamira",
    "push-environment",
    "restore-backup",
    "create-backup",
    "clear-cache",
    "restart-php",
    "set-denied-ips",
    "apply-redirects",
    "update-plugin",
  ])
    assert.equal(classifyAction({ kind, envId: "e" }).mutating, true, kind);
});

test("known mutations get stable step names", () => {
  assert.equal(
    classifyAction(wp("wp plugin install https://x/y.zip")).step,
    "install",
  );
  assert.equal(
    classifyAction(wp("wp plugin activate novamira")).step,
    "activate",
  );
  assert.equal(
    classifyAction(wp("wp option update novamira_ai_abilities_enabled 1")).step,
    "ai_enabled",
  );
  assert.equal(
    classifyAction(wp("wp option update novamira_ai_abilities_domain a.com"))
      .step,
    "ai_domain",
  );
  assert.equal(classifyAction(wp("wp plugin delete novamira")).step, "wp-cli");
  assert.equal(
    classifyAction({ kind: "setup-novamira", envId: "e" }).step,
    "setup-novamira",
  );
});

test("the request digest ignores the abort signal and key order", () => {
  const a = requestDigest({
    kind: "setup-novamira",
    envId: "e",
    enableAiAbilities: true,
    signal: AbortSignal.abort(),
  });
  const b = requestDigest({
    enableAiAbilities: true,
    kind: "setup-novamira",
    envId: "e",
    signal: new AbortController().signal,
  });
  assert.equal(a, b);
  assert.notEqual(
    a,
    requestDigest({
      kind: "setup-novamira",
      envId: "other",
      enableAiAbilities: true,
    }),
  );
});

async function runningJob(world) {
  const started = await world.ops.startSetup(human("alice"), {
    profile: "main",
    envId: "env-1",
    aiAbilities: true,
  });
  const job = world.runtime.jobs.claim(started.jobId);
  assert.ok(job);
  return job;
}

test("a write records its intent before the provider is called, and its operation after", async () => {
  const world = await jobsWorld();
  const job = await runningJob(world);
  const provider = makeProvider({
    onAction: (request) => {
      if (request.body.wp_command !== "wp plugin activate novamira") return;
      // Intent exists by the time the provider is contacted; operation does not.
      assert.equal(world.runtime.jobs.hasDispatched(job.id), true);
      assert.equal(world.runtime.jobs.get(job.id).operationId, null);
    },
  });
  const guarded = guardProviderClient(
    provider.client(),
    world.runtime.jobs,
    job.id,
  );
  await guarded.action(wp("wp option get home"));
  assert.equal(
    world.runtime.jobs.hasDispatched(job.id),
    false,
    "a read leaves no intent",
  );

  const result = await guarded.action(wp("wp plugin activate novamira"));
  assert.equal(result.operationId, "op-2");
  assert.equal(world.runtime.jobs.get(job.id).operationId, "op-2");
  assert.deepEqual(guarded.dispatchedSteps(), [
    { step: "activate", operationId: "op-2" },
  ]);
});

test("an unresolved step is one whose outcome is not known", async () => {
  const world = await jobsWorld();
  const job = await runningJob(world);
  const provider = makeProvider({
    answer: (request) =>
      request.kind === "setup-novamira"
        ? { provider: "kinsta", action: "x", status: 200, raw: {} }
        : undefined,
  });
  const guarded = guardProviderClient(
    provider.client(),
    world.runtime.jobs,
    job.id,
  );

  // Synchronous answer: resolved on the spot.
  await guarded.action({ kind: "setup-novamira", envId: "e" });
  assert.deepEqual(guarded.unresolvedSteps(), []);

  // An operation id: unresolved until the status read says it finished.
  await guarded.action(wp("wp plugin activate novamira"));
  assert.deepEqual(guarded.unresolvedSteps(), ["activate"]);
  await guarded.operationStatus("op-2");
  assert.deepEqual(guarded.unresolvedSteps(), []);

  // A rejected request stays unresolved forever: the provider may have applied it.
  const failing = guardProviderClient(
    makeProvider({
      onAction: () => {
        throw new Error("socket closed");
      },
    }).client(),
    world.runtime.jobs,
    job.id,
  );
  await assert.rejects(failing.action(wp("wp plugin install https://x/y.zip")));
  assert.deepEqual(failing.unresolvedSteps(), ["install"]);
});

test("the same step twice gets its own intent; a re-entered step is refused, never re-sent", async () => {
  const world = await jobsWorld();
  const job = await runningJob(world);
  const provider = makeProvider();
  const guarded = guardProviderClient(
    provider.client(),
    world.runtime.jobs,
    job.id,
  );
  await guarded.action(wp("wp plugin activate novamira"));
  await guarded.action(wp("wp plugin activate novamira"));
  assert.deepEqual(
    guarded.dispatchedSteps().map((entry) => entry.step),
    ["activate", "activate#2"],
  );

  // A step with an intent but no operation (a crash left it that way): the
  // store refuses the re-entry and the provider is never called.
  world.runtime.jobs.recordIntent(
    job.id,
    "install",
    requestDigest(wp("wp plugin install https://x/y.zip")),
  );
  const before = provider.requests.length;
  await assert.rejects(
    guarded.action(wp("wp plugin install https://x/y.zip")),
    (error) => {
      assert.ok(error instanceof DispatchRefusedError);
      assert.equal(error.intent.state, "needs_verification");
      assert.equal(error.code, "conflict");
      return true;
    },
  );
  assert.equal(provider.requests.length, before);
  assert.equal(world.runtime.jobs.get(job.id).status, "needs_verification");
});

test("a job that is no longer running cannot send anything", async () => {
  const world = await jobsWorld();
  const job = await runningJob(world);
  const provider = makeProvider();
  const guarded = guardProviderClient(
    provider.client(),
    world.runtime.jobs,
    job.id,
  );
  world.runtime.jobs.finish(job.id, { status: "failed", message: "stopped" });
  await assert.rejects(
    guarded.action({ kind: "setup-novamira", envId: "e" }),
    (error) =>
      error instanceof DispatchRefusedError && error.intent.state === "refused",
  );
  assert.equal(provider.requests.length, 0);
});

test("hooks run around a write, in order, and never for a read", async () => {
  const world = await jobsWorld();
  const job = await runningJob(world);
  const events = [];
  const provider = makeProvider({
    onAction: (request) => {
      if (request.body.wp_command === "wp plugin activate novamira")
        events.push("provider");
    },
  });
  const guarded = guardProviderClient(
    provider.client(),
    world.runtime.jobs,
    job.id,
    {
      beforeMutation: async (step) => {
        await Promise.resolve();
        events.push(`before:${step}`);
        // Before the job intent: the ledger row is written first.
        assert.equal(world.runtime.jobs.hasDispatched(job.id), false);
      },
      afterMutation: (step) => events.push(`after:${step}`),
    },
  );
  await guarded.action(wp("wp plugin status novamira"));
  await guarded.action(wp("wp plugin activate novamira"));
  assert.deepEqual(events, ["before:activate", "provider", "after:activate"]);
});

test("non-action methods and optional capabilities pass straight through", async () => {
  const world = await jobsWorld();
  const job = await runningJob(world);
  const provider = makeProvider();
  const raw = {
    ...provider.client(),
    wpCliResultsObservable: () => false,
    listPushTargets: async () => [],
  };
  const guarded = guardProviderClient(raw, world.runtime.jobs, job.id);
  assert.equal(guarded.provider, "kinsta");
  assert.equal(guarded.wpCliResultsObservable(), false);
  assert.deepEqual(await guarded.listPushTargets("s"), []);
  assert.equal((await guarded.listEnvironments("s")).length, 2);
});
