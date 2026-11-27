// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Provider token caches: keyed by credential, evicted on rotation, never
 * persisted, never shared across credentials. Plus the same properties through
 * the real factory and the four adapters that cache (Pantheon, Pressable,
 * Rocket.net, xCloud).
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { storedCredential } from "../dist/config/schema.js";
import { SecretValue } from "../dist/credentials/neutral.js";
import { createHostingClientFactory } from "../dist/hosting/factory.js";
import { PROVIDER_REGISTRY } from "../dist/hosting/providers/index.js";
import {
  ProviderTokenCache,
  tokenScopeFor,
} from "../dist/hosting/token-cache.js";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");
const HOUR = 3_600_000;

function manualClock(start = 1_000_000) {
  let time = start;
  const now = () => time;
  now.advance = (ms) => {
    time += ms;
  };
  return now;
}

const identity = (overrides = {}) => ({
  provider: "pressable",
  profile: "prod",
  baseUrl: "https://my.pressable.com/v1",
  identity: "client-1",
  fingerprint: "f1",
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* The cache                                                                  */
/* -------------------------------------------------------------------------- */

test("a loaded value is reused until it expires", async () => {
  const now = manualClock();
  const cache = new ProviderTokenCache({ now });
  const scope = cache.scope(identity());
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { value: `token-${String(loads)}`, expiresAt: now() + 1000 };
  };
  assert.equal(await scope.getOrLoad("t", load), "token-1");
  assert.equal(await scope.getOrLoad("t", load), "token-1");
  now.advance(999);
  assert.equal(await scope.getOrLoad("t", load), "token-1");
  now.advance(2);
  assert.equal(await scope.getOrLoad("t", load), "token-2");
  assert.equal(loads, 2);
});

test("concurrent callers share one load; a failure is not cached", async () => {
  const cache = new ProviderTokenCache({ now: manualClock() });
  const scope = cache.scope(identity());
  let loads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const load = async () => {
    loads += 1;
    await gate;
    return { value: "shared", expiresAt: Date.now() + HOUR };
  };
  const all = [
    scope.getOrLoad("t", load),
    scope.getOrLoad("t", load),
    scope.getOrLoad("t", load),
  ];
  release();
  assert.deepEqual(await Promise.all(all), ["shared", "shared", "shared"]);
  assert.equal(loads, 1);

  const flaky = cache.scope(identity({ profile: "other" }));
  let attempts = 0;
  const failing = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("exchange failed");
    return { value: "ok", expiresAt: Date.now() + HOUR };
  };
  await assert.rejects(flaky.getOrLoad("t", failing), /exchange failed/);
  assert.equal(await flaky.getOrLoad("t", failing), "ok");
  assert.equal(attempts, 2);
});

test("a changed secret, identity, base URL or profile is a different key", async () => {
  const cache = new ProviderTokenCache();
  const loads = [];
  const make = (label) => async () => {
    loads.push(label);
    return { value: label, expiresAt: Date.now() + HOUR };
  };
  const variants = {
    base: identity(),
    "other secret": identity({ fingerprint: "f2" }),
    "other identity": identity({ identity: "client-2" }),
    "other base URL": identity({ baseUrl: "https://elsewhere.example.com/v1" }),
    "other profile": identity({ profile: "staging" }),
    "other provider": identity({ provider: "rocketnet" }),
  };
  const seen = {};
  for (const [label, scopeIdentity] of Object.entries(variants))
    seen[label] = await cache.scope(scopeIdentity).getOrLoad("t", make(label));
  assert.deepEqual(
    seen,
    Object.fromEntries(Object.keys(variants).map((l) => [l, l])),
  );
  assert.equal(loads.length, Object.keys(variants).length);
});

