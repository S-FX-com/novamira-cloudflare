// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Offline, deterministic legal notices for the Worker deployment.
 *
 * `node scripts/legal-notices.mjs` writes `dist/web/static/third-party-notices.txt`
 * (served at `/assets/third-party-notices.txt`); `--check` runs every check and
 * writes nothing. A license is never fetched during a build.
 *
 * The inventory is `legal/manifest.json`, and it is a tripwire as much as a
 * list: the build fails, with a message naming what to review, when
 *
 * - a vendored asset (Datastar, the two fonts, the AI-client logos) no longer
 *   hashes to the digest the manifest reviewed;
 * - a runtime dependency in `package.json`, or a dependency of one, is missing
 *   from `node_modules` or is not inventoried at its installed version; or
 * - a license text the manifest names is missing or implausibly short.
 *
 * Only what ships is inventoried: the npm packages bundled into the Worker and
 * the third-party assets the dashboard serves. `wrangler`, TypeScript and the
 * linters are development-only and are deliberately out of scope, as is the
 * Cloudflare Workers runtime itself.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFile(join(root, path), "utf8");
const manifest = JSON.parse(await read("legal/manifest.json"));
const pkg = JSON.parse(await read("package.json"));
const components = manifest.components;

const needsReview = (reason) =>
  new Error(`Legal inventory needs review: ${reason}`);

for (const [path, expected] of Object.entries(manifest.assetDigests)) {
  const actual = createHash("sha256")
    .update(await readFile(join(root, path)))
    .digest("hex");
  if (actual !== expected) throw needsReview(`asset changed: ${path}`);
}

const runtimeComponents = components.filter(
  (item) => item.scope === "npm runtime",
);
const inventoried = (name, version) =>
  runtimeComponents.some(
    (item) => item.name === name && item.version === version,
  );

for (const name of Object.keys(pkg.dependencies)) {
  const installed = JSON.parse(await read(`node_modules/${name}/package.json`));
  for (const dependency of Object.keys({
    ...installed.dependencies,
    ...installed.optionalDependencies,
  })) {
    const transitive = JSON.parse(
      await read(
        `node_modules/${name}/node_modules/${dependency}/package.json`,
      ).catch(() => read(`node_modules/${dependency}/package.json`)),
    );
    if (!inventoried(dependency, transitive.version))
      throw needsReview(
        `new transitive runtime dependency of ${name}: ${dependency}@${transitive.version}`,
      );
  }
  if (!inventoried(name, installed.version))
    throw needsReview(`${name}@${installed.version}`);
}
for (const item of runtimeComponents) {
  if (!Object.hasOwn(pkg.dependencies, item.name)) {
    // A transitive component stays inventoried only while something needs it,
    // so a dependency that was dropped does not leave a stale notice behind.
    let needed = false;
    for (const name of Object.keys(pkg.dependencies)) {
      const installed = JSON.parse(
        await read(`node_modules/${name}/package.json`),
      );
      if (
        Object.hasOwn(installed.dependencies ?? {}, item.name) ||
        Object.hasOwn(installed.optionalDependencies ?? {}, item.name)
      )
        needed = true;
    }
    if (!needed) throw needsReview(`${item.name} is no longer a dependency`);
  }
}

const sections = [
  `NOVAMIRA HQ ${pkg.version} — LEGAL AND THIRD-PARTY NOTICES`,
  `Inventory reviewed: ${manifest.reviewedAt}\n\n${manifest.coverage}`,
  "NOVAMIRA HQ\nCopyright © 2026 Ovation S.r.l.\nSPDX-License-Identifier: AGPL-3.0-or-later\nSource: https://github.com/use-novamira/novamira-hq\nA modified version of Novamira HQ that users interact with over a network must offer those users the Corresponding Source of that version (GNU AGPL-3.0, section 13). The source link of a running deployment is shown on its About page.\n\n" +
    (await read("LICENSE")),
  "SCOPE\nThis service bundles the npm runtime dependencies and serves the dashboard assets listed below. AI clients and hosting providers are separate products with their own notices. Development-only npm tools are not shipped. Trademarks remain the property of their respective owners; license notices do not imply endorsement.",
];
const texts = new Map();
for (const item of components) {
  sections.push(
    [
      `${item.name} — ${item.version}`,
      `Scope: ${item.scope}`,
      `License: ${item.license}`,
      `Source / terms: ${item.source}`,
      item.notes ?? "",
      `License texts: ${item.licenseFiles.join(", ") || "See brand terms above"}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  for (const path of item.licenseFiles) {
    if (!/^licenses\/[a-z0-9]+(?:[.-][a-z0-9]+)*\.txt$/.test(path))
      throw new Error(`Invalid legal text path: ${path}`);
    if (texts.has(path)) continue;
    const text = await read(`legal/${path}`).catch(() => "");
    if (text.trim().length < 100)
      throw new Error(`Missing legal text: ${path}`);
    texts.set(path, text);
  }
}
for (const [path, text] of texts) sections.push(`${path}\n\n${text.trimEnd()}`);

if (process.argv.includes("--check")) {
  process.stdout.write(
    `Legal inventory verified for ${components.length} component records.\n`,
  );
} else {
  const target = join(root, "dist/web/static/third-party-notices.txt");
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    sections.join("\n\n" + "=".repeat(78) + "\n\n") + "\n",
  );
  process.stdout.write(
    `Bundled legal notices for ${components.length} component records\n`,
  );
}
