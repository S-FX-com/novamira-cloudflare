// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { isCredentialId } from "../../../credentials/neutral.js";
import { CredentialCryptoError } from "./errors.js";
import type { KeyRing } from "./key-ring.js";

/**
 * The AES-256-GCM credential envelope (docs/hosted/DESIGN.md section 5).
 *
 * A record is `{ keyVersion, recordVersion, iv, ciphertext }`. The ciphertext
 * includes the 16-byte GCM tag. The metadata lives in row columns, not inside
 * the plaintext, and is bound into the AAD so that none of it can be edited
 * without failing authentication.
 *
 * Rules this module enforces and its tests pin:
 *
 * - a fresh random 96-bit IV for every write, never derived, never reused;
 * - AAD = domain tag + workspace id + credential id + key version + record
 *   version, length-prefixed so adjacent fields can never run together;
 * - the highest key version encrypts, every configured version decrypts;
 * - every failure THROWS a {@link CredentialCryptoError}. Nothing here ever
 *   returns `undefined` for a record that exists: the credential store reads
 *   `undefined` as "positively absent" and a rollback acts on that;
 * - error messages are fixed strings: no key bytes, plaintext, ciphertext or
 *   WebCrypto error text.
 */

/** Plaintext layout version. Bumping it is a data migration (see rotation). */
export const CREDENTIAL_ENVELOPE_VERSION = 1;
export const SUPPORTED_RECORD_VERSIONS: readonly number[] = [
  CREDENTIAL_ENVELOPE_VERSION,
];

/** Bound into every AAD; separates this use of the keys from any other. */
export const AAD_DOMAIN = "novamira-hq/credential-envelope";

/** 96-bit IV, the size AES-GCM is specified and fastest for. */
export const IV_BYTES = 12;
/** 128-bit tag, appended to the ciphertext by WebCrypto. */
export const TAG_BYTES = 16;
/** A record is `{"version":1,"secret":"..."}`; secrets are far smaller. */
export const MAX_PLAINTEXT_BYTES = 256 * 1024;
const MAX_WORKSPACE_ID_LENGTH = 128;
const UINT32_MAX = 0xffff_ffff;

export interface EncryptedRecord {
  readonly keyVersion: number;
  readonly recordVersion: number;
  /** Exactly {@link IV_BYTES} bytes. */
  readonly iv: Uint8Array;
  /** Ciphertext followed by the 16-byte tag. */
  readonly ciphertext: Uint8Array;
}

/** What a record is bound to. Both parts are part of the AAD. */
export interface EnvelopeContext {
  readonly workspaceId: string;
  /** 64 lowercase hexadecimal characters (`credentialId()` or the Pro license id). */
  readonly credentialId: string;
}

export type RandomBytes = (length: number) => Uint8Array<ArrayBuffer>;

export interface EnvelopeOptions {
  /** Secure random source. Tests inject one; production uses `crypto`. */
  readonly random?: RandomBytes;
  readonly subtle?: SubtleCrypto;
}

const encoder = new TextEncoder();

function defaultRandom(length: number): Uint8Array<ArrayBuffer> {
  try {
    return crypto.getRandomValues(new Uint8Array(length));
  } catch {
    throw new CredentialCryptoError("random_unavailable");
  }
}

function assertContext(context: EnvelopeContext): void {
  const { workspaceId, credentialId } = context;
  if (
    typeof workspaceId !== "string" ||
    workspaceId.length === 0 ||
    workspaceId.length > MAX_WORKSPACE_ID_LENGTH ||
    workspaceId.includes("\u0000") ||
    typeof credentialId !== "string" ||
    !isCredentialId(credentialId)
  )
    throw new CredentialCryptoError("context_invalid");
}

function uint32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX)
    throw new CredentialCryptoError("record_invalid");
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

/**
 * The additional authenticated data. Each text field is preceded by its
 * big-endian uint32 byte length, so `("ab", "c")` and `("a", "bc")` can never
 * produce the same bytes; the two versions are fixed-width big-endian uint32.
 */