test("rotating a profile's secret evicts everything cached under the old one", async () => {
  const cache = new ProviderTokenCache();
  const old = cache.scope(identity({ fingerprint: "old" }));
  await old.getOrLoad("a", async () => ({
    value: "old-a",
    expiresAt: Date.now() + HOUR,
  }));
  await old.getOrLoad("b", async () => ({
    value: "old-b",
    expiresAt: Date.now() + HOUR,
  }));
  assert.equal(cache.size, 2);

  // The rotated credential's scope is created: the old tokens are gone, not
  // merely unreachable.
  const rotated = cache.scope(identity({ fingerprint: "new" }));
  assert.equal(cache.size, 0);
  let loads = 0;
  assert.equal(
    await rotated.getOrLoad("a", async () => {
      loads += 1;
      return { value: "new-a", expiresAt: Date.now() + HOUR };
    }),
    "new-a",
  );
  assert.equal(loads, 1);
  // The stale scope object cannot resurrect the old key's reads: it still has
  // its key, but nothing is left there to read, and it loads afresh.
  let staleLoads = 0;
  await old.getOrLoad("a", async () => {
    staleLoads += 1;
    return { value: "stale-load", expiresAt: Date.now() + HOUR };
  });
  assert.equal(staleLoads, 1);
});

test("a load that finishes after a rotation never stores its token", async () => {
  const cache = new ProviderTokenCache();
  const old = cache.scope(identity({ fingerprint: "old" }));
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const inFlight = old.getOrLoad("t", async () => {
    await gate;
    return { value: "old-token", expiresAt: Date.now() + HOUR };
  });
  cache.scope(identity({ fingerprint: "new" })); // the credential rotates
  release();
  assert.equal(
    await inFlight,
    "old-token",
    "the in-flight caller still gets its value",
  );
  assert.equal(
    cache.size,
    0,
    "but it was not stored under the rotated-out key",
  );
});

test("no entry outlives maxTtlMs, however long the provider says it lives", async () => {
  const now = manualClock();
  const cache = new ProviderTokenCache({ now, maxTtlMs: 10_000 });
  const scope = cache.scope(identity());
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { value: String(loads), expiresAt: now() + 7 * 24 * HOUR };
  };
  await scope.getOrLoad("t", load);
  now.advance(9_999);
  await scope.getOrLoad("t", load);
  assert.equal(loads, 1);
  now.advance(2);
  await scope.getOrLoad("t", load);
  assert.equal(loads, 2);
  // An already-expired load is returned but never stored.
  const expired = cache.scope(identity({ profile: "x" }));
  await expired.getOrLoad("t", async () => ({
    value: "v",
    expiresAt: now() - 1,
  }));
  assert.equal(cache.size, 1);
});

test("invalidate, forgetProfile and clear drop tokens", async () => {
  const cache = new ProviderTokenCache();
  const scope = cache.scope(identity());
  const put = (kind) =>
    scope.getOrLoad(kind, async () => ({
      value: kind,
      expiresAt: Date.now() + HOUR,
    }));
  await put("a");
  await put("b");
  scope.invalidate("a");
  assert.equal(cache.size, 1);
  scope.invalidate();
  assert.equal(cache.size, 0);
  await put("a");
  cache.forgetProfile("pressable", "prod");
  assert.equal(cache.size, 0);
  await put("a");
  cache.clear();
  assert.equal(cache.size, 0);
});

test("the cache is bounded and serialises to its size only", async () => {
  const cache = new ProviderTokenCache({ maxEntries: 3 });
  for (let n = 0; n < 6; n += 1)
    await cache
      .scope(identity({ profile: `p${String(n)}` }))
      .getOrLoad("t", async () => ({
        value: "TOKEN-VALUE",
        expiresAt: Date.now() + HOUR,
      }));
  assert.equal(cache.size, 3);
  const text = JSON.stringify({ cache });
  assert.equal(text, '{"cache":{"size":3}}');
  assert.ok(!text.includes("TOKEN-VALUE"));
});

test("a private scope (a hand-built context) lives with its client and never expires early", async () => {
  const scope = tokenScopeFor({
    provider: "pantheon",
    profileName: "p",
    baseUrl: "https://api.pantheon.io",
    identity: undefined,
    secret: { reveal: () => "x" }, // no fingerprint(): a bare test double
  });
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { value: "v", expiresAt: Date.now() + 7 * 24 * HOUR };
  };
  await scope.getOrLoad("t", load);
  await scope.getOrLoad("t", load);
  assert.equal(loads, 1);
});

/* -------------------------------------------------------------------------- */
/* Never persisted                                                            */
/* -------------------------------------------------------------------------- */

function sourceFiles(directory) {
  const files = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
    else if (name.endsWith(".ts")) files.push(path);
  }
  return files;
}

