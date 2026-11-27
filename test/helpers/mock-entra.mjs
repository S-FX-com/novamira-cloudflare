// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A mock Microsoft Entra ID for the hosted auth tests.
 *
 * Two ways to use it, both backed by the same request handler:
 *
 * - In process: `mock.fetch` is a drop-in `fetch` that answers the tenant JWKS
 *   and token endpoints. Hand it to the auth modules as their injected `fetch`.
 * - As a server: `startMockEntraServer(mock)` serves the same endpoints over
 *   loopback HTTP (plus `/{tid}/oauth2/v2.0/authorize`, which signs the
 *   configured account in immediately, and a tiny `/__mock/*` control surface),
 *   for workerd integration tests whose Worker reaches it through an injected
 *   fetch that rewrites `https://login.microsoftonline.com` to the server URL.
 *
 * The mock generates a real RSA-2048 key pair, publishes a JWKS and signs real
 * RS256 id_tokens, so the modules under test run their genuine WebCrypto
 * verification. Token minting can deliberately produce every malformed shape
 * of the negative matrix (alg none/HS256/PS256, unknown/missing kid, forged
 * header fields, a foreign signing key).
 *
 * It enforces the Entra behaviours the auth code relies on: single-use codes,
 * PKCE S256, an exact `redirect_uri`, the client secret, and rejection of a
 * token request that carries an `Origin` header.
 */

import { createServer } from "node:http";

export const AUTHORITY = "https://login.microsoftonline.com";
export const TENANT_ID = "11111111-2222-4333-8444-555555555555";
export const CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
export const CLIENT_SECRET = "mock-client-secret~SENTINEL-d41d8cd98f00b204";
export const PUBLIC_ORIGIN = "https://hq.s-fx.com";
export const OTHER_TENANT_ID = "99999999-8888-4777-8666-555555555555";
/** 32 non-repeating bytes, base64: a valid SESSION_SIGNING_KEY. */
export const SESSION_SIGNING_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 7 + 13) % 256),
).toString("base64");

/** A complete, valid auth environment; `overrides` may set a key to `undefined`. */
export function authEnv(overrides = {}) {
  const env = {
    PUBLIC_ORIGIN,
    ENTRA_TENANT_ID: TENANT_ID,
    ENTRA_CLIENT_ID: CLIENT_ID,
    ENTRA_CLIENT_SECRET: CLIENT_SECRET,
    ALLOWED_UPN_DOMAINS: "s-fx.com",
    SESSION_SIGNING_KEY,
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

/** Substring planted in every error_description: it must never surface anywhere. */
export const ERROR_DESCRIPTION_SENTINEL =
  "MOCK-ENTRA-ERROR-DESCRIPTION-SENTINEL";
export const ACCESS_TOKEN_SENTINEL = "mock-access-token-SENTINEL";

const encoder = new TextEncoder();
const { subtle } = globalThis.crypto;

export function b64url(input) {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  return Buffer.from(bytes).toString("base64url");
}

export function b64urlDecodeToString(text) {
  return Buffer.from(text, "base64url").toString("utf8");
}

/** A controllable clock: `now()` for injection, `advance(ms)` for tests. */
export function createClock(start = Date.UTC(2026, 10, 27, 12, 0, 0)) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
      return current;
    },
    set(ms) {
      current = ms;
    },
  };
}

/** Deterministic randomness for the code under test. */
export function createRandom(seed = 1) {
  let counter = seed;
  return (length) => {
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      counter = (Math.imul(counter, 1103515245) + 12345) & 0x7fffffff;
      bytes[index] = (counter >> 16) & 0xff;
    }
    return bytes;
  };
}

/* -------------------------------------------------------------------------- */
/* Keys                                                                        */
/* -------------------------------------------------------------------------- */

let sharedKeyPromise;

export async function generateSigningKey(kid) {
  const pair = await subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = await subtle.exportKey("jwk", pair.publicKey);
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: "RSA",
      use: "sig",
      alg: "RS256",
      kid,
      n: jwk.n,
      e: jwk.e,
    },
  };
}

