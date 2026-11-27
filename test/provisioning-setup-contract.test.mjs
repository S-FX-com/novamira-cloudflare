// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Contract test for `provisionNovamira`, the Novamira setup service, driven
 * directly.
 *
 * These cases were harvested from the deleted `hosting novamira setup` command
 * suite: the command line is gone, but the service it wrapped is what the
 * dashboard and, later, the MCP setup tool call, so its provider sequence and
 * its refusals still need an executable contract. Each case asks for the same
 * thing the command line did, as a request field.
 *
 * Everything runs offline. The provider is a recording fake implementing
 * `ProviderClient`, keyed by the exact WP-CLI command line so a test can script
 * a whole multi-step setup without ordering guesswork, and the two outbound
 * non-provider requests (the canonical source HEAD and the one unauthenticated
 * compatibility read) go either to a literal `fetch` double or to a loopback
 * scripted fetch. No socket is opened.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { handoffData } from "../dist/provisioning/handoff.js";
import { PROTECTED_RESOURCE_PATH } from "../dist/provisioning/compatibility.js";
import { NOVAMIRA_DOWNLOAD_URL } from "../dist/provisioning/plugin.js";
import { PHP_VERSION_COMMAND } from "../dist/provisioning/phpcompat.js";
import {
  EXISTING_NOVAMIRA_COMMAND,
  EXISTING_AI_COMMAND,
  EXISTING_AI_DOMAIN_COMMAND,
} from "../dist/provisioning/existing.js";
import { provisionNovamira } from "../dist/provisioning/setup.js";

const SITE_URL = "https://example.com";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

function actionResult(overrides = {}) {
  return {
    provider: "kinsta",
    action: "wp-cli.run",
    status: 200,
    raw: null,
    ...overrides,
  };
}

/** A synchronous WP-CLI answer carrying `raw`. */
function sync(raw = null, overrides = {}) {
  return actionResult({ raw, ...overrides });
}

/** An asynchronous WP-CLI answer: an operation id to poll. */
function asyncOperation(operationId) {
  return actionResult({ status: 202, operationId });
}

function operationStatus(operationId, overrides = {}) {
  return {
    provider: "kinsta",
    operationId,
    status: 200,
    done: true,
    failed: false,
    raw: null,
    ...overrides,
  };
}

/**
 * A recording `ProviderClient`. WP-CLI answers are keyed by the exact command
 * line, and an unscripted command is an error rather than a default, so a test
 * that asserts "these commands and no others" cannot pass by accident.
 */
