// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The deploy preflight: `bun run deploy` runs it first and refuses to deploy
 * while the shipped placeholders are still in `wrangler.jsonc`.
 *
 *   node scripts/preflight.mjs [--config path/to/wrangler.jsonc]
 *
 * `wrangler.jsonc` ships with obvious placeholders (`hq.example.com`, an
 * all-zero tenant and client id, no custom-domain route) so a fork cannot be
 * deployed by accident against somebody else's identity provider, and so that
 * `wrangler deploy --dry-run` still validates the file. A real deployment sets:
 *
 * - `vars.PUBLIC_ORIGIN`: the `https://` origin the service is served on;
 * - `vars.ENTRA_TENANT_ID` and `vars.ENTRA_CLIENT_ID`: the Entra directory and
 *   the app registration (both GUIDs);
 * - a `routes` entry whose custom-domain `pattern` is exactly that origin's host
 *   (`workers_dev` and preview URLs are off, so without a route nothing can
 *   reach the Worker).
 *
 * It also checks what a wrong edit would silently break: the Durable Object
 * and its binding, the OAuth KV binding, the assets binding, the three required
 * secrets and the two compatibility flags the design depends on. It reads no
 * secret and talks to nothing: it only parses the file.
 *
 * `checkWranglerConfig` is exported for the unit test. Exit status: 0 when
 * there is nothing to fix, 1 with one line per problem otherwise.
 */

import { readFileSync } from "node:fs";
import process from "node:process";
import { URL, fileURLToPath, pathToFileURL } from "node:url";

/** Remove `//` and block comments (string-aware) and trailing commas, then parse. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next;
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      index += 2;
      while (
        index < text.length &&
        !(text[index] === "*" && text[index + 1] === "/")
      )
        index += 1;
      index += 1;
    } else {
      out += char;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ZERO_GUID = "00000000-0000-0000-0000-000000000000";
const PLACEHOLDER_HOSTS = [
  /(^|\.)example\.(com|org|net)$/iu,
  /\.(example|test|invalid|localhost)$/iu,
  /^localhost$/iu,
];
const REQUIRED_SECRETS = [
  "ENTRA_CLIENT_SECRET",
  "SESSION_SIGNING_KEY",
  "MASTER_KEY_V1",
];
const REQUIRED_FLAGS = [
  "nodejs_compat_do_not_populate_process_env",
  "global_fetch_strictly_public",
];

function routePatterns(config) {
  const entries = [
    ...(Array.isArray(config.routes) ? config.routes : []),
    ...(config.route === undefined ? [] : [config.route]),
  ];
  return entries
    .map((entry) =>
      typeof entry === "string"
        ? { pattern: entry, customDomain: false }
        : {
            pattern: entry?.pattern,
            customDomain: entry?.custom_domain === true,
          },
    )
    .filter((entry) => typeof entry.pattern === "string");
}

/**
 * @param {Record<string, any>} config the parsed wrangler.jsonc
 * @returns {string[]} one human sentence per problem; empty when deployable
 */
