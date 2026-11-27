// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The stateless login-transaction cookie (DESIGN §3, "Login transaction").
 *
 * `state`, the PKCE verifier, the `nonce`, the validated `returnTo`, the
 * silent flag and an expiry are sealed with AES-256-GCM into the
 * `__Host-hq_login` cookie. There is no server-side record: the transaction is
 * bound to the browser that started it, tamper-evident, confidential (the PKCE
 * verifier never reaches the browser in the clear), and single-use because the
 * callback clears the cookie.
 *
 * The AES key is derived from `SESSION_SIGNING_KEY` with HKDF-SHA-256 under a
 * fixed salt and a per-purpose `info` label, and the label is also the GCM
 * additional data, so a sealed value from one purpose never opens as another.
 */

import {
  base64urlDecode,
  base64urlEncode,
  defaultRandomBytes,
  utf8Decode,
  utf8Encode,
  type Bytes,
  type RandomBytes,
} from "./encoding.js";
import { AuthDenied } from "./errors.js";

const SEAL_VERSION = "v1";
const SEAL_SALT = utf8Encode("novamira-hq/seal/v1");
const IV_BYTES = 12;
const MAX_SEALED_CHARS = 4096;

export const LOGIN_SEAL_LABEL = "novamira-hq/login-transaction/v1";

async function deriveSealKey(
  masterKey: Bytes,
  label: string,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    masterKey,
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: SEAL_SALT,
      info: utf8Encode(label),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/** Seal a JSON value: `v1.<iv>.<ciphertext+tag>`, all base64url. */
export async function sealJson(
  masterKey: Bytes,
  label: string,
  value: unknown,
  random: RandomBytes = defaultRandomBytes,
): Promise<string> {
  const key = await deriveSealKey(masterKey, label, "encrypt");
  const iv = random(IV_BYTES);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Encode(label), tagLength: 128 },
    key,
    utf8Encode(JSON.stringify(value)),
  );
  return `${SEAL_VERSION}.${base64urlEncode(iv)}.${base64urlEncode(new Uint8Array(ciphertext))}`;
}

/** Open a sealed value; `null` for anything that is not an authentic one. */
export async function openJson(
  masterKey: Bytes,
  label: string,
  sealed: string,
): Promise<unknown> {
  if (sealed.length > MAX_SEALED_CHARS) {
    return null;
  }
  const parts = sealed.split(".");
  if (parts.length !== 3 || parts[0] !== SEAL_VERSION) {
    return null;
  }
  const iv = base64urlDecode(parts[1] ?? "");
  const ciphertext = base64urlDecode(parts[2] ?? "");
  if (
    iv?.length !== IV_BYTES ||
    ciphertext === null ||
    ciphertext.length < 16
  ) {
    return null;
  }
  try {
    const key = await deriveSealKey(masterKey, label, "decrypt");
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: utf8Encode(label),
        tagLength: 128,
      },
      key,
      ciphertext,
    );
    return JSON.parse(utf8Decode(new Uint8Array(plaintext))) as unknown;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* returnTo                                                                    */
/* -------------------------------------------------------------------------- */

const MAX_RETURN_TO_CHARS = 2048;
const RETURN_TO_BASE = "https://return-to.invalid";

/**
 * Paths that are never a post-login destination: the sign-in flow itself
 * (a redirect loop), the OAuth/MCP protocol endpoints, and the dashboard's
 * fragment endpoints (a navigation there would render a raw event stream).
 */
const FORBIDDEN_RETURN_PREFIXES: readonly string[] = [
  "/auth",
  "/oauth",
  "/authorize",
  "/mcp",
  "/.well-known",
  "/_dashboard",
];

function underForbiddenPrefix(path: string): boolean {
  const lowered = path.toLowerCase();
  return FORBIDDEN_RETURN_PREFIXES.some(
    (prefix) =>
      lowered === prefix ||
      lowered.startsWith(`${prefix}/`) ||
      lowered.startsWith(`${prefix}?`),
  );
}