function fakeClient({
  wpCli = {},
  operations = {},
  observable,
  outputObservable,
  sites,
} = {}) {
  wpCli = {
    [EXISTING_NOVAMIRA_COMMAND]: sync({ data: { result: "[]" } }),
    [EXISTING_AI_DOMAIN_COMMAND]: sync({ data: { result: "[]" } }),
    ...wpCli,
  };
  const client = {
    provider: "kinsta",
    actionRequests: [],
    operationIds: [],
    listSitesCalls: [],

    async validate() {
      throw new Error("not used");
    },
    async listSites(options) {
      if (sites === undefined) throw new Error("not used");
      client.listSitesCalls.push(options);
      return sites;
    },
    async getSite() {
      throw new Error("not used");
    },
    async listEnvironments() {
      throw new Error("not used");
    },
    async read(request) {
      throw new Error(`unexpected read ${request.kind}`);
    },

    async action(request) {
      client.actionRequests.push(request);
      if (request.kind !== "run-wp-cli")
        throw new Error(`unexpected action ${request.kind}`);
      const command = request.body?.wp_command;
      assert.match(command, /^[A-Za-z0-9 '_./:=\-]+$/);
      if (!Object.hasOwn(wpCli, command))
        throw new Error(`unexpected wp-cli command ${JSON.stringify(command)}`);
      const answer = wpCli[command];
      return typeof answer === "function" ? answer() : answer;
    },

    async operationStatus(operationId) {
      client.operationIds.push(operationId);
      if (!Object.hasOwn(operations, operationId))
        throw new Error(`unknown operation ${operationId}`);
      return operations[operationId];
    },
  };
  if (observable !== undefined)
    client.wpCliResultsObservable = () => observable;
  if (outputObservable !== undefined)
    client.wpCliOutputObservable = () => outputObservable;
  /** Every WP-CLI command line the provider was asked to run, in order. */
  client.commands = () =>
    client.actionRequests.map((request) => request.body?.wp_command);
  return client;
}

/** The default Phase B script for a site that answers everything cleanly. */
function happyScript({
  siteUrl = SITE_URL,
  host = "example.com",
  source = NOVAMIRA_DOWNLOAD_URL,
} = {}) {
  return {
    [PHP_VERSION_COMMAND]: sync({ data: { result: "8.2.12" } }),
    "wp option get siteurl": sync({ data: { result: siteUrl } }),
    [`wp plugin install ${source}`]: sync(),
    "wp plugin status novamira": sync({ data: { result: "Status: Inactive" } }),
    "wp plugin activate novamira": sync(),
    "wp option get home": sync({ data: { result: siteUrl } }),
    "wp option update novamira_ai_abilities_enabled 1": sync(),
    [`wp option update novamira_ai_abilities_domain ${host}`]: sync(),
  };
}

/**
 * Kinsta's WP-CLI, as measured against the live API: every command is an
 * operation, a zero exit finishes it with no output at all, and a non-zero exit
 * fails it with a generic "Server Error" and no stderr. `commands` maps each
 * command line to whether it exits zero.
 */
function exitStatusOnly(commands) {
  const wpCli = {};
  const operations = {};
  for (const [command, succeeds] of Object.entries(commands)) {
    const id = `op:${command}`;
    wpCli[command] = asyncOperation(id);
    operations[id] = succeeds
      ? operationStatus(id, {
          message: "Running a WP CLI command successfully finished.",
          raw: {
            status: 200,
            message: "Running a WP CLI command successfully finished.",
          },
        })
      : operationStatus(id, {
          status: 500,
          done: false,
          failed: true,
          message: "Operation failed! Please refer to `data` for more details.",
          raw: {
            status: 500,
            message:
              "Operation failed! Please refer to `data` for more details.",
            data: { status: 500, message: "Server Error" },
          },
        });
  }
  return { wpCli, operations, outputObservable: false };
}

/** One Kinsta site whose environment `env-1` has `primaryDomain`. */
function sitesWithEnvironment(primaryDomain) {
  return [
    {
      id: "site-1",
      name: "site",
      displayName: "Site",
      status: "live",
      environments: [
        {
          id: "env-other",
          name: "live",
          displayName: "Live",
          isBlocked: false,
          isPremium: false,
          primaryDomain: "other.example",
        },
        {
          id: "env-1",
          name: "staging",
          displayName: "Staging",
          isBlocked: false,
          isPremium: false,
          ...(primaryDomain === undefined ? {} : { primaryDomain }),
        },
      ],
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Compatibility fixtures                                                     */
/* -------------------------------------------------------------------------- */

/**
 * `protected_resource_document()` from
 * `novamira/includes/oauth/endpoints/discovery.php`, over
 * `novamira_server_compatibility()` from `novamira/includes/compatibility.php`.
 */
function metadataDocument(siteUrl, block = {}) {
  return {
    resource: `${siteUrl}/wp-json/mcp/novamira-oauth`,
    authorization_servers: [siteUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp"],
    novamira: {
      plugin_version: "1.11.1",
      rest_api_version: 1,
      wordpress_version: "6.9",
      minimum_wordpress_version: "6.9",
      features: {
        abilities_bearer_auth: true,
        agent_context: true,
        rest_skills: true,
        generalized_execution_shim: true,
      },
      ...block,
    },
  };
}

function httpResponse({ status = 200, body = "", headers = {} } = {}) {
  const lower = new Map(
    Object.entries(headers).map(([name, value]) => [
      name.toLowerCase(),
      String(value),
    ]),
  );
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower.get(name.toLowerCase()) ?? null },
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

/** A recording `HttpFetch` routed by `${method} ${url}`. */
function routedFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, init });
    const route = routes[`${method} ${url}`] ?? routes[url];
    if (route === undefined)
      throw new Error(`unexpected fetch ${method} ${url}`);
    if (typeof route === "function") return route(calls.length);
    return route;
  };
  impl.calls = calls;
  return impl;
}

/** Serve the canonical document for `siteUrl` and nothing else. */
function servingMetadata(siteUrl, block = {}) {
  return routedFetch({
    [`GET ${siteUrl}${PROTECTED_RESOURCE_PATH}`]: httpResponse({
      body: metadataDocument(siteUrl, block),
    }),
  });
}

/** A `fetch` seam that fails the test if anything reaches it. */
function forbiddenFetch() {
  const impl = async (url) => {
    throw new Error(`the fetch seam must not be used: ${url}`);
  };
  impl.calls = [];
  return impl;
}

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Run the service the way a job does: injected seams. The source HEAD check is
 * off unless a case turns it on, so most cases need no outbound request.
 */
function setup(client, request, fetchImpl) {
  return provisionNovamira(
    {
      client,
      hostingProfile: "prod",
      fetch: fetchImpl,
      report: () => undefined,
    },
    {
      validateSource: false,
      intervalSeconds: 5,
      timeoutSeconds: 300,
      ...request,
    },
  );
}

/** The outcome as `{ ok, data, warnings }` or `{ ok: false, error }`. */
async function run(client, request, fetchImpl) {
  try {
    const result = await setup(client, request, fetchImpl);
    return {
      ok: true,
      result,
      data: handoffData(result),
      warnings: result.warnings.map((warning) => warning.code),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

/* -------------------------------------------------------------------------- */
/* Existing installations                                                     */
/* -------------------------------------------------------------------------- */

test("existing Novamira is preserved unless abilities activation is explicitly requested", async () => {
  for (const enable of [false, true]) {
    const client = fakeClient({
      wpCli: {
        ...happyScript(),
        [EXISTING_NOVAMIRA_COMMAND]: sync({
          data: {
            result: JSON.stringify([
              { name: "novamira", version: "1.11.1", status: "active" },
            ]),
          },
        }),
        [EXISTING_AI_COMMAND]: sync({ data: { result: "[]" } }),
        "wp plugin status novamira": sync({
          data: { result: "Status: Active" },
        }),
      },
    });
    const outcome = await run(
      client,
      {
        envId: "env",
        compatCheck: false,
        ...(enable ? { aiAbilities: true } : {}),
      },
      forbiddenFetch(),
    );
    assert.equal(outcome.ok, true, String(outcome.error));
    assert.equal(
      client
        .commands()
        .some((command) => command.startsWith("wp plugin install")),
      false,
    );
    assert.equal(
      client
        .commands()
        .includes("wp option update novamira_ai_abilities_enabled 1"),
      enable,
    );
    assert.equal(outcome.data.ai_abilities.enabled, enable);
  }
});

test("an unsupported old Novamira is refused and never replaced", async () => {
  const client = fakeClient({
    wpCli: {
      ...happyScript(),
      [EXISTING_NOVAMIRA_COMMAND]: sync({
        data: {
          result: JSON.stringify([
            { name: "novamira", version: "1.0.0", status: "active" },
          ]),
        },
      }),
    },
  });
  // Setup has no force: an old installation is reported, never overwritten.
  const outcome = await run(client, { envId: "env" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "server_unsupported");
  assert.deepEqual(client.commands(), [
    PHP_VERSION_COMMAND,
    EXISTING_NOVAMIRA_COMMAND,
  ]);
});

test("an existing abilities domain mismatch is reported without rewriting the setting", async () => {
  const client = fakeClient({
    wpCli: {
      ...happyScript(),
      [EXISTING_NOVAMIRA_COMMAND]: sync({
        data: {
          result: JSON.stringify([
            { name: "novamira", version: "1.11.1", status: "active" },
          ]),
        },
      }),
      [EXISTING_AI_COMMAND]: sync({
        data: {
          result: JSON.stringify([
            { option_name: "novamira_ai_abilities_enabled", option_value: "1" },
          ]),
        },
      }),
      [EXISTING_AI_DOMAIN_COMMAND]: sync({
        data: {
          result: JSON.stringify([
            {
              option_name: "novamira_ai_abilities_domain",
              option_value: "other.example",
            },
          ]),
        },
      }),
    },
  });
  const outcome = await run(
    client,
    { envId: "env", compatCheck: false },
    forbiddenFetch(),
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.equal(outcome.data.ai_abilities.enabled, false);
  assert.equal(outcome.data.ai_abilities.domain, "other.example");
  assert.equal(
    client.commands().some((command) => command.startsWith("wp option update")),
    false,
  );
});

/* -------------------------------------------------------------------------- */
/* The provider sequence                                                      */
/* -------------------------------------------------------------------------- */

test("a default run issues exactly the Phase B sequence and hands off", async () => {
  // The whole flow with only an environment: the alias resolves to the
  // canonical download endpoint, that endpoint is HEAD-checked, the site URL is
  // discovered from `wp option get home`, and the compatibility document is
  // read from the discovered URL. The site is a public https host reached
  // through a scripted fetch: no socket is opened, and a loopback or http site
  // is refused before any of this (see the refusal cases below).
  const base = "https://site.example.test";
  const sourceChecks = [];
  const siteRequests = [];
  const client = fakeClient({
    wpCli: happyScript({
      siteUrl: base,
      host: "site.example.test",
      source: NOVAMIRA_DOWNLOAD_URL,
    }),
  });
  const outcome = await run(
    client,
    { envId: "env-abc123", validateSource: true },
    async (target, init = {}) => {
      const method = init.method ?? "GET";
      if (target === NOVAMIRA_DOWNLOAD_URL) {
        sourceChecks.push({ method, url: target });
        return httpResponse({ status: 405 });
      }
      siteRequests.push({ method, url: target });
      if (target === `${base}${PROTECTED_RESOURCE_PATH}`)
        return httpResponse({ body: metadataDocument(base) });
      return httpResponse({ status: 404 });
    },
  );
  assert.equal(outcome.ok, true, String(outcome.error));

  // The provider sequence, exactly, in order. The install line carries no
  // `--activate`: activation is deferred to an observable call of its own.
  assert.deepEqual(client.commands(), [
    PHP_VERSION_COMMAND,
    EXISTING_NOVAMIRA_COMMAND,
    "wp option get siteurl",
    `wp plugin install ${NOVAMIRA_DOWNLOAD_URL}`,
    "wp plugin status novamira",
    "wp plugin activate novamira",
    "wp option get home",
    "wp option update novamira_ai_abilities_enabled 1",
    "wp option update novamira_ai_abilities_domain site.example.test",
  ]);
  for (const command of client.commands())
    assert.doesNotMatch(command, /--activate(-network)?\b/);
  assert.deepEqual(sourceChecks, [
    { method: "HEAD", url: NOVAMIRA_DOWNLOAD_URL },
  ]);
  assert.deepEqual(siteRequests, [
    { method: "GET", url: `${base}${PROTECTED_RESOURCE_PATH}` },
  ]);

  assert.deepEqual(outcome.data, {
    hosting_profile: "prod",
    env: "env-abc123",
    url: base,
    plugin: {
      slug: "novamira",
      source: NOVAMIRA_DOWNLOAD_URL,
      version: "1.11.1",
      activated: true,
      network_activated: false,
    },
    ai_abilities: { enabled: true, domain: "site.example.test" },
    compatibility: {
      status: "supported",
      metadata_url: `${base}${PROTECTED_RESOURCE_PATH}`,
      plugin_version: "1.11.1",
      rest_api_version: 1,
      wordpress_version: "6.9",
      minimum_wordpress_version: "6.9",
      features: {
        abilities_bearer_auth: true,
        agent_context: true,
        rest_skills: true,
        generalized_execution_shim: true,
      },
    },
    ready: true,
    next_step: {
      tool: "novamira",
      command: ["novamira", "auth", "login", base],
      command_line: `novamira auth login ${base}`,
    },
  });
});

test("a site WordPress reports on loopback, plain http or a non-443 port stops setup before any site request", async () => {
  // The provider says the site's home URL is something this service cannot or
  // must not reach. The run fails at the site-URL step with usage_error, and
  // the site is never contacted: the compatibility read is not attempted.
  for (const home of [
    "http://127.0.0.1:8080",
    "http://localhost",
    "https://localhost",
    "http://staging.example.com",
    "https://site.example.test:8443",
    "https://10.0.0.5",
  ]) {
    const client = fakeClient({
      wpCli: happyScript({ siteUrl: home, host: "x" }),
    });
    const fetchImpl = forbiddenFetch();
    const outcome = await run(client, { envId: "env-1" }, fetchImpl);
    assert.equal(outcome.ok, false, home);
    assert.equal(outcome.error.code, "usage_error", home);
    assert.deepEqual(fetchImpl.calls, [], `${home}: no request was made`);
  }
});

test("the site URL comes from WordPress; a url smuggled into the request is ignored", async () => {
  const client = fakeClient({ wpCli: happyScript() });
  const http = servingMetadata(SITE_URL);
  // `url`, `source`, `force`, `pluginVersion` and `ignoreRequirements` were
  // removed from the request: a caller that still sends them changes nothing,
  // least of all which host the shared service contacts.
  const outcome = await run(
    client,
    {
      envId: "env-1",
      url: "https://evil.example",
      source: "https://evil.example/novamira.zip",
      force: true,
      pluginVersion: "0.0.1",
      ignoreRequirements: true,
    },
    http,
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.equal(client.commands().includes("wp option get home"), true);
  assert.deepEqual(
    http.calls.map((call) => call.url),
    [`${SITE_URL}${PROTECTED_RESOURCE_PATH}`],
  );
  assert.equal(outcome.data.url, SITE_URL);
  for (const command of client.commands()) {
    assert.doesNotMatch(
      command,
      /evil\.example|--force|--version|--ignore-requirements/,
    );
  }
  assert.equal(
    outcome.data.plugin.source,
    NOVAMIRA_DOWNLOAD_URL,
    "only the official package is installed",
  );
});

test("skipping the DB-backed preflight skips the siteurl probe", async () => {
  const client = fakeClient({ wpCli: happyScript() });
  const outcome = await run(
    client,
    { envId: "env-1", preflight: false },
    servingMetadata(SITE_URL),
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.equal(client.commands().includes("wp option get siteurl"), false);
  assert.equal(client.commands()[0], PHP_VERSION_COMMAND);
});

test("skipping the compatibility check never touches the site and says so", async () => {
  // The escape hatch is honest: skipped, not silently downgraded.
  const client = fakeClient({ wpCli: happyScript() });
  const http = forbiddenFetch();
  const outcome = await run(
    client,
    { envId: "env-1", compatCheck: false },
    http,
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.equal(http.calls.length, 0);
  assert.deepEqual(outcome.data.compatibility, {
    status: "skipped",
    metadata_url: null,
    plugin_version: null,
    rest_api_version: null,
    wordpress_version: null,
    minimum_wordpress_version: null,
    features: null,
  });
  assert.equal(outcome.data.ready, null);
  assert.equal(outcome.data.plugin.version, null);
  assert.deepEqual(outcome.warnings, ["compatibility_not_checked"]);
});

/* -------------------------------------------------------------------------- */
/* A provider that reports only exit status (Kinsta)                          */
/* -------------------------------------------------------------------------- */

test("a provider that reports only exit status is set up without reading any output", async () => {
  // No PHP read (WordPress refuses the install itself below Novamira's Requires
  // PHP), presence and activation probed by exit status, the site URL taken from
  // the environment's primary domain, and the public compatibility read as the
  // proof that everything landed.
  const client = fakeClient({
    ...exitStatusOnly({
      "wp plugin is-installed novamira": false,
      "wp option get siteurl": true,
      [`wp plugin install ${NOVAMIRA_DOWNLOAD_URL}`]: true,
      "wp plugin is-active novamira": false,
      "wp plugin activate novamira": true,
      "wp option update novamira_ai_abilities_enabled 1": true,
      "wp option update novamira_ai_abilities_domain example.com": true,
    }),
    sites: sitesWithEnvironment("example.com"),
  });
  const outcome = await run(
    client,
    { envId: "env-1" },
    servingMetadata(SITE_URL),
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.deepEqual(client.commands(), [
    "wp plugin is-installed novamira",
    "wp option get siteurl",
    `wp plugin install ${NOVAMIRA_DOWNLOAD_URL}`,
    "wp plugin is-active novamira",
    "wp plugin activate novamira",
    "wp option update novamira_ai_abilities_enabled 1",
    "wp option update novamira_ai_abilities_domain example.com",
  ]);
  assert.deepEqual(client.listSitesCalls, [{ includeEnvironments: true }]);
  assert.equal(outcome.data.url, SITE_URL);
  assert.equal(outcome.data.plugin.activated, true);
  assert.deepEqual(outcome.data.ai_abilities, {
    enabled: true,
    domain: "example.com",
  });
  assert.equal(outcome.data.ready, true);
});

test("an existing installation behind exit-status-only WP-CLI is preserved and proven by the public read", async () => {
  const client = fakeClient({
    ...exitStatusOnly({
      "wp plugin is-installed novamira": true,
      "wp plugin is-active novamira": true,
    }),
    sites: sitesWithEnvironment("example.com"),
  });
  const outcome = await run(
    client,
    { envId: "env-1" },
    servingMetadata(SITE_URL),
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  // Nothing installed, activated or rewritten.
  assert.deepEqual(client.commands(), [
    "wp plugin is-installed novamira",
    "wp plugin is-active novamira",
  ]);
  // The discovery document is served only while AI Abilities are enabled for
  // this domain, so the read that passed is what proves the setting.
  assert.deepEqual(outcome.data.ai_abilities, {
    enabled: true,
    domain: "example.com",
  });
  assert.equal(outcome.data.ready, true);
  assert.deepEqual(outcome.warnings, []);
});

test("unread AI Abilities on an existing installation are reported unverified when the public read is skipped", async () => {
  const client = fakeClient({
    ...exitStatusOnly({
      "wp plugin is-installed novamira": true,
      "wp plugin is-active novamira": true,
    }),
    sites: sitesWithEnvironment("example.com"),
  });
  const outcome = await run(
    client,
    { envId: "env-1", compatCheck: false },
    forbiddenFetch(),
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.deepEqual(outcome.data.ai_abilities, {
    enabled: false,
    domain: null,
  });
  assert.deepEqual(outcome.warnings, [
    "compatibility_not_checked",
    "ai_abilities_not_checked",
  ]);
});

/* -------------------------------------------------------------------------- */
/* The PHP gate runs first                                                    */
/* -------------------------------------------------------------------------- */

test("PHP below 8 fails before anything is installed", async () => {
  // Go's ordering property: exactly one command is issued.
  const client = fakeClient({
    wpCli: { [PHP_VERSION_COMMAND]: sync({ data: { result: "7.4.33" } }) },
  });
  const outcome = await run(client, { envId: "env-1" }, forbiddenFetch());
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "server_unsupported");
  assert.match(outcome.error.message, /7\.4\.33/);
  assert.equal(outcome.error.details.check, "php.version");
  assert.deepEqual(client.commands(), [PHP_VERSION_COMMAND]);
});

test("PHP output HQ cannot read is a provider_error", async () => {
  // Unreadable text, and an empty WP-CLI result. Both mean the provider did not
  // answer, which is not the site's fault.
  for (const raw of [{ data: { result: "no version here" } }, null]) {
    const client = fakeClient({
      wpCli: { [PHP_VERSION_COMMAND]: sync(raw) },
    });
    const outcome = await run(client, { envId: "env-1" }, forbiddenFetch());
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, "provider_error");
    assert.equal(outcome.error.details.command, PHP_VERSION_COMMAND);
    assert.deepEqual(client.commands(), [PHP_VERSION_COMMAND]);
  }
});

/* -------------------------------------------------------------------------- */
/* The boundary rule                                                          */
/* -------------------------------------------------------------------------- */

test("setup issues no application-password command and names no site credential", async () => {
  // HQ creates no WordPress user and captures no Application Password: the
  // exact set of WP-CLI commands the provider was asked to run, and a result
  // that carries nothing the boundary rule deleted.
  const client = fakeClient({ wpCli: happyScript() });
  const outcome = await run(
    client,
    { envId: "env-1" },
    servingMetadata(SITE_URL),
  );
  assert.equal(outcome.ok, true, String(outcome.error));
  assert.deepEqual(client.commands(), [
    PHP_VERSION_COMMAND,
    EXISTING_NOVAMIRA_COMMAND,
    "wp option get siteurl",
    `wp plugin install ${NOVAMIRA_DOWNLOAD_URL}`,
    "wp plugin status novamira",
    "wp plugin activate novamira",
    "wp option get home",
    "wp option update novamira_ai_abilities_enabled 1",
    "wp option update novamira_ai_abilities_domain example.com",
  ]);
  for (const command of client.commands()) {
    assert.doesNotMatch(command, /application-password/);
    assert.doesNotMatch(command, /\bwp user\b/);
  }
  const serialized = JSON.stringify(outcome.data);
  for (const forbidden of [
    "application-password",
    "application_password",
    "site_profile",
    "credential",
    "rest_url",
    "config_path",
    "username",
  ])
    assert.doesNotMatch(serialized, new RegExp(forbidden, "i"), forbidden);
});
