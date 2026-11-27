// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The hosted provider factory (DESIGN sections 5 and 8): stored-only
 * credentials, an empty environment, fixed SaaS origins, validated panel
 * origins, the egress policy installed on every client's fetch (and not
 * replaceable by an adapter), the endpoint-policy table and the site URL
 * normaliser. No network.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  PROVIDER_KINDS,
  defaultApiBaseUrl,
  parseHostingProfile,
  profileApiBaseUrl,
  storedCredential,
} from "../dist/config/schema.js";
import {
  createCredentialResolver,
  resolveCredential,
} from "../dist/credentials/resolve.js";
import { SecretValue } from "../dist/credentials/neutral.js";
import {
  providerEndpointPolicy,
  validateProviderApiBaseUrl,
} from "../dist/hosting/endpoint-policy.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import { normalizeSiteUrl } from "../dist/provisioning/site-url.js";
import {
  PANEL_PORTS,
  PROVIDER_API_HOSTS,
} from "../dist/cloudflare/egress/index.js";

const ID = "9".repeat(64);
const SECRET = "factory-policy-fake-secret";

function entry(provider, extra = {}) {
  return {
    name: "profile",
    profile: {
      provider,
      credential: storedCredential(ID),
      companyId: "identity",
      ...extra,
    },
  };
}

function factory(options = {}) {
  return createHostingClientFactory({
    store: { requireHostingProfile: async () => entry("kinsta") },
    registry: {},
    resolver: {
      resolve: async () => new SecretValue(SECRET, "stored", `stored:${ID}`),
    },
    ...options,
  });
}

/* -------------------------------------------------------------------------- */
/* endpoint-policy                                                            */
/* -------------------------------------------------------------------------- */

test("providerEndpointPolicy is the one table: ten SaaS kinds fixed, three panels open", () => {
  const panels = ["cpanel", "whm", "plesk"];
  for (const kind of PROVIDER_KINDS) {
    const policy = providerEndpointPolicy(kind);
    if (panels.includes(kind)) {
      assert.equal(policy.userSuppliedOrigin, true, kind);
      assert.deepEqual([...policy.allowedPorts], [...PANEL_PORTS], kind);
      assert.equal(policy.hosts, undefined, kind);
    } else {
      assert.equal(policy.userSuppliedOrigin, false, kind);
      assert.deepEqual([...policy.allowedPorts], [443], kind);
      assert.deepEqual([...policy.hosts], [...PROVIDER_API_HOSTS[kind]], kind);
    }
  }
});

test("validateProviderApiBaseUrl refuses a SaaS provider outright and vets a panel's address", () => {
  assert.throws(
    () => validateProviderApiBaseUrl("kinsta", "https://api.kinsta.com/v2"),
    { code: "usage_error", message: /fixed/ },
  );
  assert.equal(
    validateProviderApiBaseUrl("cpanel", "https://server.example.com:2083")
      .host,
    "server.example.com:2083",
  );
  for (const bad of [
    "http://server.example.com:2083",
    "https://127.0.0.1:2083",
    "https://server.example.com:22",
    "https://server.example.com:2083/?x=1",
    "https://server.example.com:2083/#frag",
    "https://u:p@server.example.com:2083",
    "not a url",
  ])
    assert.throws(() => validateProviderApiBaseUrl("cpanel", bad), bad);
});

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

test("the schema refuses an apiBaseUrl on a SaaS profile and vets a panel's", () => {
  const credential = storedCredential(ID);
  assert.throws(
    () =>
      parseHostingProfile(
        { provider: "kinsta", credential, apiBaseUrl: "https://evil.example" },
        "p",
      ),
    /p\.apiBaseUrl must not be set/,
  );
  for (const bad of [
    "http://panel.example.com:8443",
    "https://10.0.0.5:8443",
    "https://panel.example.com:9999",
    "https://localhost:8443",
  ])
    assert.throws(
      () =>
        parseHostingProfile(
          { provider: "plesk", credential, apiBaseUrl: bad },
          "p",
        ),
      /p\.apiBaseUrl/,
      bad,
    );
  const profile = parseHostingProfile(
    {
      provider: "plesk",
      credential,
      apiBaseUrl: "https://panel.example.com:8443",
    },
    "p",
  );
  assert.equal(profile.apiBaseUrl, "https://panel.example.com:8443");
});