/** Source without comments (the cache's own docs say what it never does). */
function code(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("the token cache imports nothing and no storage module imports it", () => {
  const cacheSource = code(
    readFileSync(join(SRC, "hosting", "token-cache.ts"), "utf8"),
  );
  assert.equal(/^\s*import\b/m.test(cacheSource), false, "no imports at all");
  assert.doesNotMatch(
    cacheSource,
    /\b(SqlStore|transactionSync|localStorage|sessionStorage|KVNamespace|indexedDB|writeFile)\b|\.exec\(/,
  );
  const offenders = sourceFiles(join(SRC, "cloudflare", "do"))
    .filter((file) =>
      /token-cache|ProviderTokenCache|TokenScope/.test(
        code(readFileSync(file, "utf8")),
      ),
    )
    .map((file) => file.slice(SRC.length));
  assert.deepEqual(
    offenders,
    [],
    "no Durable Object store touches a token cache",
  );
});

/* -------------------------------------------------------------------------- */
/* Through the factory and the real adapters                                  */
/* -------------------------------------------------------------------------- */

const ID = "7".repeat(64);

/** A provider API that counts and records its token exchanges. */
function pressableApi() {
  const log = { exchanges: [], sitesAuth: [] };
  let issued = 0;
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === "/auth/token") {
      issued += 1;
      const body = new URLSearchParams(String(init.body));
      log.exchanges.push(body.get("client_secret"));
      return Response.json({
        access_token: `token-for-${body.get("client_secret")}-${String(issued)}`,
        expires_in: 3600,
      });
    }
    log.sitesAuth.push(new Headers(init.headers).get("authorization"));
    return Response.json({ message: "Success", data: [] });
  };
  return { fetch, log };
}

function pressableFactory(api, secrets, options = {}) {
  return createHostingClientFactory({
    store: {
      requireHostingProfile: async (name) => ({
        name,
        profile: {
          provider: "pressable",
          credential: storedCredential(ID),
          companyId: options.clientId ?? "client-1",
        },
      }),
    },
    registry: PROVIDER_REGISTRY,
    resolver: {
      resolve: async () =>
        new SecretValue(secrets.current, "stored", `stored:${ID}`),
    },
    http: { fetch: api.fetch, retry: { maxAttempts: 1 } },
    ...(options.tokenCache === undefined
      ? {}
      : { tokenCache: options.tokenCache }),
  });
}

test("a rebuilt client reuses the token its predecessor exchanged", async () => {
  const api = pressableApi();
  const secrets = { current: "secret-A" };
  const factory = pressableFactory(api, secrets);
  for (let request = 0; request < 3; request += 1)
    await (await factory.clientFromProfile("prod")).listSites();
  assert.deepEqual(
    api.log.exchanges,
    ["secret-A"],
    "one exchange for three clients",
  );
  assert.equal(new Set(api.log.sitesAuth).size, 1);
});

test("a rotated secret forces a fresh exchange and never reuses the old token", async () => {
  const api = pressableApi();
  const secrets = { current: "secret-A" };
  const factory = pressableFactory(api, secrets);
  await (await factory.clientFromProfile("prod")).listSites();
  const tokenA = api.log.sitesAuth.at(-1);
  assert.match(tokenA, /token-for-secret-A/);

  secrets.current = "secret-B";
  await (await factory.clientFromProfile("prod")).listSites();
  const tokenB = api.log.sitesAuth.at(-1);
  assert.match(tokenB, /token-for-secret-B/);
  assert.notEqual(tokenA, tokenB);
  assert.deepEqual(api.log.exchanges, ["secret-A", "secret-B"]);

  // Rotating back is another exchange too: the old token was evicted, not parked.
  secrets.current = "secret-A";
  await (await factory.clientFromProfile("prod")).listSites();
  assert.deepEqual(api.log.exchanges, ["secret-A", "secret-B", "secret-A"]);
  assert.ok(
    api.log.sitesAuth.at(-1) !== tokenA,
    "a fresh token, not the first one",
  );
});

test("two profiles with different identities never share a token", async () => {
  const api = pressableApi();
  const secrets = { current: "same-secret" };
  const one = pressableFactory(api, secrets, { clientId: "client-1" });
  const two = pressableFactory(api, secrets, {
    clientId: "client-2",
    tokenCache: new ProviderTokenCache(),
  });
  await (await one.clientFromProfile("a")).listSites();
  await (await two.clientFromProfile("b")).listSites();
  assert.equal(api.log.exchanges.length, 2);
});

