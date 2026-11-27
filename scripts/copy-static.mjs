// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

// Put the dashboard's static assets where they are served from.
//
// `tsc` copies TypeScript output and nothing else, so two directories are
// assembled here:
//
// - `dist/web/static/`, next to the compiled modules. The contract tests read
//   the shipped assets from there.
// - `public/assets/`, the directory the Worker's assets binding serves under
//   `/assets/*` (after its session check). It is generated, gitignored, and
//   rebuilt from nothing on every run: a stale file from an older build must not
//   be deployed, so the target is removed first.
//
// `public/assets/` is the source tree's `src/web/static/` plus
// `third-party-notices.txt`, which `scripts/legal-notices.mjs` writes into
// `dist/web/static/` and the About page links as `/assets/third-party-notices.txt`.
// That script therefore runs BEFORE this one (see the `build` script).
//
// Without this step the dashboard ships with no stylesheet, no Datastar runtime
// and no fonts — a failure that shows up as a blank page in a browser rather than
// as a build error. The verification pass below turns it back into a build error:
// every asset the pages reference must exist and be non-empty in both places, and
// a missing one exits non-zero.
//
// The list is written out here on purpose: this script runs before (and
// independently of) the compiled output, and a check that imports the thing it
// is checking cannot fail in the interesting way. Nothing under `src/web/static/`
// is reformatted or rewritten; the files are copied byte for byte.

import { cp, mkdir, rm, stat } from "node:fs/promises";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { exit, stdout, stderr } from "node:process";

const source = fileURLToPath(new URL("../src/web/static/", import.meta.url));
const dist = fileURLToPath(new URL("../dist/web/static/", import.meta.url));
const assets = fileURLToPath(new URL("../public/assets/", import.meta.url));

const required = [
  "app.css",
  "datastar.js",
  "relative-time.js",
  "sites-filter.js",
  "ui-feedback.js",
  "novamira-hq-logo-white.svg",
  "fonts/montserrat-var.woff2",
  "fonts/montserrat-OFL.txt",
  "fonts/jetbrains-mono-var.woff2",
  "fonts/jetbrains-mono-OFL.txt",
];
const generated = ["third-party-notices.txt"];

await cp(source, dist, { recursive: true, force: true });

// Clean target, then the source assets, then the generated notices.
await rm(assets, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await cp(source, assets, { recursive: true, force: true });
try {
  await cp(
    new URL(generated[0], pathToFileURL(dist)),
    new URL(generated[0], pathToFileURL(assets)),
  );
} catch {
  // Reported below with every other missing file.
}

const missing = [];
const check = async (directory, label, names) => {
  for (const relative of names) {
    try {
      const info = await stat(new URL(relative, pathToFileURL(directory)));
      if (!info.isFile() || info.size === 0)
        missing.push(`${label}${relative}`);
    } catch {
      missing.push(`${label}${relative}`);
    }
  }
};
await check(dist, "dist/web/static/", required);
await check(assets, "public/assets/", [...required, ...generated]);

if (missing.length > 0) {
  stderr.write(
    `Missing dashboard assets:\n  ${missing.join("\n  ")}\n` +
      "(third-party-notices.txt comes from `node scripts/legal-notices.mjs`, which must run first.)\n",
  );
  exit(1);
}

stdout.write(
  `Copied ${required.length} dashboard assets to dist/web/static and ${required.length + generated.length} to public/assets\n`,
);
