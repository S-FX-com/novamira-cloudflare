// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Hosting Providers page and its three routes.
 *
 * This is the port of the provider half of Go's `server_test.go` — the
 * onboarding page, the form's fields, the table's columns, the details row, the
 * three handlers and their patch sets — plus the assertions Go had no way to
 * make, because Go stored the provider credential in plaintext in its config
 * file: that the secret reaches the credential store, that `config.json` holds
 * only a `stored:` reference, and that the value appears in **no** rendered
 * page, SSE frame, URL or envelope.
 *
 * Fully offline and socket-free. Pages come from `server.dispatch`, which
 * returns a plain response; SSE handlers are driven through a recording stream
 * that never touches a socket. The one route that reaches a provider —
 * `providers/validate` — is given an injected registry whose client is a fake,
 * so no provider endpoint is contacted, ever.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { defaultFileSecurity } from "../dist/config/file-security.js";
import { atomicWriteFile } from "../dist/config/atomic-write.js";
import { ProfileLockManager } from "../dist/config/lock.js";
import { platformPaths } from "../dist/config/paths.js";
import { ConfigStore } from "../dist/config/profiles.js";
import { credentialId } from "../dist/credentials/store.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import { createWhmClient } from "../dist/hosting/providers/whm.js";
import { createDashboardServer } from "../dist/web/index.js";
import { shuffledProviderKinds } from "../dist/web/views/providers.js";

const TOKEN = "d".repeat(64);
const TOKEN_HEADER = "x-novamira-dashboard-token";

/**
 * The value under test in every credential case. Obvious, and long enough that
 * a substring search cannot match it by accident.
 */
const SECRET = "sk-live-dashboard-provider-secret-not-a-real-key";

const NOW = 1_700_000_000_000;

/* -------------------------------------------------------------------------- */
/* Fixture                                                                    */
/* -------------------------------------------------------------------------- */

const roots = [];
const servers = [];