test("a token that the provider reports as expired is exchanged again", async () => {
  const api = pressableApi();
  const secrets = { current: "secret-A" };
  const clock = manualClock(Date.now());
  const factory = pressableFactory(api, secrets, {
    tokenCache: new ProviderTokenCache({ now: clock }),
  });
  const realNow = Date.now;
  try {
    await (await factory.clientFromProfile("prod")).listSites();
    // Move the process clock past the token's life (3600 s less the margin).
    Date.now = () => realNow() + 3_600_000;
    clock.advance(3_600_000);
    await (await factory.clientFromProfile("prod")).listSites();
  } finally {
    Date.now = realNow;
  }
  assert.equal(api.log.exchanges.length, 2);
});

/** Pantheon, Rocket.net and xCloud cache through the same scope. */
test("Pantheon, Rocket.net and xCloud exchange once per credential and again after rotation", async () => {
  const calls = { pantheon: 0, rocketnet: 0, xcloud: 0 };
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "api.pantheon.io") {
      if (url.pathname.endsWith("/authorize/machine-token")) {
        calls.pantheon += 1;
        return Response.json({
          session: `s-${String(calls.pantheon)}`,
          user_id: "u1",
        });
      }
      return Response.json({ sites: {} });
    }
    if (url.hostname === "api.rocket.net") {
      if (url.pathname === "/v1/login") {
        calls.rocketnet += 1;
        return Response.json({ token: `r-${String(calls.rocketnet)}` });
      }
      return Response.json({ data: [], meta: {} });
    }
    if (url.pathname.endsWith("/teams")) {
      calls.xcloud += 1;
      return Response.json({
        success: true,
        data: [{ uuid: "00000000-0000-4000-8000-000000000002" }],
      });
    }
    return Response.json({ success: true, data: [], meta: { last_page: 1 } });
  };
  const secrets = { current: "secret-A" };
  const factory = (kind) =>
    createHostingClientFactory({
      store: {
        requireHostingProfile: async (name) => ({
          name,
          profile: {
            provider: kind,
            credential: storedCredential(ID),
            companyId:
              kind === "pantheon"
                ? "u1"
                : kind === "rocketnet"
                  ? "user@example.com"
                  : undefined,
          },
        }),
      },
      registry: PROVIDER_REGISTRY,
      resolver: {
        resolve: async () =>
          new SecretValue(secrets.current, "stored", `stored:${ID}`),
      },
      http: { fetch, retry: { maxAttempts: 1 } },
    });
  for (const kind of ["pantheon", "rocketnet", "xcloud"]) {
    const f = factory(kind);
    secrets.current = "secret-A";
    for (let n = 0; n < 2; n += 1) {
      const client = await f.clientFromProfile("p");
      await client.listSites().catch(() => undefined);
    }
    assert.equal(calls[kind], 1, `${kind} exchanged once for two clients`);
    secrets.current = "secret-B";
    await (await f.clientFromProfile("p")).listSites().catch(() => undefined);
    assert.equal(calls[kind], 2, `${kind} exchanged again after rotation`);
  }
});

test("a 401 or 403 from the provider drops the cached token, so the next request exchanges again", async () => {
  for (const status of [401, 403]) {
    let exchanges = 0;
    let reject = true;
    const fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/auth/token") {
        exchanges += 1;
        return Response.json({
          access_token: `token-${String(exchanges)}`,
          expires_in: 3600,
        });
      }
      if (reject) {
        reject = false;
        return Response.json({ message: "token revoked" }, { status });
      }
      return Response.json({ message: "Success", data: [] });
    };
    const secrets = { current: "secret-A" };
    const factory = pressableFactory({ fetch, log: {} }, secrets);

    // The provider rejects the token it was just given.
    await assert.rejects(
      (await factory.clientFromProfile("prod")).listSites(),
      { code: "credential_invalid" },
    );
    assert.equal(exchanges, 1);
    // The rejected token was dropped: the next client exchanges again.
    await (await factory.clientFromProfile("prod")).listSites();
    assert.equal(exchanges, 2, `after a ${String(status)}`);
    // And the new token is cached as usual.
    await (await factory.clientFromProfile("prod")).listSites();
    assert.equal(exchanges, 2);
  }
});
