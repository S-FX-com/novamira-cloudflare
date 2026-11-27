// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Small, dependency-free byte/text helpers shared by the Entra auth modules.
 *
 * Everything here is pure and runs unchanged under Node and workerd (WebCrypto
 * only). Nothing in this file logs, and nothing in it ever puts input values
 * into an error message: callers pass tokens, MACs and keys through these
 * functions, so a message that echoed its input would leak them.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export type Bytes = Uint8Array<ArrayBuffer>;

export function utf8Encode(text: string): Bytes {
  return encoder.encode(text);
}

/** Strict UTF-8 decode; throws `TypeError` on malformed input. */
export function utf8Decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_LOOKUP: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64URL_ALPHABET.length; index += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

/** Unpadded base64url (RFC 4648 §5). */
export function base64urlEncode(bytes: Uint8Array): string {
  let output = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const triple =
      ((bytes[index] ?? 0) << 16) |
      ((bytes[index + 1] ?? 0) << 8) |
      (bytes[index + 2] ?? 0);
    output +=
      BASE64URL_ALPHABET.charAt((triple >> 18) & 63) +
      BASE64URL_ALPHABET.charAt((triple >> 12) & 63) +
      BASE64URL_ALPHABET.charAt((triple >> 6) & 63) +
      BASE64URL_ALPHABET.charAt(triple & 63);
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const value = bytes[index] ?? 0;
    output +=
      BASE64URL_ALPHABET.charAt(value >> 2) +
      BASE64URL_ALPHABET.charAt((value << 4) & 63);
  } else if (remaining === 2) {
    const pair = ((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0);
    output +=
      BASE64URL_ALPHABET.charAt(pair >> 10) +
      BASE64URL_ALPHABET.charAt((pair >> 4) & 63) +
      BASE64URL_ALPHABET.charAt((pair << 2) & 63);
  }
  return output;
}

/**
 * Strict, canonical, unpadded base64url decode. Returns `null` for any input
 * that is not exactly what {@link base64urlEncode} would have produced: wrong
 * alphabet, padding, impossible length, or non-zero trailing bits. Canonical
 * only, because a malleable encoding of a MAC or a token segment would give an
 * attacker many distinct strings for one verified value.
 */
export function base64urlDecode(text: string): Bytes | null {
  const length = text.length;
  if (length % 4 === 1) {
    return null;
  }
  const bytes = new Uint8Array(Math.floor((length * 3) / 4));
  let written = 0;
  let accumulator = 0;
  let bits = 0;
  for (let index = 0; index < length; index += 1) {
    const code = text.charCodeAt(index);
    const value = code < 128 ? (BASE64URL_LOOKUP[code] ?? -1) : -1;
    if (value < 0) {
      return null;
    }
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[written] = (accumulator >> bits) & 0xff;
      written += 1;
      accumulator &= (1 << bits) - 1;
    }
  }
  // Canonical: the unused trailing bits must be zero.
  if (accumulator !== 0) {
    return null;
  }
  return bytes;
}

/** Standard or URL-safe base64, padded or not. Used for operator-supplied keys. */
export function base64Decode(text: string): Bytes | null {
  const stripped = text.replace(/=+$/u, "");
  if (!/^[A-Za-z0-9+/_-]*$/u.test(stripped)) {
    return null;
  }
  // Reject mixing the two alphabets.
  if (/[+/]/u.test(stripped) && /[_-]/u.test(stripped)) {
    return null;
  }
  const url = stripped.replace(/\+/gu, "-").replace(/\//gu, "_");
  // Padding, when present, must make the length a multiple of four.
  if (stripped.length !== text.length && text.length % 4 !== 0) {
    return null;
  }
  return base64urlDecode(url);
}

export function hexEncode(bytes: Uint8Array): string {
  let output = "";
  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

/**
 * Constant-time equality for two byte strings.
 *
 * Runs over `max(a.length, b.length)` bytes and folds the length difference
 * into the result, so neither the position of the first difference nor an early
 * length check is observable through timing. `node:crypto.timingSafeEqual`
 * requires equal lengths (it throws otherwise), which would turn a length
 * mismatch into an observable branch.
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

/** Constant-time equality for two strings (compared as UTF-8). */
export function timingSafeEqualText(a: string, b: string): boolean {
  return timingSafeEqualBytes(utf8Encode(a), utf8Encode(b));
}

/** The default randomness source: `crypto.getRandomValues`. */
export type RandomBytes = (length: number) => Bytes;

export const defaultRandomBytes: RandomBytes = (length) => {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
};

/** `n` random bytes as unpadded base64url. */
export function randomToken(random: RandomBytes, length: number): string {
  return base64urlEncode(random(length));
}

export type Clock = () => number;

export const defaultClock: Clock = () => Date.now();

const GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isGuid(value: unknown): value is string {
  return typeof value === "string" && GUID_PATTERN.test(value);
}

/** Display strings only: bounded, no control characters, never an identity key. */
export function cleanDisplay(value: unknown, maxLength = 256): string | null {
  if (typeof value !== "string") {
    return null;
  }
  let stripped = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const isControl =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029;
    if (!isControl) {
      stripped += character;
    }
  }
  const trimmed = stripped.trim();
  if (trimmed === "") {
    return null;
  }
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}