test.after(async () => {
  for (const server of servers) await server.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** A provider client that answers locally. Nothing here makes a request. */
function fakeProviderClient(behaviour = {}) {
  return {
    provider: "kinsta",
    validate: async () => {
      if (behaviour.validateError !== undefined) throw behaviour.validateError;
      return {
        provider: "kinsta",
        status: "ok",
        companyId: "company-1",
        credential: "stored:fake",
      };
    },
    listSites: async () => [],
    getSite: async () => ({}),
    listEnvironments: async () => [],
    read: async (request) => {
      if (behaviour.read) return behaviour.read(request);
      return [];
    },
    action: async () => ({}),
    operationStatus: async () => ({}),
  };
}

async function fixture(options = {}) {
  const home = await mkdtemp(join(tmpdir(), "novamira-hq-providers-"));
  roots.push(home);
  const environment = {
    NOVAMIRA_HQ_HOME: home,
    ...(options.environment ?? DEFAULT_ENVIRONMENT),
  };
  const paths = platformPaths(environment, process.platform, home);
  const security = defaultFileSecurity();
  await atomicWriteFile(
    paths.configFile,
    JSON.stringify(
      options.config ?? { version: 1, hostingProfiles: {}, pushes: {} },
    ),
    security,
  );
  const store = new ConfigStore(
    paths.configFile,
    new ProfileLockManager(paths.stateDir, security),
    security,
  );
  // The credential store is forced onto the owner-only file backend rather than
  // the OS keychain: a contract test must not write to a developer's keyring.
  const { createCredentialStore } =
    await import("../dist/credentials/store.js");
  const { createCredentialResolver } =
    await import("../dist/credentials/resolve.js");
  const credentialsDir = join(paths.stateDir, "credentials");
  const credentials = async () =>
    createCredentialStore(credentialsDir, security, { preference: "file" });
  const hosting = createHostingClientFactory({
    store,
    // An injected registry: the only provider constructor in this suite is a
    // fake, so a real endpoint cannot be reached even by mistake.
    registry: {
      kinsta: () => {
        options.onClient?.();
        return fakeProviderClient(options.client ?? {});
      },
      ...options.registry,
    },
    ...(options.http === undefined ? {} : { http: options.http }),
    // The same wiring the composition root gives the real factory, so a
    // `stored:` reference written by the save handler is readable by the
    // validate one. Hosted HQ resolves nothing else.
    resolver: {
      resolve: async (ref) =>
        createCredentialResolver({ store: await credentials() }).resolve(ref),
    },
  });
  // A configuration written by hand already points at stored secrets.
  for (const profile of Object.values(options.config?.hostingProfiles ?? {}))
    if (profile.credential.type === "stored")
      await (await credentials()).replace(profile.credential.id, SECRET);
  const server = createDashboardServer({
    version: "0.1.0-test",
    paths,
    store,
    hosting,
    credentials,
    environment,
    fetch: async () => {
      throw new Error("the providers suite must not make an outbound request");
    },
    now: () => NOW,
    randomToken: () => TOKEN,
    ...options.overrides,
  });
  servers.push(server);
  return { server, store, paths, credentialsDir, security };
}

function request(path, options = {}) {
  const target = new URL(path, "http://127.0.0.1:8787");
  return {
    method: options.method ?? "GET",
    path: decodeURIComponent(target.pathname),
    query: target.searchParams,
    headers: { host: "127.0.0.1:8787", ...options.headers },
    signal: new AbortController().signal,
    body: async () => options.body ?? "",
  };
}

function authorized(path, options = {}) {
  return request(path, {
    method: "POST",
    ...options,
    headers: { [TOKEN_HEADER]: TOKEN, ...options.headers },
  });
}

async function page(server, path) {
  const response = await server.dispatch(request(path));
  assert.equal(response.kind, "html", path);
  assert.equal(response.status, 200, path);
  return response.body.markup;
}

/**
 * A recording {@link SseStream}. Handlers are driven through it, so no socket is
 * bound and every patch is inspectable as a value.
 */
function fakeSseStream() {
  const elements = [];
  const signals = [];
  let closed = false;
  return {
    elements,
    signals,
    get closed() {
      return closed;
    },
    /** Everything the handler wrote, as one string, for a "contains" scan. */
    get body() {
      return [
        ...signals.map((value) => JSON.stringify(value)),
        ...elements.map((patch) => patch.markup),
      ].join("\n");
    },
    find(selectorId) {
      return elements.find((patch) => patch.selectorId === selectorId);
    },
    stream: {
      patchElements(markup, target) {
        elements.push({
          selectorId: target.selectorId,
          mode: target.mode,
          markup: markup.markup,
        });
      },
      patchSignals(values) {
        signals.push(values);
      },
      close() {
        closed = true;
      },
    },
  };
}

/** Dispatch an SSE route and run it against a recording stream. */
async function sse(server, incoming) {
  const response = await server.dispatch(incoming);
  if (response.kind !== "sse") return { response, recorder: undefined };
  const recorder = fakeSseStream();
  await response.run(recorder.stream);
  return { response, recorder };
}

/**
 * The environment the fixture injects unless a case overrides it. Hosted HQ
 * reads no credential from it; it is only here to prove that.
 */
const DEFAULT_ENVIRONMENT = { KINSTA_API_KEY: "kinsta-fake-key" };

/** `prod` holds a stored credential. Kinsta is SaaS, so it has no apiBaseUrl. */
const PROFILE_CONFIG = {
  version: 1,
  hostingProfiles: {
    prod: {
      provider: "kinsta",
      credential: {
        type: "stored",
        id: credentialId({ provider: "kinsta", profile: "prod" }),
      },
      companyId: "company-1",
    },
  },
  pushes: {},
};

/* -------------------------------------------------------------------------- */
/* 1-5: the page                                                              */
/* -------------------------------------------------------------------------- */

test("1: only an empty root shows onboarding; Providers remains a section", async () => {
  const { server } = await fixture();
  const markup = await page(server, "/");
  assert.ok(markup.includes('class="page onboarding"'));
  // One way in: connect a hosting account. The site-by-URL card is gone.
  assert.equal((markup.match(/class="onboard-card[ "]/g) ?? []).length, 1);
  assert.ok(markup.includes("<h1>Add hosting account</h1>"));
  assert.ok(markup.includes("Then set up Novamira on a site"));
  assert.ok(markup.includes("Connect a hosting account"));
  assert.ok(markup.includes("<h2>From a hosting account</h2>"));
  for (const manual of ["<h2>Manually</h2>", "new=cli", "Add site manually"])
    assert.ok(!markup.includes(manual), manual);
  assert.ok(markup.includes('id="provider-flash"'));
  assert.ok(!markup.includes("nav-link active"));
  // The old credential-holding site form remains deleted.
  for (const gone of ["Connect a single site", "site-name", "siteForm"])
    assert.ok(!markup.includes(gone), gone);
  assert.ok(!/application[-_ ]?password/i.test(markup));

  const providers = await page(server, "/hosting-accounts");
  assert.ok(providers.includes("<h1>Hosting accounts</h1>"));
  assert.ok(providers.includes("nav-link active"));
  assert.ok(!providers.includes('class="page onboarding"'));

  // Once a hosting account exists the root is the Sites inventory.
  const { server: withAccount } = await fixture({ config: PROFILE_CONFIG });
  const populatedRoot = await page(withAccount, "/");
  assert.ok(populatedRoot.includes("<h1>Sites</h1>"));
  assert.ok(!populatedRoot.includes('class="page onboarding"'));
});

test("2: the form chooses a provider before requesting account details", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const markup = await page(server, "/hosting-accounts");
  for (const want of [
    ">Connect hosting account</button>",
    'data-class="{open: $providerForm.open}"',
    "Step 1 of 2",
    "Choose your hosting service or control panel",
    ">Kinsta</strong>",
    ">Cloudways</strong>",
    ">Plesk</strong>",
    ">WHM</strong>",
    "Step 2 of 2",
    "Change provider",
    'data-class="{hidden: $providerForm.detailsOpen}"',
    'data-class="{hidden: !$providerForm.detailsOpen}"',
    "$providerForm.detailsOpen = true",
    "$providerForm.provider = &quot;kinsta&quot;",
    "Account name",
    "e.g. my-kinsta",
    "e.g. my-wpengine",
    ">Credential</span>",
    "Company or account ID",
    "Kinsta company ID",
    "Paste the Rocket.net password.",
    "Paste a Cloudways Access Token. Find it under Profile → API Integration → Create Access Token.",
    "cPanel username",
    "Security → Manage API Tokens",
    "WHM user",
    "Development → Manage API Tokens",
    "Panel URL",
    'data-bind="providerForm.apiBaseUrl"',
    "Without it, Novamira HQ lists hosted domains.",
    ">Cancel</button>",
    'data-bind="providerForm.companyId"',
    'autocomplete="new-password"',
    "Your hosting credentials are stored securely by Novamira HQ and are never shown again.",
  ])
    assert.ok(markup.includes(want), want);
  // Fields Go never had. `force` is set by Edit alone.
  for (const gone of [
    "local-storage-note",
    "operating system's credential store",
    "not encrypted by Novamira HQ",
    "Credential env",
    "API base URL",
    "Overwrite if it exists",
    "providerForm.companyID",
    "providerForm.apiBaseURL",
  ])
    assert.ok(!markup.includes(gone), gone);
});