test("profileApiBaseUrl ignores a SaaS profile's apiBaseUrl, whatever it carries", () => {
  assert.equal(
    profileApiBaseUrl({
      provider: "kinsta",
      credential: storedCredential(ID),
      apiBaseUrl: "https://evil.example/v2",
    }),
    defaultApiBaseUrl("kinsta"),
  );
  assert.equal(
    profileApiBaseUrl({
      provider: "cpanel",
      credential: storedCredential(ID),
      apiBaseUrl: "https://panel.example.com:2083",
    }),
    "https://panel.example.com:2083",
  );
});

/* -------------------------------------------------------------------------- */
/* Resolver                                                                   */
/* -------------------------------------------------------------------------- */

test("the resolver resolves stored references only and reads no environment", async () => {
  process.env.HQ_FACTORY_TEST = "from-the-process-environment";
  try {
    for (const reference of [
      { type: "env", name: "HQ_FACTORY_TEST" },
      { type: "file", path: "/etc/hostname" },
      { type: "weird", id: ID },
    ])
      await assert.rejects(resolveCredential(reference), {
        code: "config_error",
      });
    await assert.rejects(
      createCredentialResolver().resolve({ type: "stored", id: ID }),
      { code: "internal_error", message: /No credential store/ },
    );
    const store = {
      require: async () => new SecretValue(SECRET, "stored", "x"),
    };
    assert.equal(
      (await resolveCredential({ type: "stored", id: ID }, { store })).reveal(),
      SECRET,
    );
  } finally {
    delete process.env.HQ_FACTORY_TEST;
  }
});

/* -------------------------------------------------------------------------- */
/* The factory                                                                */
/* -------------------------------------------------------------------------- */

test("the context carries an empty environment and takes identity from the profile only", async () => {
  process.env.WPE_API_USER_ID = "from-the-environment";
  process.env.ROCKETNET_USERNAME = "from-the-environment";
  try {
    for (const kind of ["wpengine", "rocketnet", "pressable"]) {
      const context = await factory().contextFromEntry({
        name: "p",
        profile: { provider: kind, credential: storedCredential(ID) },
      });
      assert.equal(context.identity, undefined, kind);
      assert.deepEqual({ ...context.env }, {}, kind);
      assert.equal(Object.isFrozen(context.env), true, kind);
    }
    const withId = await factory().contextFromEntry(entry("wpengine"));
    assert.equal(withId.identity, "identity");
    assert.equal(withId.credentialSource, `stored:${ID}`);
  } finally {
    delete process.env.WPE_API_USER_ID;
    delete process.env.ROCKETNET_USERNAME;
  }
});

test("a SaaS provider's base URL is its fixed default; a profile's own is ignored", async () => {
  for (const kind of PROVIDER_KINDS) {
    if (["cpanel", "whm", "plesk"].includes(kind)) continue;
    const context = await factory().contextFromEntry(
      entry(kind, { apiBaseUrl: "https://attacker.example/v1" }),
    );
    assert.equal(
      context.baseUrl,
      defaultApiBaseUrl(kind).replace(/\/+$/, ""),
      kind,
    );
    assert.equal(
      context.createHttpClient().baseUrl.includes("attacker"),
      false,
    );
  }
});

test("a panel's base URL is validated again at the factory, before anything is built", async () => {
  const fine = await factory().contextFromEntry(
    entry("plesk", { apiBaseUrl: "https://panel.example.com:8443/" }),
  );
  assert.equal(fine.baseUrl, "https://panel.example.com:8443");
  for (const bad of [
    "http://panel.example.com:8443",
    "https://127.0.0.1:8443",
    "https://[::1]:8443",
    "https://panel.example.com:9000",
    "https://metadata.google.internal:8443",
  ])
    await assert.rejects(
      factory().contextFromEntry(entry("plesk", { apiBaseUrl: bad })),
      { code: "config_error" },
      bad,
    );
  // No address at all keeps the provider's placeholder, which adapters refuse.
  const placeholder = await factory().contextFromEntry(entry("cpanel"));
  assert.equal(placeholder.baseUrl, defaultApiBaseUrl("cpanel"));
});

test("an env reference that reached the factory is refused by the resolver", async () => {
  const strict = createHostingClientFactory({
    store: {
      requireHostingProfile: async () => ({
        name: "p",
        profile: {
          provider: "kinsta",
          credential: { type: "env", name: "KINSTA_API_KEY" },
        },
      }),
    },
    registry: { kinsta: () => assert.fail("no client may be built") },
    resolver: createCredentialResolver({
      store: { require: async () => assert.fail("no store read") },
    }),
  });
  await assert.rejects(strict.clientFromProfile("p"), { code: "config_error" });
});

/* -------------------------------------------------------------------------- */
/* The fetch an adapter gets                                                  */
/* -------------------------------------------------------------------------- */

