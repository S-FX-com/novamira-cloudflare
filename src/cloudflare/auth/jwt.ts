// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RS256 JWT verification and the tenant JWKS cache (DESIGN §3, step 1).
 *
 * No JWT library, WebCrypto only. The verifier is deliberately narrow:
 *
 * - `alg` must be exactly `RS256`. `none`, `HS*` (the alg-confusion attack that
 *   uses the public JWK as an HMAC secret), `PS*`, `ES*` and anything else is
 *   rejected before any key is looked up.
 * - `kid` is required and selects the key from the tenant's own JWKS. Headers
 *   that name a key location or embed a key (`jku`, `x5u`, `jwk`, `x5c`) and
 *   `crit` are rejected outright: Entra sends none of them, and honouring any
 *   would let the token choose its own verification key.
 * - Tokens over 16 KiB are rejected before they are decoded.
 * - The signature is checked before the payload is even parsed.
 *
 * Claim validation (issuer, tenant, audience, time, nonce, membership) is the
 * caller's job: see `entra.ts`.
 */

import { ENTRA_AUTHORITY } from "./config.js";
import {
  base64urlDecode,
  defaultClock,
  isGuid,
  utf8Decode,
  utf8Encode,
  type Clock,
} from "./encoding.js";
import { AuthDenied } from "./errors.js";
import { defaultFetch, fetchBounded, type FetchLike } from "./http.js";

export const MAX_TOKEN_CHARS = 16 * 1024;

const ALLOWED_ALG = "RS256";
const FORBIDDEN_HEADER_FIELDS: readonly string[] = ["jku", "x5u", "jwk", "x5c"];
const MAX_KID_CHARS = 256;
/** A 2048-bit RSA modulus is 256 bytes; anything smaller is refused. */
const MIN_MODULUS_BYTES = 256;
const MAX_KEYS = 32;

export interface JwtHeader {
  readonly alg: string;
  readonly kid: string;
  readonly typ?: string;
}

export interface VerifiedJwt {
  readonly header: JwtHeader;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Resolves a `kid` to a verification key, or throws {@link AuthDenied}. */
export interface JwksProvider {
  getKey(kid: string): Promise<CryptoKey>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJsonSegment(
  segment: string,
  reason: "header_malformed" | "payload_malformed",
): Record<string, unknown> {
  const bytes = base64urlDecode(segment);
  if (bytes === null) {
    throw new AuthDenied("token_invalid", reason);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(bytes));
  } catch {
    throw new AuthDenied("token_invalid", reason);
  }
  if (!isPlainObject(parsed)) {
    throw new AuthDenied("token_invalid", reason);
  }
  return parsed;
}

function checkHeader(header: Record<string, unknown>): JwtHeader {
  if (header.alg !== ALLOWED_ALG) {
    throw new AuthDenied("token_invalid", "alg_not_allowed");
  }
  if ("crit" in header) {
    throw new AuthDenied("token_invalid", "header_crit");
  }
  for (const field of FORBIDDEN_HEADER_FIELDS) {
    if (field in header) {
      throw new AuthDenied("token_invalid", "header_forbidden_field");
    }
  }
  if (
    "typ" in header &&
    (typeof header.typ !== "string" || header.typ.toUpperCase() !== "JWT")
  ) {
    throw new AuthDenied("token_invalid", "typ_not_allowed");
  }
  const kid = header.kid;
  if (typeof kid !== "string" || kid === "" || kid.length > MAX_KID_CHARS) {
    throw new AuthDenied("token_invalid", "kid_missing");
  }
  return {
    alg: ALLOWED_ALG,
    kid,
    ...(typeof header.typ === "string" ? { typ: header.typ } : {}),
  };
}

/**
 * Verify an RS256 JWT against the keys behind `keys`.
 *
 * @throws {AuthDenied} `token_invalid` for any structural, header or signature
 *   problem; `idp_unavailable` if the key set could not be loaded at all.
 */
export async function verifyJwt(
  token: string,
  keys: JwksProvider,
): Promise<VerifiedJwt> {
  if (token.length > MAX_TOKEN_CHARS) {
    throw new AuthDenied("token_invalid", "token_too_large");
  }
  // The signature segment may be empty (an `alg: none` token): that is judged
  // by the header rule below, not hidden behind a generic "malformed".
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/u.test(token)) {
    throw new AuthDenied("token_invalid", "token_malformed");
  }
  const [encodedHeader, encodedPayload, encodedSignature] = token.split(
    ".",
  ) as [string, string, string];