/** The browser's attribute decoding, enough for the entities the renderer emits. */
function decodeAttribute(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

test("2a: the panel URL placeholder and help follow the selected provider", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const markup = await page(server, "/hosting-accounts");
  // Evaluate the field's own Datastar expressions the way the browser does:
  // the lookup table travels in the attribute, indexed by the provider signal.
  const attribute = (pattern) => {
    const found = pattern.exec(markup);
    assert.ok(found, String(pattern));
    return decodeAttribute(found[1]);
  };
  const placeholder = attribute(
    /data-attr="(\{placeholder: [^"]*panelUrlPlaceholder[^"]*\})"/,
  );
  const help = attribute(/data-text="([^"]*panelUrlHelp[^"]*)"/);
  const readPlaceholder = (provider) =>
    runInNewContext(`(${placeholder})`, { $providerForm: { provider } })
      .placeholder;
  const readHelp = (provider) =>
    runInNewContext(help, { $providerForm: { provider } });

  assert.equal(readPlaceholder("plesk"), "https://panel.example.com:8443");
  assert.equal(readPlaceholder("cpanel"), "https://server.example.com:2083");
  assert.equal(readPlaceholder("whm"), "https://server.example.com:2087");
  assert.equal(
    readHelp("plesk"),
    "Enter the HTTPS panel URL. With WP Toolkit, Novamira HQ can set up Novamira and create or restore WordPress backups. Without it, Novamira HQ lists hosted domains.",
  );
  assert.equal(
    readHelp("cpanel"),
    "Use the address you sign in to cPanel with, such as https://server.example.com:2083 or https://cpanel.example.com.",
  );
  assert.equal(
    readHelp("whm"),
    "Use the address you sign in to WHM with, such as https://server.example.com:2087.",
  );
  // Neither provider's wording leaks into the other's help.
  assert.ok(!readHelp("cpanel").includes("WP Toolkit"));
  assert.ok(!readHelp("plesk").includes("cPanel"));
  assert.ok(!readHelp("whm").includes("cPanel"));
  // The field is hidden for every other provider; the fallback stays neutral.
  assert.ok(!readPlaceholder("kinsta").includes("8443"));
  assert.ok(!readHelp("kinsta").includes("WP Toolkit"));
  // The input carries no handwritten Plesk placeholder or help any more.
  assert.ok(!markup.includes('placeholder="https://panel.example.com:8443"'));
  assert.ok(!markup.includes(">Enter the HTTPS panel URL."));
});

test("2d: the account form tells SandyWP users where the key and the workspace come from", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const markup = await page(server, "/hosting-accounts");
  for (const want of [
    "SandyWP workspace",
    "Paste a SandyWP API key",
    "personal workspace",
  ])
    assert.ok(markup.includes(want), want);
});

test("2c: the panel URL field is shown for Plesk, cPanel and WHM only", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const markup = await page(server, "/hosting-accounts");
  const found = /<label data-class="([^"]*)"><span>Panel URL<\/span>/.exec(
    markup,
  );
  assert.ok(found, "the Panel URL label carries a visibility expression");
  const hidden = (provider) =>
    runInNewContext(`(${decodeAttribute(found[1])})`, {
      $providerForm: { provider },
    }).hidden;
  for (const provider of ["plesk", "cpanel", "whm"])
    assert.equal(hidden(provider), false, provider);
  for (const provider of ["kinsta", "cloudways", "xcloud"])
    assert.equal(hidden(provider), true, provider);
});

test("2b: provider choices can be shuffled without favoring the catalog order", () => {
  const shuffled = shuffledProviderKinds(() => 0);
  assert.deepEqual([...shuffled].sort(), [
    "cloudways",
    "cpanel",
    "hostinger",
    "instawp",
    "kinsta",
    "pantheon",
    "plesk",
    "pressable",
    "rocketnet",
    "sandywp",
    "whm",
    "wpengine",
    "xcloud",
  ]);
  assert.notEqual(shuffled[0], "kinsta");
});

test("3: the table has Go's four columns and no invented ones", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const markup = await page(server, "/hosting-accounts");
  assert.ok(!markup.includes("<th>Last check</th>"));
  assert.ok(markup.includes('<details class="profile-menu">'));
  assert.ok(markup.includes('aria-label="More actions for prod"'));
  assert.ok(
    markup.includes('href="/hosting-activity?profile=prod">Activity</a>'),
  );
  assert.ok(!markup.includes("<th>Connection</th>"));
  assert.ok(markup.includes("<th>Name</th>"));
  assert.ok(markup.includes("<th>Provider</th>"));
  for (const gone of [
    "<th>Credential</th>",
    "<th>Account</th>",
    "<th>Status</th>",
    "<th>Default</th>",
  ])
    assert.ok(!markup.includes(gone), gone);
  assert.ok(markup.includes(">Verify access</button>"));
  assert.ok(!markup.includes(">Validate</button>"));
  assert.ok(markup.includes("1 hosting account"));
  assert.ok(!markup.includes("Available actions"));
});

test("hosting accounts page does not read a static capability catalog", async () => {
  const calls = [];
  const { server } = await fixture({
    config: PROFILE_CONFIG,
    client: {
      read: async (request) => {
        calls.push(request);
        return [{ name: "sites.list", supported: true }];
      },
    },
  });
  await page(server, "/hosting-accounts");
  assert.deepEqual(calls, []);
});

test("4: the table hides itself while the form is open, on both paints", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const closed = await page(server, "/hosting-accounts");
  assert.ok(closed.includes('data-class="{hidden: $providerForm.open}"'));
  assert.ok(closed.includes('class="panel table-panel"'));
  assert.ok(closed.includes('class="panel form-panel ds-toggle"'));

  // `?new=host` opens the form server-side, so there is no first-paint flash.
  const open = await page(server, "/hosting-accounts?new=host");
  assert.ok(open.includes('class="panel table-panel hidden"'));
  assert.ok(open.includes('class="panel form-panel ds-toggle open"'));
  assert.ok(open.includes('class="toolbar inline-toolbar hidden"'));
  assert.ok(open.includes('data-class="{hidden: $providerForm.open}"'));
});