export function buildAad(
  context: EnvelopeContext,
  keyVersion: number,
  recordVersion: number,
): Uint8Array<ArrayBuffer> {
  assertContext(context);
  const parts: Uint8Array[] = [];
  for (const text of [AAD_DOMAIN, context.workspaceId, context.credentialId]) {
    const bytes = encoder.encode(text);
    parts.push(uint32(bytes.length), bytes);
  }
  parts.push(uint32(keyVersion), uint32(recordVersion));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Encrypt `plaintext` under the ring's current key with a fresh random IV. */
export async function encryptCredential(
  ring: KeyRing,
  context: EnvelopeContext,
  plaintext: string,
  options: EnvelopeOptions = {},
): Promise<EncryptedRecord> {
  const keyVersion = ring.currentVersion;
  const recordVersion = CREDENTIAL_ENVELOPE_VERSION;
  const aad = buildAad(context, keyVersion, recordVersion);
  const data = encoder.encode(plaintext);
  try {
    if (data.length === 0 || data.length > MAX_PLAINTEXT_BYTES)
      throw new CredentialCryptoError("plaintext_invalid");
    const key = ring.keyFor(keyVersion);
    if (key === undefined) throw new CredentialCryptoError("key_unavailable");
    const iv = (options.random ?? defaultRandom)(IV_BYTES);
    if (iv.length !== IV_BYTES)
      throw new CredentialCryptoError("random_unavailable");
    let ciphertext: Uint8Array<ArrayBuffer>;
    try {
      ciphertext = new Uint8Array(
        await (options.subtle ?? crypto.subtle).encrypt(
          {
            name: "AES-GCM",
            iv,
            additionalData: aad,
            tagLength: TAG_BYTES * 8,
          },
          key,
          data,
        ),
      );
    } catch {
      throw new CredentialCryptoError("authentication_failed");
    }
    return { keyVersion, recordVersion, iv: Uint8Array.from(iv), ciphertext };
  } finally {
    data.fill(0);
  }
}

function assertRecordShape(record: EncryptedRecord): void {
  if (
    !Number.isSafeInteger(record.keyVersion) ||
    record.keyVersion < 1 ||
    record.keyVersion > UINT32_MAX ||
    !Number.isSafeInteger(record.recordVersion) ||
    !(record.iv instanceof Uint8Array) ||
    record.iv.length !== IV_BYTES ||
    !(record.ciphertext instanceof Uint8Array) ||
    record.ciphertext.length <= TAG_BYTES ||
    record.ciphertext.length > MAX_PLAINTEXT_BYTES + TAG_BYTES
  )
    throw new CredentialCryptoError("record_invalid");
  if (!SUPPORTED_RECORD_VERSIONS.includes(record.recordVersion))
    throw new CredentialCryptoError("record_version_unsupported");
}

/**
 * Decrypt a record. Throws on a missing key version, a malformed or truncated
 * record, and on every authentication failure (tampered ciphertext, IV, tag,
 * key version or record version; a different workspace or credential id).
 */
export async function decryptCredential(
  ring: KeyRing,
  context: EnvelopeContext,
  record: EncryptedRecord,
  options: Pick<EnvelopeOptions, "subtle"> = {},
): Promise<string> {
  assertContext(context);
  assertRecordShape(record);
  const key = ring.keyFor(record.keyVersion);
  if (key === undefined)
    throw new CredentialCryptoError("key_unavailable", {
      keyVersion: record.keyVersion,
    });
  const aad = buildAad(context, record.keyVersion, record.recordVersion);
  let plaintext: Uint8Array<ArrayBuffer>;
  try {
    plaintext = new Uint8Array(
      await (options.subtle ?? crypto.subtle).decrypt(
        {
          name: "AES-GCM",
          iv: Uint8Array.from(record.iv),
          additionalData: aad,
          tagLength: TAG_BYTES * 8,
        },
        key,
        Uint8Array.from(record.ciphertext),
      ),
    );
  } catch {
    throw new CredentialCryptoError("authentication_failed");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } catch {
    throw new CredentialCryptoError("plaintext_invalid");
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Decrypt under the record's own key version and encrypt again under the
 * ring's current one with a fresh IV. Pure: it neither reads nor writes any
 * store, which is what lets the rotation sweep compare-and-swap afterwards.
 */
export async function reencryptCredential(
  ring: KeyRing,
  context: EnvelopeContext,
  record: EncryptedRecord,
  options: EnvelopeOptions = {},
): Promise<EncryptedRecord> {
  const plaintext = await decryptCredential(ring, context, record, options);
  return encryptCredential(ring, context, plaintext, options);
}