  const header = checkHeader(
    decodeJsonSegment(encodedHeader, "header_malformed"),
  );
  const signature = base64urlDecode(encodedSignature);
  if (signature === null) {
    throw new AuthDenied("token_invalid", "token_malformed");
  }

  const key = await keys.getKey(header.kid);
  let valid: boolean;
  try {
    valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      signature,
      utf8Encode(`${encodedHeader}.${encodedPayload}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new AuthDenied("token_invalid", "signature_invalid");
  }

  return {
    header,
    payload: decodeJsonSegment(encodedPayload, "payload_malformed"),
  };
}

/* -------------------------------------------------------------------------- */
/* JWKS cache                                                                  */
/* -------------------------------------------------------------------------- */

export const JWKS_TTL_MS = 24 * 60 * 60 * 1000;
export const JWKS_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
/** Floor between *any* two fetch attempts when a `kid` is unknown. */
export const JWKS_UNKNOWN_KID_FLOOR_MS = 5 * 60 * 1000;
/** Floor between scheduled (non-forced) attempts, so an outage is not hammered. */
export const JWKS_MIN_ATTEMPT_INTERVAL_MS = 60 * 1000;
export const JWKS_MAX_BYTES = 256 * 1024;
export const JWKS_FETCH_TIMEOUT_MS = 5000;

export interface JwksCacheOptions {
  readonly tenantId: string;
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly ttlMs?: number;
  readonly refreshIntervalMs?: number;
  readonly unknownKidFloorMs?: number;
  readonly minAttemptIntervalMs?: number;
  readonly maxBytes?: number;
  readonly fetchTimeoutMs?: number;
}

export interface JwksCache extends JwksProvider {
  /** Force one fetch now (single-flight). Never throws; `true` if keys were installed. */
  refresh(): Promise<boolean>;
}

interface RsaJwk {
  readonly n: string;
  readonly e: string;
}

interface KeyEntry {
  readonly jwk: RsaJwk;
  imported?: Promise<CryptoKey>;
}

interface KeySet {
  readonly fetchedAt: number;
  readonly keys: Map<string, KeyEntry>;
}

function parseJwks(body: Uint8Array): Map<string, KeyEntry> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(body));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.keys)) {
    return null;
  }
  const keys = new Map<string, KeyEntry>();
  for (const candidate of (parsed.keys as unknown[]).slice(0, MAX_KEYS)) {
    if (!isPlainObject(candidate)) {
      continue;
    }
    const { kty, kid, n, e, use, alg } = candidate;
    if (kty !== "RSA") {
      continue;
    }
    if (use !== undefined && use !== "sig") {
      continue;
    }
    if (alg !== undefined && alg !== ALLOWED_ALG) {
      continue;
    }
    if (
      typeof kid !== "string" ||
      kid === "" ||
      kid.length > MAX_KID_CHARS ||
      typeof n !== "string" ||
      typeof e !== "string"
    ) {
      continue;
    }
    const modulus = base64urlDecode(n);
    const exponent = base64urlDecode(e);
    if (
      modulus === null ||
      exponent === null ||
      modulus.length < MIN_MODULUS_BYTES ||
      exponent.length === 0
    ) {
      continue;
    }
    // First entry wins on a duplicate `kid`.
    if (!keys.has(kid)) {
      keys.set(kid, { jwk: { n, e } });
    }
  }
  return keys.size > 0 ? keys : null;
}

/**
 * The in-isolate JWKS cache for one tenant.
 *
 * Policy (Microsoft's signing-key-rollover guidance, DESIGN §3):
 * keys are valid for 24 h from the last successful fetch; a lookup refreshes
 * them when they are an hour old (at most one attempt a minute); an unknown
 * `kid` forces one refresh, but never within five minutes of the previous
 * attempt; a failed refresh keeps the last-known-good keys; a successful one
 * replaces the whole set (a key Microsoft retired stops validating). Concurrent
 * lookups share one in-flight fetch. The isolate holds no state across
 * eviction, which is fine: ID tokens are validated only at sign-in.
 *
 * Only `https://login.microsoftonline.com/{tenant}/discovery/v2.0/keys` is ever
 * fetched.
 */
export function createJwksCache(options: JwksCacheOptions): JwksCache {
  if (!isGuid(options.tenantId)) {
    throw new TypeError("createJwksCache requires a tenant GUID.");
  }
  const url = `${ENTRA_AUTHORITY}/${options.tenantId.toLowerCase()}/discovery/v2.0/keys`;
  const fetchImpl = options.fetch ?? defaultFetch;
  const now = options.now ?? defaultClock;
  const ttlMs = options.ttlMs ?? JWKS_TTL_MS;
  const refreshIntervalMs =
    options.refreshIntervalMs ?? JWKS_REFRESH_INTERVAL_MS;
  const unknownKidFloorMs =
    options.unknownKidFloorMs ?? JWKS_UNKNOWN_KID_FLOOR_MS;
  const minAttemptIntervalMs =
    options.minAttemptIntervalMs ?? JWKS_MIN_ATTEMPT_INTERVAL_MS;
  const maxBytes = options.maxBytes ?? JWKS_MAX_BYTES;
  const timeoutMs = options.fetchTimeoutMs ?? JWKS_FETCH_TIMEOUT_MS;

  let current: KeySet | null = null;
  let lastAttemptAt: number | null = null;
  let inflight: Promise<boolean> | null = null;

  const elapsedSince = (then: number | null): number =>
    then === null ? Number.POSITIVE_INFINITY : Math.max(0, now() - then);

  const doRefresh = async (): Promise<boolean> => {
    lastAttemptAt = now();
    const result = await fetchBounded(
      fetchImpl,
      url,
      { method: "GET", headers: { accept: "application/json" } },
      { timeoutMs, maxBytes },
    );
    if (!result.ok || result.status !== 200) {
      return false;
    }
    const keys = parseJwks(result.body);
    if (keys === null) {
      return false;
    }
    current = { fetchedAt: now(), keys };
    return true;
  };

  const refresh = (): Promise<boolean> => {
    inflight ??= doRefresh().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  const importKey = (entry: KeyEntry): Promise<CryptoKey> => {
    entry.imported ??= crypto.subtle.importKey(
      "jwk",
      {
        kty: "RSA",
        n: entry.jwk.n,
        e: entry.jwk.e,
        alg: ALLOWED_ALG,
        ext: true,
      },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return entry.imported;
  };

  const importOrDeny = async (entry: KeyEntry): Promise<CryptoKey> => {
    try {
      return await importKey(entry);
    } catch {
      throw new AuthDenied("token_invalid", "key_unusable");
    }
  };

  const getKey = async (kid: string): Promise<CryptoKey> => {
    // Expire a key set that outlived its TTL: never serve keys older than 24 h.
    if (current !== null && elapsedSince(current.fetchedAt) >= ttlMs) {
      current = null;
    }

    let refreshedThisCall = false;
    const stale =
      current === null || elapsedSince(current.fetchedAt) >= refreshIntervalMs;
    if (!stale) {
      const hit = current?.keys.get(kid);
      if (hit !== undefined) {
        return importOrDeny(hit);
      }
    }
    if (stale && elapsedSince(lastAttemptAt) >= minAttemptIntervalMs) {
      refreshedThisCall = await refresh();
    } else if (inflight !== null) {
      // Someone else is already fetching: wait for them rather than fail.
      refreshedThisCall = await inflight;
    }

    if (current === null) {
      throw new AuthDenied("idp_unavailable", "jwks_unavailable");
    }
    let entry = current.keys.get(kid);
    if (entry === undefined && !refreshedThisCall) {
      // Unknown kid: one forced refresh, floored at once per five minutes.
      if (elapsedSince(lastAttemptAt) >= unknownKidFloorMs) {
        await refresh();
        entry = current.keys.get(kid);
      }
    }
    if (entry === undefined) {
      throw new AuthDenied("token_invalid", "kid_unknown");
    }
    return importOrDeny(entry);
  };

  return { getKey, refresh };
}