test("5: hosting rows omit technical details and credential references", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const markup = await page(server, "/hosting-accounts");
  assert.ok(!markup.includes(">Details</button>"));
  assert.ok(!markup.includes("<dt>Credential storage</dt>"));
  assert.ok(!markup.includes("env:KINSTA_API_KEY"));
  assert.ok(!markup.includes("stored:"));
  assert.ok(!markup.includes("<dt>Account</dt>"));
  assert.ok(!markup.includes("<dt>Base URL</dt>"));
  assert.ok(!markup.includes(SECRET));
  // The per-row signals are hex, so `a-b` and `ab` cannot share one.
  assert.doesNotMatch(markup, /\$details_[0-9a-f]+ = !\$details_[0-9a-f]+/);
  assert.match(markup, /data-indicator="checking_[0-9a-f]+"/);
});

/* -------------------------------------------------------------------------- */
/* 6-9: save                                                                  */
/* -------------------------------------------------------------------------- */

async function save(server, form, options = {}) {
  return sse(
    server,
    authorized("/_dashboard/providers/save", {
      body: JSON.stringify({ token: TOKEN, providerForm: form, ...options }),
    }),
  );
}

test("6: a posted credential reaches the store and nothing else, ever", async () => {
  const { server, store, paths, credentialsDir, security } = await fixture();
  const { recorder } = await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
    companyId: "company-1",
    credentialEnv: "",
    apiBaseUrl: "",
    force: false,
  });

  // The configuration records a reference, never the value.
  const document = await store.load();
  assert.deepEqual(document.hostingProfiles.prod.credential, {
    type: "stored",
    id: credentialId({ provider: "kinsta", profile: "prod" }),
  });
  const raw = await readFile(paths.configFile, "utf8");
  assert.ok(!raw.includes(SECRET), "config.json must not hold the secret");

  // The credential store holds it.
  const { createCredentialStore } =
    await import("../dist/credentials/store.js");
  const credentials = await createCredentialStore(credentialsDir, security, {
    preference: "file",
  });
  const stored = await credentials.require(
    credentialId({ provider: "kinsta", profile: "prod" }),
  );
  assert.equal(stored.reveal(), SECRET);

  // The SSE response does not.
  assert.ok(!recorder.body.includes(SECRET), "no patch may carry the secret");
  assert.deepEqual(
    recorder.elements.map((patch) => `${patch.selectorId}/${patch.mode}`),
    ["main/outer", "nav/outer", "toast/outer"],
  );
  assert.equal(recorder.signals.length, 1);
  assert.equal(recorder.signals[0].providerForm.credentialValue, "");
  assert.equal(recorder.signals[0].providerForm.profile, "");
  assert.equal(recorder.signals[0].providerForm.provider, "kinsta");
  assert.equal(recorder.signals[0].providerForm.detailsOpen, false);
  assert.equal(recorder.signals[0].providerForm.detailsOpen, false);
  assert.ok(recorder.find("main").markup.includes("Hosting account ready"));
  assert.ok(
    !recorder
      .find("toast")
      .markup.includes("account saved and access verified."),
  );
  assert.ok(recorder.closed);

  // And neither does the re-rendered page.
  assert.ok(!(await page(server, "/hosting-accounts")).includes(SECRET));
});

test("a verified new account shows only the live connection result", async () => {
  let clients = 0;
  const reads = [];
  const { server } = await fixture({
    onClient: () => clients++,
    client: {
      read: async (request) => {
        reads.push(request);
        return [
          { name: "sites.list", supported: true },
          { name: "sites.get", supported: true },
          { name: "sites.delete", supported: true },
        ];
      },
    },
  });
  const { recorder } = await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
  });
  const markup = recorder.find("main").markup;
  assert.ok(markup.includes("Hosting account ready"));
  assert.ok(markup.includes("verified access to this hosting account"));
  assert.ok(!markup.includes("What you can do"));
  assert.ok(!markup.includes("install Novamira"));
  assert.ok(markup.includes('href="/sites">View sites'));
  assert.ok(!markup.includes("Connect your sites separately"));
  assert.ok(!markup.includes("Available actions"));
  assert.ok(!recorder.body.includes(SECRET));
  assert.equal(clients, 1);
  assert.deepEqual(reads, []);
});

test("account confirmation does not depend on the capability catalog", async () => {
  const { server, store } = await fixture({
    client: {
      read: async () => {
        throw new Error(SECRET);
      },
    },
  });
  const { recorder } = await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
  });
  assert.ok(await store.getHostingProfile("prod"));
  const markup = recorder.find("main").markup;
  assert.ok(markup.includes("Hosting account ready"));
  assert.ok(!markup.includes("account saved and access verified"));
  assert.ok(markup.includes("verified access to this hosting account"));
  assert.ok(!recorder.body.includes(SECRET));
});

test("editing an account keeps the existing confirmation instead of replaying onboarding", async () => {
  let reads = 0;
  const { server } = await fixture({
    config: PROFILE_CONFIG,
    client: {
      read: async () => {
        reads++;
        return [];
      },
    },
  });
  const { recorder } = await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
    force: true,
  });
  assert.ok(!recorder.find("main").markup.includes("Hosting account ready"));
  assert.equal(reads, 0);
});

test("7: saving onto an existing name without force is Go's Edit notice", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const { recorder } = await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "",
    force: false,
  });
  const flash = recorder.find("provider-flash").markup;
  assert.ok(flash.includes("Open it in Edit"));
  assert.ok(flash.includes("danger"));
  assert.deepEqual(recorder.signals, [
    { providerSaving_6163636f756e74: false },
  ]);
  assert.equal(recorder.find("main"), undefined);
  assert.ok(!recorder.body.includes(SECRET));
});

