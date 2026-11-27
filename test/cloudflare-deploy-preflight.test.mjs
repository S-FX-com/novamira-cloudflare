// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The deploy preflight (`scripts/preflight.mjs`) and the deploy scripts: the
 * shipped `wrangler.jsonc` must be REFUSED while it holds placeholders and
 * ACCEPTED once a real origin, tenant, client and route are set, and `deploy`
 * must run the preflight before anything is built or uploaded.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkWranglerConfig, parseJsonc } from "../scripts/preflight.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const shipped = () =>
  parseJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"));

/** A config an owner would have after following the runbook. */
function deployable() {
  const config = shipped();
  config.vars.PUBLIC_ORIGIN = "https://hq.s-fx.com";
  config.vars.ENTRA_TENANT_ID = "11111111-2222-4333-8444-555555555555";
  config.vars.ENTRA_CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  config.routes = [{ pattern: "hq.s-fx.com", custom_domain: true }];
  return config;
}

test("the shipped wrangler.jsonc is refused while any placeholder remains, naming each", () => {
  const problems = checkWranglerConfig(shipped());
  const text = problems.join("\n");
  assert.match(text, /PUBLIC_ORIGIN is still the placeholder/u);
  assert.match(text, /ENTRA_TENANT_ID is still the all-zero placeholder/u);
  assert.match(text, /ENTRA_CLIENT_ID is still the all-zero placeholder/u);
  assert.equal(
    problems.length,
    3,
    "nothing else is wrong with the shipped file",
  );
});

test("a configured wrangler.jsonc passes", () => {
  assert.deepEqual(checkWranglerConfig(deployable()), []);
});

test("each placeholder alone still blocks the deploy", () => {
  const cases = {
    "origin placeholder": (c) =>
      (c.vars.PUBLIC_ORIGIN = "https://hq.example.com"),
    "origin on example.org": (c) =>
      (c.vars.PUBLIC_ORIGIN = "https://hq.example.org"),
    "origin .test": (c) => (c.vars.PUBLIC_ORIGIN = "https://hq.corp.test"),
    "origin localhost": (c) => (c.vars.PUBLIC_ORIGIN = "https://localhost"),
    "origin http": (c) => (c.vars.PUBLIC_ORIGIN = "http://hq.s-fx.com"),
    "origin with path": (c) =>
      (c.vars.PUBLIC_ORIGIN = "https://hq.s-fx.com/app"),
    "origin trailing slash": (c) =>
      (c.vars.PUBLIC_ORIGIN = "https://hq.s-fx.com/"),
    "origin missing": (c) => delete c.vars.PUBLIC_ORIGIN,
    "tenant zero": (c) =>
      (c.vars.ENTRA_TENANT_ID = "00000000-0000-0000-0000-000000000000"),
    "client zero": (c) =>
      (c.vars.ENTRA_CLIENT_ID = "00000000-0000-0000-0000-000000000000"),
    "tenant not a guid": (c) => (c.vars.ENTRA_TENANT_ID = "s-fx.com"),
    "client missing": (c) => delete c.vars.ENTRA_CLIENT_ID,
    "tenant equals client": (c) =>
      (c.vars.ENTRA_CLIENT_ID = c.vars.ENTRA_TENANT_ID),
    "no route": (c) => delete c.routes,
    "route for another host": (c) =>
      (c.routes = [{ pattern: "hq.other.example.net", custom_domain: true }]),
    "route that is not a custom domain": (c) =>
      (c.routes = [{ pattern: "hq.s-fx.com", custom_domain: false }]),
    "route with a path pattern": (c) =>
      (c.routes = [{ pattern: "hq.s-fx.com/*", custom_domain: true }]),
    "workers.dev on": (c) => (c.workers_dev = true),
    "preview urls on": (c) => (c.preview_urls = true),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = deployable();
    mutate(config);
    assert.ok(
      checkWranglerConfig(config).length >= 1,
      `${name} must be refused`,
    );
  }
});

test("a wrong edit of the structure is refused too", () => {
  const cases = {
    "durable object binding": (c) => delete c.durable_objects,
    "exports sqlite": (c) => (c.exports.Workspace.storage = "kv"),
    "legacy migrations mixed in": (c) =>
      (c.migrations = [{ tag: "v1", new_sqlite_classes: ["Workspace"] }]),
    "oauth kv": (c) => delete c.kv_namespaces,
    "assets run_worker_first": (c) => (c.assets.run_worker_first = false),
    "required secret": (c) => (c.secrets.required = ["ENTRA_CLIENT_SECRET"]),
    "process.env flag": (c) =>
      (c.compatibility_flags = ["global_fetch_strictly_public"]),
    "strictly-public flag": (c) =>
      (c.compatibility_flags = ["nodejs_compat_do_not_populate_process_env"]),
    "a cron trigger": (c) => (c.triggers = { crons: ["* * * * *"] }),
    "source url not https": (c) =>
      (c.vars.SOURCE_URL = "http://git.example.org/hq"),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = deployable();
    mutate(config);
    assert.ok(
      checkWranglerConfig(config).length >= 1,
      `${name} must be refused`,
    );
  }
});

test("the CLI exits 1 on the shipped file and 0 on a configured copy", () => {
  const refused = spawnSync(process.execPath, ["scripts/preflight.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /refusing to deploy/u);
  assert.match(refused.stderr, /hq\.example\.com/u);

  const dir = mkdtempSync(join(tmpdir(), "hq-preflight-"));
  try {
    const path = join(dir, "wrangler.jsonc");
    writeFileSync(path, JSON.stringify(deployable(), null, 2));
    const accepted = spawnSync(
      process.execPath,
      ["scripts/preflight.mjs", "--config", path],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /ready to deploy/u);
    writeFileSync(join(dir, "broken.jsonc"), "{ not json");
    const unreadable = spawnSync(
      process.execPath,
      ["scripts/preflight.mjs", "--config", join(dir, "broken.jsonc")],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(unreadable.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the deploy script runs the preflight BEFORE building assets or deploying; the dry run does not need it", () => {
  const { scripts } = JSON.parse(
    readFileSync(join(ROOT, "package.json"), "utf8"),
  );
  const steps = scripts.deploy.split("&&").map((step) => step.trim());
  assert.deepEqual(steps, [
    "bun run preflight",
    "bun run build:assets",
    "wrangler deploy",
  ]);
  assert.equal(scripts.preflight, "node scripts/preflight.mjs");
  assert.equal(
    scripts["build:assets"],
    "node scripts/legal-notices.mjs && node scripts/copy-static.mjs",
  );
  assert.ok(!/preflight/u.test(scripts["deploy:dry-run"]));
  assert.ok(/--dry-run/u.test(scripts["deploy:dry-run"]));
});

test("wrangler.jsonc: the design's settings are present and a cron trigger is not", () => {
  const config = shipped();
  assert.equal(config.main, "src/cloudflare/worker.ts");
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.ok(config.compatibility_date >= "2026-11-17");
  assert.equal(config.limits.cpu_ms, 300000);
  assert.equal(config.observability.enabled, true);
  assert.equal(config.assets.directory, "./public");
  assert.deepEqual(config.exports, {
    Workspace: { type: "durable-object", storage: "sqlite" },
  });
  assert.equal(
    config.vars.ADMIN_OIDS,
    "",
    "the admin routes are off until set",
  );
  assert.equal(config.triggers, undefined);
  // The route example is documented, as a comment, and never a real domain.
  const raw = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
  assert.match(raw, /\/\/ "routes": \[\{ "pattern": "hq\.<your-domain>"/u);
});