export function checkWranglerConfig(config) {
  const problems = [];
  const vars = config.vars ?? {};

  // PUBLIC_ORIGIN
  let host;
  const origin = vars.PUBLIC_ORIGIN;
  if (typeof origin !== "string" || origin === "") {
    problems.push("vars.PUBLIC_ORIGIN is not set.");
  } else {
    let url;
    try {
      url = new URL(origin);
    } catch {
      url = undefined;
    }
    if (url === undefined || url.protocol !== "https:") {
      problems.push("vars.PUBLIC_ORIGIN must be an https:// origin.");
    } else if (url.origin !== origin) {
      problems.push(
        "vars.PUBLIC_ORIGIN must be an origin only (no path, query or trailing slash).",
      );
    } else if (
      PLACEHOLDER_HOSTS.some((pattern) => pattern.test(url.hostname))
    ) {
      problems.push(
        `vars.PUBLIC_ORIGIN is still the placeholder (${origin}). Set it to the https origin the service is served on.`,
      );
    } else {
      host = url.host;
    }
  }

  // Entra ids
  for (const name of ["ENTRA_TENANT_ID", "ENTRA_CLIENT_ID"]) {
    const value = vars[name];
    if (typeof value !== "string" || value === "") {
      problems.push(`vars.${name} is not set.`);
    } else if (value === ZERO_GUID) {
      problems.push(
        `vars.${name} is still the all-zero placeholder. Set it from the Entra app registration.`,
      );
    } else if (!GUID.test(value)) {
      problems.push(`vars.${name} must be a GUID.`);
    }
  }
  if (
    typeof vars.ENTRA_TENANT_ID === "string" &&
    vars.ENTRA_TENANT_ID !== "" &&
    vars.ENTRA_TENANT_ID !== ZERO_GUID &&
    vars.ENTRA_TENANT_ID === vars.ENTRA_CLIENT_ID
  ) {
    problems.push(
      "vars.ENTRA_TENANT_ID and vars.ENTRA_CLIENT_ID are the same value: one of them is wrong.",
    );
  }

  // The custom-domain route for that origin.
  if (host !== undefined) {
    const routes = routePatterns(config);
    const match = routes.find(
      (route) => route.customDomain && route.pattern === host,
    );
    if (match === undefined) {
      problems.push(
        `No custom-domain route for ${host}. Add "routes": [{ "pattern": "${host}", "custom_domain": true }]: workers.dev and preview URLs are off, so without it nothing can reach the Worker.`,
      );
    }
  }
  if (config.workers_dev !== false) {
    problems.push('"workers_dev" must be false.');
  }
  if (config.preview_urls !== false) {
    problems.push('"preview_urls" must be false.');
  }

  // Source link (AGPL section 13).
  if (typeof vars.SOURCE_URL === "string" && vars.SOURCE_URL !== "") {
    try {
      if (new URL(vars.SOURCE_URL).protocol !== "https:") throw new Error("x");
    } catch {
      problems.push("vars.SOURCE_URL must be an https:// URL.");
    }
  }

  // Structure a wrong edit would silently break.
  const doBinding = config.durable_objects?.bindings?.find(
    (binding) => binding.name === "WORKSPACE",
  );
  if (doBinding?.class_name !== "Workspace") {
    problems.push(
      'The Durable Object binding "WORKSPACE" (class "Workspace") is missing.',
    );
  }
  const exported = config.exports?.Workspace;
  if (exported?.type !== "durable-object" || exported?.storage !== "sqlite") {
    problems.push(
      'exports.Workspace must be { "type": "durable-object", "storage": "sqlite" }.',
    );
  }
  if (config.migrations !== undefined) {
    problems.push(
      'Do not mix "migrations" with "exports": the Durable Object is declared through exports.',
    );
  }
  if (!config.kv_namespaces?.some((kv) => kv.binding === "OAUTH_KV")) {
    problems.push('The KV binding "OAUTH_KV" is missing.');
  }
  if (
    config.assets?.binding !== "ASSETS" ||
    config.assets?.run_worker_first !== true
  ) {
    problems.push(
      'assets must bind "ASSETS" with "run_worker_first": true (the Worker gates every asset).',
    );
  }
  for (const secret of REQUIRED_SECRETS) {
    if (!config.secrets?.required?.includes(secret)) {
      problems.push(`secrets.required must list ${secret}.`);
    }
  }
  for (const flag of REQUIRED_FLAGS) {
    if (!config.compatibility_flags?.includes(flag)) {
      problems.push(`compatibility_flags must include ${flag}.`);
    }
  }
  if (config.triggers?.crons !== undefined) {
    problems.push(
      "No cron triggers: the job scheduler runs from the Durable Object alarm.",
    );
  }
  return problems;
}

function main() {
  const flag = process.argv.indexOf("--config");
  const path =
    flag === -1
      ? fileURLToPath(new URL("../wrangler.jsonc", import.meta.url))
      : process.argv[flag + 1];
  let config;
  try {
    config = parseJsonc(readFileSync(path, "utf8"));
  } catch (error) {
    process.stderr.write(
      `preflight: cannot read ${String(path)}: ${error instanceof Error ? error.message : "unknown error"}\n`,
    );
    process.exit(1);
  }
  const problems = checkWranglerConfig(config);
  if (problems.length === 0) {
    process.stdout.write("preflight: wrangler.jsonc is ready to deploy.\n");
    return;
  }
  process.stderr.write(
    `preflight: refusing to deploy. ${String(problems.length)} problem${problems.length === 1 ? "" : "s"} in ${String(path)}:\n` +
      problems.map((problem) => `  - ${problem}`).join("\n") +
      "\nEdit wrangler.jsonc and run the deploy again.\n",
  );
  process.exit(1);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