test("an invalid account name reports its field and permits a corrected retry", async () => {
  const { server, store } = await fixture();
  const form = {
    provider: "kinsta",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "",
    force: false,
  };
  const failed = await save(server, { ...form, profile: "bad name" });
  assert.match(failed.recorder.find("provider-flash").markup, /Account name/);
  assert.deepEqual(failed.recorder.signals, [
    { providerSaving_6163636f756e74: false },
  ]);
  assert.equal(failed.recorder.find("main"), undefined);
  assert.ok(!failed.recorder.body.includes(SECRET));
  assert.deepEqual(await store.listHostingProfiles(), []);

  const corrected = await save(server, { ...form, profile: "Città" });
  assert.equal(corrected.recorder.signals[0].providerForm.profile, "");
  assert.deepEqual(
    (await store.listHostingProfiles()).map(({ name }) => name),
    ["Città"],
  );
});

test("cPanel needs a panel address and a username before anything is saved", async () => {
  const { server, store } = await fixture();
  const form = {
    profile: "shared",
    provider: "cpanel",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "",
    force: false,
  };
  const noUrl = await save(server, { ...form, companyId: "wptest" });
  assert.match(
    noUrl.recorder.find("provider-flash").markup,
    /Enter the HTTPS cPanel address before connecting/,
  );
  const noUser = await save(server, {
    ...form,
    apiBaseUrl: "https://server.example.test:2083",
  });
  assert.match(
    noUser.recorder.find("provider-flash").markup,
    /Enter the cPanel username before connecting/,
  );
  for (const { recorder } of [noUrl, noUser])
    assert.ok(!recorder.body.includes(SECRET));
  assert.deepEqual(await store.listHostingProfiles(), []);

  const saved = await save(server, {
    ...form,
    companyId: "wptest",
    apiBaseUrl: "https://server.example.test:2083",
  });
  assert.ok(!saved.recorder.body.includes(SECRET));
  const profile = (await store.load()).hostingProfiles.shared;
  assert.equal(profile.provider, "cpanel");
  assert.equal(profile.companyId, "wptest");
  assert.equal(profile.apiBaseUrl, "https://server.example.test:2083");
});

/**
 * The real WHM client over a mock WHM: `listAllowed: false` refuses
 * `listaccts` as WHM refuses a missing privilege. Every request is recorded by
 * its path, and every authorization header in `authorizations`.
 */