/** One RSA key per process is plenty for most tests (generation costs ~100 ms). */
async function sharedKey() {
  sharedKeyPromise ??= generateSigningKey("mock-kid-1");
  return sharedKeyPromise;
}

async function signRs256(privateKey, signingInput) {
  return new Uint8Array(
    await subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey,
      encoder.encode(signingInput),
    ),
  );
}

async function signPs256(privateKey, signingInput) {
  const pkcs8 = await subtle.exportKey("pkcs8", privateKey);
  const pss = await subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "RSA-PSS", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await subtle.sign(
      { name: "RSA-PSS", saltLength: 32 },
      pss,
      encoder.encode(signingInput),
    ),
  );
}

async function signHs256(secretBytes, signingInput) {
  const key = await subtle.importKey(
    "raw",
    secretBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await subtle.sign("HMAC", key, encoder.encode(signingInput)),
  );
}

/* -------------------------------------------------------------------------- */
/* The mock                                                                    */
/* -------------------------------------------------------------------------- */

export const DEFAULT_ACCOUNT = Object.freeze({
  oid: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
  upn: "alice@s-fx.com",
  name: "Alice Example",
  loginHint: "mock-login-hint-alice",
});

function randomId(prefix, bytes = 48) {
  const data = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(data);
  return `${prefix}${Buffer.from(data).toString("base64url")}`;
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function oauthError(status, error, codes, extra = {}) {
  return jsonResponse(status, {
    error,
    error_description: `AADSTS${codes[0] ?? 0}: ${ERROR_DESCRIPTION_SENTINEL} trace`,
    error_codes: codes,
    timestamp: "2026-11-27 12:00:00Z",
    trace_id: "00000000-0000-4000-8000-000000000001",
    correlation_id: "00000000-0000-4000-8000-000000000002",
    ...extra,
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.tenantId]
 * @param {string} [options.clientId]
 * @param {string} [options.clientSecret]
 * @param {() => number} [options.now]
 * @param {string[]} [options.redirectUris] the exact redirect URIs registered
 */
export async function createMockEntra(options = {}) {
  const tenantId = options.tenantId ?? TENANT_ID;
  const clientId = options.clientId ?? CLIENT_ID;
  const clientSecret = options.clientSecret ?? CLIENT_SECRET;
  const now = options.now ?? (() => Date.now());
  const redirectUris = new Set(
    options.redirectUris ?? [
      `${PUBLIC_ORIGIN}/auth/callback`,
      `${PUBLIC_ORIGIN}/oauth/entra/callback`,
    ],
  );

  const first = await sharedKey();
  /** kid -> {kid, privateKey, publicJwk} for every key the mock can still sign with. */
  const signingKeys = new Map([[first.kid, first]]);
  /** kids currently published in the JWKS. */
  const published = new Set([first.kid]);
  let activeKid = first.kid;

  const codes = new Map();
  const refreshTokens = new Map();
  let refreshCounter = 0;

  const state = {
    tenantId,
    clientId,
    clientSecret,
    /** The account that signs in when none is passed to `authorize`. */
    account: { ...DEFAULT_ACCOUNT },
    /** Entra's SSO cookie: `prompt=none` succeeds only while this is set. */
    browserSession: { ...DEFAULT_ACCOUNT },
    jwksMode: "ok", // ok | status503 | network | huge | empty | redirect
    refreshMode: "ok", // ok | invalid_grant | invalid_client | unavailable | throttled | network | html
    refreshInvalidGrantCodes: [50173],
    tokenMode: "ok", // ok | unavailable | network | no_id_token | html | invalid_client
    /** Extra claims merged into every id_token the token endpoint mints. */
    extraClaims: {},
    omitNonce: false,
    calls: [],
    unhandled: [],
    stats: { jwksFetches: 0, tokenCalls: 0 },
  };

  function record(request, body) {
    const headers = {};
    for (const [name, value] of request.headers) {
      headers[name.toLowerCase()] = value;
    }
    state.calls.push({
      method: request.method,
      url: request.url,
      redirect: request.redirect,
      headers,
      body,
    });
  }

  function jwks() {
    return {
      keys: [...published].map((kid) => signingKeys.get(kid).publicJwk),
    };
  }

  function claimsFor(account, extra = {}, nonce) {
    const iat = Math.floor(now() / 1000);
    const claims = {
      iss: `${AUTHORITY}/${tenantId}/v2.0`,
      tid: tenantId,
      aud: clientId,
      ver: "2.0",
      iat,
      nbf: iat,
      exp: iat + 3600,
      oid: account.oid,
      sub: `pairwise-sub-${account.oid.slice(0, 8)}`,
      preferred_username: account.upn,
      name: account.name,
      acct: 0,
      login_hint: account.loginHint,
      ...(nonce === undefined ? {} : { nonce }),
      ...(account.claims ?? {}),
      ...extra,
    };
    for (const [key, value] of Object.entries(claims)) {
      if (value === undefined) {
        delete claims[key];
      }
    }
    return claims;
  }

  /**
   * Mint an id_token.
   *
   * @param {object} [claims] overrides; a value of `undefined` removes the claim
   * @param {object} [tokenOptions]
   * @param {string} [tokenOptions.kid] header kid (default: the active key)
   * @param {boolean} [tokenOptions.omitKid]
   * @param {string} [tokenOptions.alg] header alg (default RS256)
   * @param {object} [tokenOptions.header] extra header fields (jku, x5u, jwk, crit, typ ...)
   * @param {string} [tokenOptions.signWith] rs256 (default) | ps256 | hs256-public-jwk | unsigned | garbage | foreign
   * @param {object} [tokenOptions.account] defaults to `state.account`
   * @param {string} [tokenOptions.nonce]
   */
  async function mintIdToken(claims = {}, tokenOptions = {}) {
    const account = tokenOptions.account ?? state.account;
    const header = {
      typ: "JWT",
      alg: tokenOptions.alg ?? "RS256",
      ...(tokenOptions.omitKid ? {} : { kid: tokenOptions.kid ?? activeKid }),
      ...(tokenOptions.header ?? {}),
    };
    const payload = claimsFor(account, claims, tokenOptions.nonce);
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const key =
      signingKeys.get(tokenOptions.kid ?? activeKid) ??
      signingKeys.get(activeKid);
    let signature;
    switch (tokenOptions.signWith ?? "rs256") {
      case "rs256":
        signature = await signRs256(key.privateKey, signingInput);
        break;
      case "ps256":
        signature = await signPs256(key.privateKey, signingInput);
        break;
      case "hs256-public-jwk":
        // The alg-confusion attack: the public key material as the HMAC secret.
        signature = await signHs256(
          encoder.encode(JSON.stringify(key.publicJwk)),
          signingInput,
        );
        break;
      case "unsigned":
        signature = new Uint8Array(0);
        break;
      case "garbage":
        signature = new Uint8Array(256).fill(7);
        break;
      case "foreign": {
        const foreign = await generateSigningKey(key.kid);
        signature = await signRs256(foreign.privateKey, signingInput);
        break;
      }
      default:
        throw new Error("mock: unknown signWith");
    }
    return `${signingInput}.${b64url(signature)}`;
  }

  /**
   * The browser's authorize step: validate the request like Entra would and
   * return the callback URL the browser would be sent to.
   */
  function authorize(authorizeUrl, authorizeOptions = {}) {
    const url = new URL(authorizeUrl);
    const expectedPath = `/${tenantId}/oauth2/v2.0/authorize`;
    if (url.pathname !== expectedPath) {
      throw new Error("mock: authorize URL is not tenant-pinned");
    }
    const query = url.searchParams;
    const redirectUri = query.get("redirect_uri");
    const failures = [];
    if (query.get("client_id") !== clientId) failures.push("client_id");
    if (query.get("response_type") !== "code") failures.push("response_type");
    if (query.get("response_mode") !== "query") failures.push("response_mode");
    if (query.get("code_challenge_method") !== "S256")
      failures.push("code_challenge_method");
    if (!query.get("code_challenge")) failures.push("code_challenge");
    if (!(query.get("scope") ?? "").split(" ").includes("openid"))
      failures.push("scope");
    if (!query.get("state")) failures.push("state");
    if (!query.get("nonce")) failures.push("nonce");
    if (!redirectUris.has(redirectUri)) failures.push("redirect_uri");
    if (failures.length > 0) {
      throw new Error(
        `mock: invalid authorize request (${failures.join(", ")})`,
      );
    }

    const callback = new URL(redirectUri);
    const stateParam = authorizeOptions.stateOverride ?? query.get("state");
    if (authorizeOptions.error) {
      callback.searchParams.set("error", authorizeOptions.error);
      callback.searchParams.set(
        "error_description",
        `${ERROR_DESCRIPTION_SENTINEL} (authorize)`,
      );
      callback.searchParams.set("state", stateParam);
      return callback.toString();
    }
    const account =
      authorizeOptions.account ??
      (query.get("prompt") === "none" ? state.browserSession : state.account);
    if (query.get("prompt") === "none" && !account) {
      callback.searchParams.set("error", "login_required");
      callback.searchParams.set(
        "error_description",
        `${ERROR_DESCRIPTION_SENTINEL} (silent)`,
      );
      callback.searchParams.set("state", stateParam);
      return callback.toString();
    }
    const code = randomId("mock-code-", 96);
    codes.set(code, {
      codeChallenge: query.get("code_challenge"),
      nonce: query.get("nonce"),
      redirectUri,
      scope: query.get("scope"),
      account,
      issuedAt: now(),
      used: false,
    });
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", stateParam);
    return callback.toString();
  }

  async function handleToken(request, bodyText) {
    state.stats.tokenCalls += 1;
    if (request.headers.get("origin") !== null) {
      // Entra refuses client credentials presented with an Origin header.
      return oauthError(400, "invalid_request", [9002326]);
    }
    if (
      !(request.headers.get("content-type") ?? "").startsWith(
        "application/x-www-form-urlencoded",
      )
    ) {
      return oauthError(400, "invalid_request", [900144]);
    }
    const form = new URLSearchParams(bodyText);
    if (state.tokenMode === "network") {
      throw new TypeError("mock: network failure");
    }
    if (state.tokenMode === "unavailable") {
      return oauthError(503, "temporarily_unavailable", [90033]);
    }
    if (state.tokenMode === "html") {
      return new Response("<html>gateway</html>", { status: 502 });
    }
    if (
      state.tokenMode === "invalid_client" ||
      form.get("client_id") !== clientId ||
      form.get("client_secret") !== clientSecret
    ) {
      return oauthError(401, "invalid_client", [7000215]);
    }

    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      if (code === undefined) {
        return oauthError(400, "invalid_grant", [70000]);
      }
      if (code.used) {
        return oauthError(400, "invalid_grant", [54005]);
      }
      code.used = true;
      if (now() - code.issuedAt > 60_000) {
        return oauthError(400, "invalid_grant", [70008]);
      }
      if (form.get("redirect_uri") !== code.redirectUri) {
        return oauthError(400, "invalid_grant", [50011]);
      }
      const verifier = form.get("code_verifier") ?? "";
      const digest = await subtle.digest("SHA-256", encoder.encode(verifier));
      if (b64url(new Uint8Array(digest)) !== code.codeChallenge) {
        return oauthError(400, "invalid_grant", [50148]);
      }
      const body = {
        token_type: "Bearer",
        scope: code.scope,
        expires_in: 3599,
        access_token: ACCESS_TOKEN_SENTINEL,
      };
      if (state.tokenMode !== "no_id_token") {
        body.id_token = await mintIdToken(state.extraClaims, {
          account: code.account,
          nonce: state.omitNonce ? undefined : code.nonce,
        });
      }
      if (code.scope.split(" ").includes("offline_access")) {
        refreshCounter += 1;
        const refresh = `mock-refresh-token-SENTINEL-${String(refreshCounter)}`;
        refreshTokens.set(refresh, { account: code.account });
        body.refresh_token = refresh;
      }
      return jsonResponse(200, body);
    }

    if (grant === "refresh_token") {
      const presented = form.get("refresh_token") ?? "";
      switch (state.refreshMode) {
        case "network":
          throw new TypeError("mock: network failure");
        case "unavailable":
          return oauthError(503, "temporarily_unavailable", [90033]);
        case "throttled":
          return oauthError(429, "temporarily_unavailable", [50196]);
        case "html":
          return new Response("<html>bad gateway</html>", { status: 502 });
        case "invalid_client":
          return oauthError(401, "invalid_client", [7000222]);
        case "invalid_grant":
          return oauthError(
            400,
            "invalid_grant",
            state.refreshInvalidGrantCodes,
          );
        default:
          break;
      }
      const entry = refreshTokens.get(presented);
      if (entry === undefined) {
        return oauthError(400, "invalid_grant", [70000]);
      }
      refreshTokens.delete(presented);
      refreshCounter += 1;
      const next = `mock-refresh-token-SENTINEL-${String(refreshCounter)}`;
      refreshTokens.set(next, entry);
      return jsonResponse(200, {
        token_type: "Bearer",
        scope: "openid profile offline_access",
        expires_in: 3599,
        access_token: ACCESS_TOKEN_SENTINEL,
        refresh_token: next,
        id_token: await mintIdToken(state.extraClaims, {
          account: entry.account,
        }),
      });
    }
    return oauthError(400, "unsupported_grant_type", [70003]);
  }

  /** Issue a refresh token without a login (tests of `refreshWithEntra`). */
  function issueRefreshToken(account = state.account) {
    refreshCounter += 1;
    const refresh = `mock-refresh-token-SENTINEL-${String(refreshCounter)}`;
    refreshTokens.set(refresh, { account });
    return refresh;
  }

  /**
   * Handle one request. `strictOrigin` makes a request for any host other than
   * login.microsoftonline.com fail loudly (in-process use); the loopback server
   * passes `false` because it is addressed by 127.0.0.1.
   */
  async function handle(request, { strictOrigin = true } = {}) {
    const url = new URL(request.url);
    const bodyText =
      request.method === "GET" || request.method === "HEAD"
        ? ""
        : await request.text();
    record(request, bodyText);
    if (strictOrigin && url.origin !== AUTHORITY) {
      state.unhandled.push(`${request.method} ${url.origin}${url.pathname}`);
      throw new TypeError("mock: unexpected host");
    }
    const prefix = `/${tenantId}`;

    if (
      request.method === "GET" &&
      url.pathname === `${prefix}/discovery/v2.0/keys`
    ) {
      state.stats.jwksFetches += 1;
      switch (state.jwksMode) {
        case "network":
          throw new TypeError("mock: network failure");
        case "status503":
          return new Response("unavailable", { status: 503 });
        case "redirect":
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/keys" },
          });
        case "empty":
          return jsonResponse(200, { keys: [] });
        case "huge":
          return new Response(`{"keys":[],"pad":"${"x".repeat(400 * 1024)}"}`, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        default:
          return jsonResponse(200, jwks());
      }
    }
    if (
      request.method === "POST" &&
      url.pathname === `${prefix}/oauth2/v2.0/token`
    ) {
      return handleToken(request, bodyText);
    }
    if (
      url.pathname === `${prefix}/oauth2/v2.0/authorize` &&
      request.method === "GET"
    ) {
      // Server mode: sign the configured account in at once.
      try {
        return new Response(null, {
          status: 302,
          headers: {
            location: authorize(url.toString().replace(url.origin, AUTHORITY)),
          },
        });
      } catch {
        return new Response("bad authorize request", { status: 400 });
      }
    }
    if (url.pathname === `${prefix}/oauth2/v2.0/logout`) {
      const target = url.searchParams.get("post_logout_redirect_uri");
      return target && redirectUris.has(target)
        ? new Response(null, { status: 302, headers: { location: target } })
        : new Response("signed out", { status: 200 });
    }
    if (url.pathname === "/__mock/config" && request.method === "POST") {
      const patch = JSON.parse(bodyText || "{}");
      for (const key of ["jwksMode", "refreshMode", "tokenMode", "omitNonce"]) {
        if (key in patch) state[key] = patch[key];
      }
      if (patch.account) state.account = { ...state.account, ...patch.account };
      if (patch.extraClaims) state.extraClaims = patch.extraClaims;
      return jsonResponse(200, { ok: true });
    }
    if (url.pathname === "/__mock/state" && request.method === "GET") {
      return jsonResponse(200, {
        stats: state.stats,
        calls: state.calls.length,
      });
    }
    state.unhandled.push(`${request.method} ${url.pathname}`);
    return jsonResponse(404, { error: "mock_unhandled" });
  }

  const mock = {
    tenantId,
    clientId,
    clientSecret,
    state,
    authority: AUTHORITY,
    now,
    handle,
    /** A drop-in `fetch`: free function, safe to pass around unbound. */
    fetch: (input, init) => handle(new Request(input, init)),
    jwks,
    mintIdToken,
    authorize,
    issueRefreshToken,
    /** Add and (by default) activate a freshly generated signing key; it is published. */
    async addKey({ kid, activate = true, publish = true } = {}) {
      const key = await generateSigningKey(kid ?? randomId("mock-kid-", 6));
      signingKeys.set(key.kid, key);
      if (publish) published.add(key.kid);
      if (activate) activeKid = key.kid;
      return key.kid;
    },
    /** Remove a key from the published JWKS (it can still sign, for negative tests). */
    unpublish(kid) {
      published.delete(kid);
    },
    publish(kid) {
      published.add(kid);
    },
    get activeKid() {
      return activeKid;
    },
    get calls() {
      return state.calls;
    },
    callsTo(pathSuffix) {
      return state.calls.filter((call) =>
        new URL(call.url).pathname.endsWith(pathSuffix),
      );
    },
  };
  return mock;
}

/* -------------------------------------------------------------------------- */
/* Loopback HTTP server (workerd integration tests)                            */
/* -------------------------------------------------------------------------- */

/**
 * Serve the mock over loopback HTTP. Returns `{ url, close }`. A Worker under
 * test reaches it through an injected fetch built with {@link rewriteFetch}.
 */
export async function startMockEntraServer(
  mock,
  { port = 0, host = "127.0.0.1" } = {},
) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const origin = `http://${req.headers.host ?? `${host}:${String(port)}`}`;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const init = { method: req.method, headers };
      if (req.method !== "GET" && req.method !== "HEAD") {
        init.body = Buffer.concat(chunks);
      }
      mock
        .handle(new Request(`${origin}${req.url}`, init), {
          strictOrigin: false,
        })
        .then(async (response) => {
          const outHeaders = {};
          response.headers.forEach((value, name) => {
            outHeaders[name] = value;
          });
          res.writeHead(response.status, outHeaders);
          res.end(Buffer.from(await response.arrayBuffer()));
        })
        .catch(() => {
          res.writeHead(502);
          res.end("mock failure");
        });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const url = `http://${host}:${String(address.port)}`;
  return {
    url,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

/**
 * A `fetch` that rewrites `https://login.microsoftonline.com/...` to a mock
 * server's base URL. Any other host is refused, so a stray request fails loudly.
 */
export function rewriteFetch(
  baseUrl,
  realFetch = (input, init) => fetch(input, init),
) {
  return (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== AUTHORITY) {
      return Promise.reject(new TypeError("rewriteFetch: unexpected host"));
    }
    return realFetch(
      new Request(`${baseUrl}${url.pathname}${url.search}`, request),
    );
  };
}

/* -------------------------------------------------------------------------- */
/* Harness: the route handlers wired to the mock and an in-memory session store */
/* -------------------------------------------------------------------------- */

/** `Set-Cookie` headers of a response, as `name -> {value, maxAge, raw}`. */
export function setCookies(response) {
  const jar = new Map();
  for (const raw of response.headers.getSetCookie()) {
    const [pair, ...attributes] = raw.split(";").map((part) => part.trim());
    const equals = pair.indexOf("=");
    const maxAge = attributes.find((attribute) =>
      attribute.startsWith("Max-Age="),
    );
    jar.set(pair.slice(0, equals), {
      value: pair.slice(equals + 1),
      maxAge:
        maxAge === undefined
          ? undefined
          : Number(maxAge.slice("Max-Age=".length)),
      raw,
    });
  }
  return jar;
}

/** Fold a response's Set-Cookie into a cookie jar (a cleared cookie is dropped). */
export function cookieJarAfter(response, existing = new Map()) {
  const jar = new Map(existing);
  for (const [name, cookie] of setCookies(response)) {
    if (cookie.value === "" || cookie.maxAge === 0) jar.delete(name);
    else jar.set(name, cookie.value);
  }
  return jar;
}

export function cookieString(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

export async function createAuthHarness(options = {}) {
  const auth = await import("../../dist/cloudflare/auth/index.js");
  const clock = createClock();
  const random = createRandom(options.seed ?? 7);
  const mock = await createMockEntra({
    now: clock.now,
    ...(options.mock ?? {}),
  });
  const env = authEnv(options.env);
  const config = auth.parseAuthConfig(env);
  const jwks = auth.createJwksCache({
    tenantId: config.tenantId,
    fetch: mock.fetch,
    now: clock.now,
  });
  const sessions = new Map();
  const events = [];
  const calls = { createSession: [], destroySession: [] };
  const deps = {
    config,
    jwks,
    fetch: mock.fetch,
    now: clock.now,
    random,
    onEvent: (event) => events.push(event),
    async createSession(principal, context) {
      calls.createSession.push({ principal, context });
      if (options.createSession) {
        return options.createSession(principal, context, { sessions, clock });
      }
      const sid = auth.newSessionId(random);
      const expiresAt = clock.now() + 10 * 60 * 60 * 1000;
      sessions.set(sid, { principal, expiresAt });
      return { sid, expiresAt };
    },
    async destroySession(sid) {
      calls.destroySession.push(sid);
      if (options.destroySession) return options.destroySession(sid);
      const entry = sessions.get(sid);
      sessions.delete(sid);
      return entry ? { loginHint: entry.principal.loginHint } : undefined;
    },
  };

  const request = (path, init = {}) =>
    new Request(`${PUBLIC_ORIGIN}${path}`, init);

  /** Run begin -> Entra authorize -> callback, returning every step. */
  async function signIn({
    path = "/auth/login",
    account,
    authorizeOptions,
    cookies = new Map(),
  } = {}) {
    const headers = cookies.size > 0 ? { cookie: cookieString(cookies) } : {};
    const begin = await auth.beginLogin(request(path, { headers }), deps);
    const afterBegin = cookieJarAfter(begin, cookies);
    const callbackUrl = mock.authorize(begin.headers.get("location"), {
      ...(account ? { account } : {}),
      ...(authorizeOptions ?? {}),
    });
    const callback = await auth.completeLogin(
      new Request(callbackUrl, {
        headers: { cookie: cookieString(afterBegin) },
      }),
      deps,
    );
    return {
      begin,
      callbackUrl,
      callback,
      cookies: cookieJarAfter(callback, afterBegin),
    };
  }

  return {
    auth,
    clock,
    random,
    mock,
    env,
    config,
    jwks,
    deps,
    sessions,
    events,
    calls,
    request,
    signIn,
  };
}
