// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { CredentialCryptoError } from "./errors.js";

/** Every master key is a raw AES-256 key. */
export const MASTER_KEY_BYTES = 32;

/**
 * `MASTER_KEY_V<n>`: a positive integer without leading zeros, so `V1` and
 * `V01` can never both name version 1. The bound keeps the version a safe
 * integer and a plain SQLite INTEGER.
 */
const MASTER_KEY_NAME = /^MASTER_KEY_V([1-9][0-9]{0,8})$/;
const MASTER_KEY_PREFIX = "MASTER_KEY_V";

const STANDARD_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Strict base64 / base64url decoder.
 *
 * `atob` and `Buffer.from(x, "base64")` both skip characters they do not
 * understand (whitespace, stray punctuation), which would let a damaged secret
 * decode to a different, still 32-byte key. This decoder accepts exactly one
 * alphabet per value, optional correct padding, no whitespace, and rejects
 * non-canonical trailing bits. Returns `undefined` on any irregularity.
 */
export function decodeBase64Strict(
  text: string,
): Uint8Array<ArrayBuffer> | undefined {
  let body = text;
  let padding = 0;
  while (body.endsWith("=")) {
    body = body.slice(0, -1);
    padding += 1;
  }
  if (padding > 2 || (padding > 0 && (body.length + padding) % 4 !== 0))
    return undefined;
  if (body.length === 0 || body.length % 4 === 1) return undefined;
  const usesUrl = body.includes("-") || body.includes("_");
  const usesStandard = body.includes("+") || body.includes("/");
  if (usesUrl && usesStandard) return undefined;
  const alphabet = usesUrl ? URL_ALPHABET : STANDARD_ALPHABET;

  const out = new Uint8Array(Math.floor((body.length * 6) / 8));
  let accumulator = 0;
  let bits = 0;
  let index = 0;
  for (const char of body) {
    const value = alphabet.indexOf(char);
    if (value === -1) return undefined;
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index] = (accumulator >> bits) & 0xff;
      index += 1;
      accumulator &= (1 << bits) - 1;
    }
  }
  // Canonical encodings leave the unused trailing bits zero.
  if (accumulator !== 0) return undefined;
  return out;
}

function invalidKey(name: string): CredentialCryptoError {
  return new CredentialCryptoError("key_ring_invalid", { variable: name });
}

/**
 * Collect the raw master keys from an env-like object.
 *
 * Only the values of `MASTER_KEY_V<n>` names are read: every other binding's
 * name is looked at (to find the key names) and its value is never touched. A
 * name that starts with `MASTER_KEY_V` but is not exactly
 * `MASTER_KEY_V<positive integer>` is an error, not an ignored variable: a
 * mistyped rotation secret that silently vanished would leave the operator
 * believing the new key is installed. A declared-but-undefined binding is
 * skipped (the hand-written `Env` type makes every key optional).
 *
 * The values are decoded strictly and must be exactly 32 bytes. Nothing about a
 * rejected value, not even its length, appears in the error.
 */
export function parseMasterKeys(
  env: object,
): Map<number, Uint8Array<ArrayBuffer>> {
  const keys = new Map<number, Uint8Array<ArrayBuffer>>();
  for (const name of Object.keys(env)) {
    if (!name.startsWith(MASTER_KEY_PREFIX)) continue;
    const match = MASTER_KEY_NAME.exec(name);
    if (match === null) throw invalidKey(name);
    const value = (env as Record<string, unknown>)[name];
    if (value === undefined) continue;
    if (typeof value !== "string") throw invalidKey(name);
    const version = Number(match[1]);
    const decoded = decodeBase64Strict(value);
    if (decoded?.length !== MASTER_KEY_BYTES) throw invalidKey(name);
    keys.set(version, decoded);
  }
  if (keys.size === 0) throw new CredentialCryptoError("key_ring_empty");
  return keys;
}

/**
 * The versioned master keys. The highest version encrypts every new write; all
 * versions decrypt, which is what makes rotation possible: records written under
 * an older version stay readable until the re-encryption sweep has moved them.
 *
 * The AES keys are imported non-extractable; the raw bytes are zeroed right
 * after import. Nothing on this object serialises or prints key material.
 */
export class KeyRing {
  readonly #keys: ReadonlyMap<number, CryptoKey>;
  readonly currentVersion: number;
  /** Ascending. */
  readonly versions: readonly number[];

  constructor(keys: ReadonlyMap<number, CryptoKey>) {
    if (keys.size === 0) throw new CredentialCryptoError("key_ring_empty");
    this.#keys = new Map(keys);
    this.versions = [...keys.keys()].sort((a, b) => a - b);
    this.currentVersion = this.versions[this.versions.length - 1] ?? 0;
    Object.freeze(this);
  }

  /** The AES-GCM key for `version`, or `undefined` when it is not configured. */
  keyFor(version: number): CryptoKey | undefined {
    return this.#keys.get(version);
  }

  has(version: number): boolean {
    return this.#keys.has(version);
  }

  toJSON(): { currentVersion: number; versions: readonly number[] } {
    return { currentVersion: this.currentVersion, versions: this.versions };
  }
}

/** Import raw 32-byte keys into a {@link KeyRing}; the inputs are zeroed. */
export async function keyRingFromKeys(
  raw: ReadonlyMap<number, Uint8Array<ArrayBuffer>>,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<KeyRing> {
  const imported = new Map<number, CryptoKey>();
  try {
    for (const [version, bytes] of raw) {
      if (
        !Number.isSafeInteger(version) ||
        version < 1 ||
        bytes.length !== MASTER_KEY_BYTES
      )
        throw new CredentialCryptoError("key_ring_invalid");
      imported.set(
        version,
        await subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [
          "encrypt",
          "decrypt",
        ]),
      );
    }
  } catch (error) {
    if (error instanceof CredentialCryptoError) throw error;
    throw new CredentialCryptoError("key_ring_invalid");
  } finally {
    for (const bytes of raw.values()) bytes.fill(0);
  }
  return new KeyRing(imported);
}

/** Parse `MASTER_KEY_V<n>` secrets from an env-like object into a key ring. */
export async function loadKeyRing(
  env: object,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<KeyRing> {
  return keyRingFromKeys(parseMasterKeys(env), subtle);
}