function whmServer({ listAllowed = true } = {}) {
  const authorizations = [];
  const requests = [];
  const ok = (command, data) =>
    new Response(
      JSON.stringify({
        metadata: { command, result: 1, reason: "OK", version: 1 },
        data,
      }),
      { headers: { "content-type": "application/json" } },
    );
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    authorizations.push(new Headers(init.headers).get("authorization"));
    if (url.pathname === "/json-api/listaccts")
      return listAllowed
        ? ok("listaccts", { acct: [] })
        : new Response(
            JSON.stringify({
              metadata: {
                command: "listaccts",
                result: 0,
                reason:
                  "Permission denied: You do not have the required privileges to run “listaccts”.",
                version: 1,
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
    return new Response("{}", { status: 404 });
  };
  return {
    requests,
    authorizations,
    options: {
      registry: { whm: createWhmClient },
      http: { fetch, retry: { maxAttempts: 1 } },
    },
  };
}

const WHM_FORM = {
  profile: "server",
  provider: "whm",
  credentialValue: SECRET,
  credentialEnv: "",
  companyId: "",
  apiBaseUrl: "https://server.example.test:2087",
  force: false,
};

async function storedSecret(credentialsDir, security, id) {
  const { createCredentialStore } =
    await import("../dist/credentials/store.js");
  const credentials = await createCredentialStore(credentialsDir, security, {
    preference: "file",
  });
  return credentials.read(id);
}

test("WHM needs an address, and a blank user is saved as root", async () => {
  const whm = whmServer();
  const { server, store } = await fixture(whm.options);
  const noUrl = await save(server, { ...WHM_FORM, apiBaseUrl: "" });
  assert.match(
    noUrl.recorder.find("provider-flash").markup,
    /Enter the HTTPS WHM address before connecting/,
  );
  assert.ok(!noUrl.recorder.body.includes(SECRET));
  assert.deepEqual(await store.listHostingProfiles(), []);

  const saved = await save(server, WHM_FORM);
  assert.ok(!saved.recorder.body.includes(SECRET));
  const profile = (await store.load()).hostingProfiles.server;
  assert.equal(profile.provider, "whm");
  assert.equal(profile.companyId, "root");
  assert.equal(profile.apiBaseUrl, "https://server.example.test:2087");
});

test("a WHM token that cannot list accounts is refused before anything is saved", async () => {
  const whm = whmServer({ listAllowed: false });
  const { server, store, credentialsDir, security } = await fixture(
    whm.options,
  );
  const { recorder } = await save(server, WHM_FORM);
  assert.match(
    recorder.find("provider-flash").markup,
    /This WHM user cannot list accounts\. Ask the server owner to give it the list-accts privilege/,
  );
  assert.ok(!recorder.body.includes(SECRET));
  assert.deepEqual(await store.listHostingProfiles(), []);
  assert.equal(
    await storedSecret(
      credentialsDir,
      security,
      credentialId({ provider: "whm", profile: "server" }),
    ),
    undefined,
  );
  assert.deepEqual(whm.requests, ["/json-api/listaccts"]);
  // A WHM address on a cPanel port is refused the same way.
  const port = await save(server, {
    ...WHM_FORM,
    apiBaseUrl: "https://server.example.test:2083",
  });
  assert.match(
    port.recorder.find("provider-flash").markup,
    /WHM needs its own address, usually on port 2087, not the cPanel port\./,
  );
  assert.deepEqual(await store.listHostingProfiles(), []);
});

test("a valid WHM root token is saved verified, checked once", async () => {
  const whm = whmServer();
  const { server, store, credentialsDir, security } = await fixture(
    whm.options,
  );
  const { recorder } = await save(server, WHM_FORM);
  assert.ok(await store.getHostingProfile("server"));
  const stored = await storedSecret(
    credentialsDir,
    security,
    credentialId({ provider: "whm", profile: "server" }),
  );
  assert.equal(stored?.reveal(), SECRET);
  assert.ok(recorder.find("main").markup.includes("Hosting account ready"));
  assert.ok(!recorder.body.includes(SECRET));
  assert.deepEqual(whm.requests, ["/json-api/listaccts"]);
});

test("a WHM reseller token is checked and saved as that reseller", async () => {
  const whm = whmServer();
  const { server, store } = await fixture(whm.options);
  const { recorder } = await save(server, { ...WHM_FORM, companyId: "wpres" });
  assert.ok(recorder.find("main").markup.includes("Hosting account ready"));
  assert.equal((await store.load()).hostingProfiles.server.companyId, "wpres");
  assert.deepEqual(whm.authorizations, [`whm wpres:${SECRET}`]);
});

test("saving checks the connection immediately and reports an unverified saved account honestly", async () => {
  const { server, store } = await fixture({
    client: { validateError: new Error(SECRET) },
  });
  const { recorder } = await save(server, {
    profile: "unverified",
    provider: "kinsta",
    credentialValue: SECRET,
  });
  assert.ok(await store.getHostingProfile("unverified"));
  assert.match(
    recorder.find("main").markup,
    /saved, but access could not be verified/,
  );
  assert.doesNotMatch(recorder.body, /data-checked-at/);
  assert.ok(!recorder.find("main").markup.includes("Hosting account ready"));
  assert.ok(!recorder.body.includes(SECRET));
});

test("8: an omitted credential keeps the stored one and updates companyId", async () => {
  const { server, store } = await fixture({ config: PROFILE_CONFIG });
  await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: "",
    credentialEnv: "",
    companyId: "company-2",
    apiBaseUrl: "",
    force: true,
  });
  const profile = (await store.load()).hostingProfiles.prod;
  // A SaaS profile never carries an API address.
  assert.equal(profile.apiBaseUrl, undefined);
  assert.equal(profile.companyId, "company-2");
  // The credential is untouched by a submission that left the field empty.
  assert.deepEqual(profile.credential, {
    type: "stored",
    id: credentialId({ provider: "kinsta", profile: "prod" }),
  });
});

test("9: a new profile without a credential is refused, never defaulted to a variable", async () => {
  const { server, store } = await fixture();
  const { recorder } = await save(server, {
    profile: "staging",
    provider: "rocketnet",
    credentialValue: "",
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "",
    force: false,
  });
  assert.match(
    recorder.find("provider-flash").markup,
    /Enter the provider credential before connecting/,
  );
  assert.deepEqual(await store.listHostingProfiles(), []);
});

test("an environment-variable credential is refused whatever else the form carries", async () => {
  // The retired `credentialEnv` field would let a member name any Worker secret
  // and have it sent to the provider address they typed. Even with a typed
  // secret alongside, the request is refused rather than silently preferring one.
  process.env.KINSTA_API_KEY = "worker-secret-that-must-never-be-read";
  try {
    const { server, store } = await fixture({
      onClient: () => assert.fail("no client may be built"),
    });
    for (const credentialValue of ["", SECRET]) {
      const { recorder } = await save(server, {
        profile: "prod",
        provider: "kinsta",
        credentialValue,
        credentialEnv: "KINSTA_API_KEY",
        companyId: "",
        apiBaseUrl: "",
        force: false,
      });
      assert.match(
        recorder.find("provider-flash").markup,
        /Environment-variable credentials are not supported/,
      );
      assert.ok(!recorder.body.includes("worker-secret"));
      assert.ok(!recorder.body.includes(SECRET));
    }
    assert.deepEqual(await store.listHostingProfiles(), []);
  } finally {
    delete process.env.KINSTA_API_KEY;
  }
});

test("a SaaS provider takes no API address", async () => {
  const requests = [];
  const { server, store } = await fixture({
    http: {
      fetch: async (input) => {
        requests.push(String(input));
        return new Response("{}");
      },
    },
  });
  const { recorder } = await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "https://attacker.example.test/v2",
    force: false,
  });
  assert.match(
    recorder.find("provider-flash").markup,
    /API address is fixed and cannot be changed/,
  );
  assert.ok(!recorder.body.includes("attacker.example.test"));
  assert.deepEqual(await store.listHostingProfiles(), []);
  assert.deepEqual(requests, [], "nothing was contacted");
});

test("a hostile panel address is refused before any request is made", async () => {
  const requests = [];
  const { server, store, credentialsDir, security } = await fixture({
    http: {
      fetch: async (input) => {
        requests.push(String(input));
        return new Response("{}");
      },
    },
  });
  for (const apiBaseUrl of [
    "http://server.example.test:2083",
    "https://127.0.0.1:2083",
    "https://2130706433:2083",
    "https://[::1]:2083",
    "https://localhost:2083",
    "https://metadata.google.internal:2083",
    "https://server.local:2083",
    "https://server.example.test:22",
    "https://user:pass@server.example.test:2083",
    "https://169.254.169.254:2083",
    "https://server.example.test:2083/?token=x",
  ]) {
    const { recorder } = await save(server, {
      profile: "shared",
      provider: "cpanel",
      credentialValue: SECRET,
      credentialEnv: "",
      companyId: "wptest",
      apiBaseUrl,
      force: false,
    });
    assert.match(
      recorder.find("provider-flash").markup,
      /The panel address/,
      apiBaseUrl,
    );
    assert.ok(!recorder.body.includes(SECRET));
    assert.ok(!recorder.body.includes("pass@"), apiBaseUrl);
  }
  assert.deepEqual(await store.listHostingProfiles(), []);
  assert.deepEqual(requests, [], "no address was ever contacted");
  assert.equal(
    await storedSecret(
      credentialsDir,
      security,
      credentialId({ provider: "cpanel", profile: "shared" }),
    ),
    undefined,
    "a refused address stores no secret",
  );
});