/**
 * Validate a post-login destination. Returns the path (and query) when it is a
 * same-origin relative path that is already in canonical form, otherwise `null`.
 *
 * The raw string is screened *before* any URL parsing, because the URL parser
 * silently strips tabs and newlines (`/\t/evil.com` would parse as
 * `//evil.com`) and turns backslashes into slashes. Then the parser is used as
 * an oracle: the result must keep the base's origin and reproduce the input
 * exactly, which rejects dot segments, `%2e%2e`, raw non-ASCII and fragments.
 */
export function parseReturnTo(raw: unknown): string | null {
  if (
    typeof raw !== "string" ||
    raw === "" ||
    raw.length > MAX_RETURN_TO_CHARS
  ) {
    return null;
  }
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    // Controls, DEL, anything non-ASCII, and the backslash.
    if (code < 0x20 || code > 0x7e || code === 0x5c) {
      return null;
    }
  }
  if (!raw.startsWith("/") || raw.startsWith("//")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw, RETURN_TO_BASE);
  } catch {
    return null;
  }
  if (url.origin !== RETURN_TO_BASE) {
    return null;
  }
  const canonical = `${url.pathname}${url.search}`;
  if (canonical !== raw) {
    return null;
  }
  if (underForbiddenPrefix(url.pathname)) {
    return null;
  }
  return canonical;
}

/** {@link parseReturnTo} with `/` as the fallback. */
export function safeReturnTo(raw: unknown): string {
  return parseReturnTo(raw) ?? "/";
}

/* -------------------------------------------------------------------------- */
/* Login transaction                                                           */
/* -------------------------------------------------------------------------- */

export const LOGIN_TRANSACTION_TTL_MS = 10 * 60 * 1000;

export interface LoginTransaction {
  readonly state: string;
  /** The PKCE code verifier. Secret; lives only in the sealed cookie. */
  readonly verifier: string;
  readonly nonce: string;
  readonly returnTo: string;
  /** `prompt=none` silent re-validation of an existing session. */
  readonly silent: boolean;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;

export async function sealLoginTransaction(
  masterKey: Bytes,
  transaction: LoginTransaction,
  random: RandomBytes = defaultRandomBytes,
): Promise<string> {
  return sealJson(
    masterKey,
    LOGIN_SEAL_LABEL,
    {
      v: 1,
      s: transaction.state,
      c: transaction.verifier,
      n: transaction.nonce,
      r: transaction.returnTo,
      q: transaction.silent,
      e: transaction.expiresAt,
    },
    random,
  );
}

/**
 * Open and validate a login cookie.
 *
 * @throws {AuthDenied} `state_invalid` if it is not an authentic transaction
 *   of the expected shape (tampered, truncated, from another purpose),
 *   `login_expired` if it is authentic but past its expiry.
 */
export async function openLoginTransaction(
  masterKey: Bytes,
  sealed: string,
  now: number,
): Promise<LoginTransaction> {
  const value = await openJson(masterKey, LOGIN_SEAL_LABEL, sealed);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AuthDenied("state_invalid", "login_cookie_invalid");
  }
  const record = value as Record<string, unknown>;
  const { v, s, c, n, r, q, e } = record;
  if (
    v !== 1 ||
    typeof s !== "string" ||
    !TOKEN_PATTERN.test(s) ||
    typeof c !== "string" ||
    !TOKEN_PATTERN.test(c) ||
    typeof n !== "string" ||
    !TOKEN_PATTERN.test(n) ||
    typeof q !== "boolean" ||
    typeof e !== "number" ||
    !Number.isFinite(e)
  ) {
    throw new AuthDenied("state_invalid", "login_cookie_invalid");
  }
  // Re-validate on open: defence in depth should a bug ever seal a bad value.
  const returnTo = parseReturnTo(r);
  if (returnTo === null) {
    throw new AuthDenied("state_invalid", "login_cookie_invalid");
  }
  if (now >= e) {
    throw new AuthDenied("login_expired", "login_expired");
  }
  return {
    state: s,
    verifier: c,
    nonce: n,
    returnTo,
    silent: q,
    expiresAt: e,
  };
}
