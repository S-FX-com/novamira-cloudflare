// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const manifest = JSON.parse(
  await readFile(new URL("../legal/manifest.json", import.meta.url), "utf8"),
);
const pkg = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);

test("bundled notices include license texts, versions, source and honest scope", async () => {
  const notice = await readFile(
    new URL("../dist/web/static/third-party-notices.txt", import.meta.url),
    "utf8",
  );
  for (const text of [
    "AGPL-3.0-or-later",
    "@cloudflare/workers-oauth-provider — 1.4.0",
    "@starfederation/datastar-sdk — 1.0.0",
    "Datastar browser runtime — 1.0.2",
    "Montserrat",
    "JetBrains Mono",
    "OFL-1.1",
    "Corresponding Source",
    "section 13",
    "Development-only npm tools are not shipped",
  ])
    assert.ok(notice.includes(text), text);
  for (const file of new Set(
    manifest.components.flatMap((item) => item.licenseFiles),
  )) {
    const original = await readFile(
      new URL(`../legal/${file}`, import.meta.url),
      "utf8",
    );
    assert.ok(notice.includes(original.trimEnd()), file);
  }
  // The desktop runtime is gone, and so is every notice that described it, as
  // are the AI-client logos (Simple Icons, the VS Code icon) the removed
  // AI-client pages used: the notices describe only what ships.
  assert.doesNotMatch(notice, /LGPL|WebView2|Deno|V8|glibc|NSIS/);
  assert.doesNotMatch(
    notice,
    /Simple Icons|CC0-1\.0|Visual Studio Code|Microsoft/,
  );
  const result = spawnSync(
    process.execPath,
    ["scripts/legal-notices.mjs", "--check"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Legal inventory verified/);
});

test("the inventory is exactly the runtime dependencies and the shipped assets", () => {
  // `wrangler` and the other development tools are not shipped, so they are not
  // inventoried; every runtime dependency is.
  const runtime = manifest.components
    .filter((item) => item.scope === "npm runtime")
    .map((item) => item.name)
    .sort();
  assert.deepEqual(runtime, Object.keys(pkg.dependencies).sort());
  for (const dev of Object.keys(pkg.devDependencies))
    assert.ok(
      !manifest.components.some((item) => item.name === dev),
      `${dev} is development-only and must not be inventoried`,
    );
  assert.deepEqual(Object.keys(manifest.assetDigests).sort(), [
    "src/web/static/datastar.js",
    "src/web/static/fonts/jetbrains-mono-var.woff2",
    "src/web/static/fonts/montserrat-var.woff2",
  ]);
});

test("offline notice generation rejects asset drift, uninventoried dependencies and missing license text", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hq-legal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = [
    "scripts/legal-notices.mjs",
    "legal",
    "LICENSE",
    "package.json",
    ...Object.keys(manifest.assetDigests),
    ...Object.keys(pkg.dependencies).map(
      (name) => `node_modules/${name}/package.json`,
    ),
  ];
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await cp(new URL(`../${path}`, import.meta.url), join(root, path), {
      recursive: true,
    });
  }
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [join(root, "scripts/legal-notices.mjs"), ...args],
      { encoding: "utf8", cwd: tmpdir() },
    );
  assert.equal(run().status, 0);
  assert.equal(run("--check").status, 0);

  const asset = Object.keys(manifest.assetDigests)[0];
  const original = await readFile(join(root, asset));
  await writeFile(join(root, asset), "changed asset");
  assert.match(run().stderr, /Legal inventory needs review: asset changed/);
  await writeFile(join(root, asset), original);

  const dependency = Object.keys(pkg.dependencies)[0];
  const installedPath = join(root, `node_modules/${dependency}/package.json`);
  const installedOriginal = await readFile(installedPath, "utf8");
  const installed = JSON.parse(installedOriginal);
  await writeFile(
    installedPath,
    JSON.stringify({ ...installed, version: "9.9.9" }),
  );
  assert.match(
    run().stderr,
    new RegExp(`Legal inventory needs review: ${dependency}@9\\.9\\.9`),
  );
  await writeFile(
    installedPath,
    JSON.stringify({ ...installed, dependencies: { "left-pad": "1.0.0" } }),
  );
  await mkdir(join(root, "node_modules/left-pad"), { recursive: true });
  await writeFile(
    join(root, "node_modules/left-pad/package.json"),
    JSON.stringify({ name: "left-pad", version: "1.0.0" }),
  );
  assert.match(run().stderr, /new transitive runtime dependency/);
  await writeFile(installedPath, installedOriginal);
  assert.equal(run().status, 0);

  const textPath = join(root, "legal/licenses/datastar.txt");
  await rm(textPath);
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Missing legal text/);
});