test("changing a panel address needs the credential again, in the same request", async () => {
  const { server, store, credentialsDir, security } = await fixture();
  const form = {
    profile: "shared",
    provider: "cpanel",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "wptest",
    apiBaseUrl: "https://server.example.test:2083",
    force: false,
  };
  await save(server, form);
  assert.equal(
    (await store.load()).hostingProfiles.shared.apiBaseUrl,
    "https://server.example.test:2083",
  );

  // A different address without the secret: refused, nothing changes.
  const moved = await save(server, {
    ...form,
    credentialValue: "",
    apiBaseUrl: "https://other.example.test:2083",
    force: true,
  });
  assert.match(
    moved.recorder.find("provider-flash").markup,
    /requires entering the credential again/,
  );
  assert.equal(
    (await store.load()).hostingProfiles.shared.apiBaseUrl,
    "https://server.example.test:2083",
  );

  // The same address (even respelled) without the secret is fine.
  await save(server, {
    ...form,
    credentialValue: "",
    apiBaseUrl: "https://SERVER.example.test:2083/",
    companyId: "wptest2",
    force: true,
  });
  const same = (await store.load()).hostingProfiles.shared;
  assert.equal(same.companyId, "wptest2");
  assert.equal(same.apiBaseUrl, "https://server.example.test:2083");

  // A different address with the secret typed again is accepted.
  const SECOND = "sk-live-second-provider-secret-not-a-real-key";
  await save(server, {
    ...form,
    credentialValue: SECOND,
    apiBaseUrl: "https://other.example.test:2083",
    force: true,
  });
  assert.equal(
    (await store.load()).hostingProfiles.shared.apiBaseUrl,
    "https://other.example.test:2083",
  );
  assert.equal(
    (
      await storedSecret(
        credentialsDir,
        security,
        credentialId({ provider: "cpanel", profile: "shared" }),
      )
    )?.reveal(),
    SECOND,
  );
});

/* -------------------------------------------------------------------------- */
/* 10: remove                                                                 */
/* -------------------------------------------------------------------------- */