test("every client's fetch is the policy-wrapped one, installed after the adapter's overrides", async () => {
  const requested = [];
  const audit = [];
  const f = factory({
    http: {
      fetch: async (input) => {
        requested.push(String(input));
        return new Response("{}", {
          headers: { "content-type": "application/json" },
        });
      },
    },
    audit: (event) => audit.push(event),
  });
  const context = await f.contextFromEntry(entry("kinsta"));
  // An adapter that tries to swap in its own fetch is overruled.
  const rogue = async () => assert.fail("a rogue fetch must never be used");
  const client = context.createHttpClient({ fetch: rogue });
  await client.json({ path: "/validate" });
  assert.deepEqual(requested, ["https://api.kinsta.com/v2/validate"]);
  // The address the client builds is pinned: nothing else can be requested.
  await assert.rejects(
    client.json({ path: "https://evil.example.com/steal" }),
    { code: "usage_error" },
  );
  assert.deepEqual(requested, ["https://api.kinsta.com/v2/validate"]);
  assert.deepEqual(audit, [
    {
      purpose: "provider-api",
      host: "api.kinsta.com",
      port: 443,
      outcome: "ok",
      status: 200,
    },
  ]);
});

test("transfer fetches carry the transfer policy, not the API one", async () => {
  const requested = [];
  const f = factory({
    http: {
      fetch: async (input) => {
        requested.push(String(input));
        return new Response("z");
      },
    },
  });
  const sandy = await f.contextFromEntry(entry("sandywp"));
  await (
    await sandy.transferFetch(
      "https://license.dynamic.ooo/api/novamira/download",
    )
  ).text();
  await assert.rejects(sandy.transferFetch("https://app.sandywp.com/api"), {
    reason: "host_not_allowed",
  });
  const panel = await f.contextFromEntry(
    entry("cpanel", { apiBaseUrl: "https://panel.example.com:2083" }),
  );
  await (
    await panel.transferFetch("https://blog.example.org/.well-known/x")
  ).text();
  await assert.rejects(panel.transferFetch("https://10.1.2.3/"), {
    reason: "ip_literal",
  });
  assert.deepEqual(requested, [
    "https://license.dynamic.ooo/api/novamira/download",
    "https://blog.example.org/.well-known/x",
  ]);
});

test("the transferFetch option replaces the base for transfers only", async () => {
  const apiSeen = [];
  const transferSeen = [];
  const f = factory({
    http: {
      fetch: async (input) => {
        apiSeen.push(String(input));
        return new Response("{}");
      },
    },
    transferFetch: async (input) => {
      transferSeen.push(String(input));
      return new Response("zip");
    },
  });
  const context = await f.contextFromEntry(entry("sandywp"));
  await (await context.transferFetch("https://license.dynamic.ooo/x")).text();
  await (
    await context.createHttpClient().request({ path: "/x" })
  ).text;
  assert.deepEqual(transferSeen, ["https://license.dynamic.ooo/x"]);
  assert.deepEqual(apiSeen, ["https://app.sandywp.com/x"]);
});

/* -------------------------------------------------------------------------- */
/* normalizeSiteUrl                                                           */
/* -------------------------------------------------------------------------- */

test("normalizeSiteUrl always refuses plain http, IP addresses and local names", () => {
  const insecure = { NOVAMIRA_HQ_ALLOW_INSECURE_HTTP: "1" };
  for (const raw of [
    "http://example.com",
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://site.local",
    "https://127.0.0.1",
    "https://[::1]",
    "https://localhost",
    "https://2130706433",
    "https://site.local",
    "https://db.internal",
    "https://169.254.169.254",
    "https://example.com:8443",
    "https://user:pw@example.com",
    "https://example.com?x=1",
    "127.0.0.1",
    "localhost",
  ]) {
    // The environment argument is accepted and ignored: no opt-in exists.
    for (const environment of [{}, insecure])
      assert.throws(
        () => normalizeSiteUrl(raw, environment, "--url"),
        (error) => {
          assert.equal(error.code, "usage_error", raw);
          assert.ok(
            !JSON.stringify([error.message, error.details]).includes("pw"),
          );
          return true;
        },
        raw,
      );
  }
  const site = normalizeSiteUrl("Example.COM./blog//", insecure, "--url");
  assert.deepEqual(site, {
    siteUrl: "https://example.com/blog",
    origin: "https://example.com",
    host: "example.com",
    insecure: false,
  });
  assert.equal(
    normalizeSiteUrl("example.com", {}, "--url").siteUrl,
    "https://example.com",
  );
});