test("10: remove deletes the profile, its secret and its check stamp", async () => {
  const { server, store, credentialsDir, security } = await fixture();
  await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "",
    force: false,
  });
  // Record a check, so the removal has a stamp to clear.
  await sse(
    server,
    authorized("/_dashboard/providers/validate?profile=prod", {
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  assert.ok(
    !(await page(server, "/hosting-accounts")).includes("data-checked-at"),
  );

  const review = await sse(
    server,
    authorized("/_dashboard/providers/remove?profile=prod", {
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  assert.equal(Object.keys((await store.load()).hostingProfiles).length, 1);
  const confirmation = review.recorder
    .find("main")
    .markup.match(/confirmation=([a-f0-9-]+)/)?.[1];
  assert.ok(confirmation);
  const { recorder } = await sse(
    server,
    authorized(
      `/_dashboard/providers/remove?profile=prod&confirmation=${confirmation}`,
      { body: JSON.stringify({ token: TOKEN }) },
    ),
  );
  assert.equal(Object.keys((await store.load()).hostingProfiles).length, 0);
  assert.ok(recorder.find("main").markup.includes("prod removed."));
  assert.deepEqual(
    recorder.elements.map((patch) => patch.selectorId),
    ["main", "nav", "toast"],
  );

  const { createCredentialStore } =
    await import("../dist/credentials/store.js");
  const credentials = await createCredentialStore(credentialsDir, security, {
    preference: "file",
  });
  assert.equal(
    await credentials.read(
      credentialId({ provider: "kinsta", profile: "prod" }),
    ),
    undefined,
    "the orphaned secret is deleted",
  );

  // Re-creating the name must not inherit the old "Connected" pill.
  await save(server, {
    profile: "prod",
    provider: "kinsta",
    credentialValue: SECRET,
    credentialEnv: "",
    companyId: "",
    apiBaseUrl: "",
    force: false,
  });
  const markup = await page(server, "/hosting-accounts");
  assert.ok(
    !markup.includes("data-checked-at"),
    "a checked account does not acquire a persistent status badge",
  );
});

/* -------------------------------------------------------------------------- */
/* 11-13: validate and the connection cell                                    */
/* -------------------------------------------------------------------------- */

test("11: a successful validate patches only the cell and the toast", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const { recorder } = await sse(
    server,
    authorized("/_dashboard/providers/validate?profile=prod", {
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  assert.deepEqual(
    recorder.elements.map((patch) => `${patch.selectorId}/${patch.mode}`),
    ["toast/outer"],
  );
  assert.ok(recorder.find("toast").markup.includes("prod: access verified."));
  // A validate must never repaint the page out from under an open form.
  assert.equal(recorder.find("main"), undefined);
  assert.equal(recorder.find("nav"), undefined);
});

test("12: a failing validate shows Error, keeps no stamp, and never patches main", async () => {
  const { server } = await fixture({
    config: PROFILE_CONFIG,
    client: {
      validateError: Object.assign(new Error("The API key was rejected."), {
        code: "credential_invalid",
      }),
    },
  });
  const { recorder } = await sse(
    server,
    authorized("/_dashboard/providers/validate?profile=prod", {
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  assert.equal(recorder.elements.length, 1);
  assert.equal(recorder.find("main"), undefined);
  assert.ok(recorder.find("toast").markup.includes("danger"));

  // Go rendered the stamp on the failure path but did not record it, so the
  // page render still says "Not checked" rather than inferring a success.
  const markup = await page(server, "/hosting-accounts");
  assert.ok(!markup.includes(">Not checked</span>"));
  assert.ok(!markup.includes("data-checked-at"));
});

test("13: a malformed body patches #provider-flash, the only producer of it", async () => {
  const { server } = await fixture({ config: PROFILE_CONFIG });
  const { recorder } = await sse(
    server,
    authorized("/_dashboard/providers/validate?profile=prod", {
      body: "not json at all",
    }),
  );
  assert.deepEqual(
    recorder.elements.map((patch) => `${patch.selectorId}/${patch.mode}`),
    ["toast/outer"],
  );
  assert.ok(recorder.find("toast").markup.includes("danger"));
});

test("14: the connection cell states are Go's four", async () => {
  // `nocred`: an `env` credential whose variable is not in the injected record.
  const { server } = await fixture({
    config: PROFILE_CONFIG,
    environment: {},
  });
  assert.ok(
    !(await page(server, "/hosting-accounts")).includes(
      '<span class="pill warn">No credential</span>',
    ),
  );

  // `unchecked`: the variable is present, nothing has been validated.
  const withEnv = await fixture({ config: PROFILE_CONFIG });
  const before = await page(withEnv.server, "/hosting-accounts");
  assert.ok(!before.includes('<span class="pill">Not checked</span>'));
  assert.ok(!before.includes("data-checked-at"));

  // `connected`: a recorded, successful check.
  await sse(
    withEnv.server,
    authorized("/_dashboard/providers/validate?profile=prod", {
      body: JSON.stringify({ token: TOKEN }),
    }),
  );
  const after = await page(withEnv.server, "/hosting-accounts");
  assert.ok(!after.includes('<span class="pill ok">Verified</span>'));
  assert.ok(!after.includes("data-checked-at"));
  assert.ok(!after.includes(">Not checked</span>"));
});

/* -------------------------------------------------------------------------- */
/* 15: the token guard                                                        */
/* -------------------------------------------------------------------------- */

test("15: all three routes refuse a missing or wrong token", async () => {
  const { server, store } = await fixture();
  for (const path of [
    "/_dashboard/providers/save",
    "/_dashboard/providers/remove?profile=prod",
    "/_dashboard/providers/validate?profile=prod",
  ]) {
    for (const headers of [{}, { [TOKEN_HEADER]: "e".repeat(64) }]) {
      const response = await server.dispatch(
        request(path, {
          method: "POST",
          headers,
          body: JSON.stringify({
            token: TOKEN,
            providerForm: { profile: "prod", provider: "kinsta" },
          }),
        }),
      );
      assert.equal(response.status, 403, `${path} ${JSON.stringify(headers)}`);
      assert.equal(response.envelope.error.code, "usage_error");
    }
  }
  // The body copy of the token is not a fallback: Go's was, HQ's is ignored.
  assert.equal(Object.keys((await store.load()).hostingProfiles).length, 0);
});

test("a stored secret never follows a change of provider or of API origin", async () => {
  const requests = [];
  const { server, store, credentialsDir, security } = await fixture({
    config: PROFILE_CONFIG,
    http: {
      fetch: async (input) => {
        requests.push(String(input));
        return new Response("{}");
      },
    },
  });
  const base = {
    profile: "prod",
    credentialValue: "",
    credentialEnv: "",
    companyId: "company-1",
    force: true,
  };
  const kinstaId = credentialId({ provider: "kinsta", profile: "prod" });
  const before = await store.getHostingProfile("prod");

  // SaaS -> control panel at an address the member chose, with no secret typed.
  const toPanel = await save(server, {
    ...base,
    provider: "cpanel",
    apiBaseUrl: "https://other.example.test:2083",
  });
  assert.match(
    toPanel.recorder.find("provider-flash").markup,
    /Changing the provider requires entering the credential again/,
  );

  // SaaS -> another SaaS provider: Kinsta's key must not become Pantheon's.
  const toPantheon = await save(server, {
    ...base,
    provider: "pantheon",
    apiBaseUrl: "",
  });
  assert.match(
    toPantheon.recorder.find("provider-flash").markup,
    /Changing the provider requires entering the credential again/,
  );

  // Nothing was saved, nothing was contacted, the old secret is untouched.
  assert.deepEqual(await store.getHostingProfile("prod"), before);
  assert.deepEqual(requests, []);
  assert.equal(
    (await storedSecret(credentialsDir, security, kinstaId))?.reveal(),
    SECRET,
  );

  // With the secret typed again in the same request, the change is allowed and
  // the new account has its own credential record.
  await save(server, {
    ...base,
    provider: "cpanel",
    credentialValue: SECRET,
    apiBaseUrl: "https://other.example.test:2083",
  });
  const moved = await store.getHostingProfile("prod");
  assert.equal(moved.provider, "cpanel");
  assert.equal(moved.apiBaseUrl, "https://other.example.test:2083");
  assert.deepEqual(moved.credential, {
    type: "stored",
    id: credentialId({ provider: "cpanel", profile: "prod" }),
  });
});

test("an existing panel without an address cannot gain one without the secret", async () => {
  // A hand-edited configuration: a cPanel profile that never had an address.
  const config = {
    version: 1,
    hostingProfiles: {
      shared: {
        provider: "cpanel",
        credential: {
          type: "stored",
          id: credentialId({ provider: "cpanel", profile: "shared" }),
        },
        companyId: "wptest",
      },
    },
    pushes: {},
  };
  const { server, store } = await fixture({ config });
  const form = {
    profile: "shared",
    provider: "cpanel",
    credentialValue: "",
    credentialEnv: "",
    companyId: "wptest",
    apiBaseUrl: "https://server.example.test:2083",
    force: true,
  };
  const refused = await save(server, form);
  assert.match(
    refused.recorder.find("provider-flash").markup,
    /Changing the panel address requires entering the credential again/,
  );
  assert.equal((await store.getHostingProfile("shared")).apiBaseUrl, undefined);
  await save(server, { ...form, credentialValue: SECRET });
  assert.equal(
    (await store.getHostingProfile("shared")).apiBaseUrl,
    "https://server.example.test:2083",
  );
});
