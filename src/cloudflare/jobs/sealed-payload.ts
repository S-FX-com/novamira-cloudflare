// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Encrypts the payload of a cleanup obligation before it reaches the ledger.
 *
 * `CleanupLedger` stores whatever bytes it is given and never sees a plaintext
 * secret (a WHM session cookie, the paths of a temporary installer). Sealing is
 * therefore this package's job, and it uses the same AES-256-GCM envelope and
 * key ring as the stored credentials (`src/cloudflare/do/crypto`), with its own
 * AAD context so a ledger payload can never be replayed as a credential or as
 * another obligation's payload.
 *
 * Layout of the sealed bytes (all integers big-endian):
 *
 * ```text
 * 1 byte   format version (1)
 * 4 bytes  key version
 * 4 bytes  record version
 * 12 bytes IV
 * n bytes  ciphertext + 16-byte tag
 * ```
 */

import { createHash } from "node:crypto";

import {
  decryptCredential,
  encryptCredential,
  type EncryptedRecord,
  type EnvelopeOptions,
  type KeyRing,
} from "../do/crypto/index.js";
import { canonicalJson } from "../do/stores/runtime-util.js";

const FORMAT_VERSION = 1;
const HEADER_BYTES = 1 + 4 + 4 + 12;
const DOMAIN = "novamira-hq/cleanup-ledger";

export interface PayloadSealer {
  /** Encrypt `value` (JSON) bound to `context` (for example `job:<id>:whm-session`). */
  seal(context: string, value: unknown): Promise<Uint8Array>;
  /** Decrypt. Rejects on any tampering, a wrong `context` or a retired key. */
  open(context: string, bytes: Uint8Array): Promise<unknown>;
}

function contextId(context: string): string {
  return createHash("sha256").update(`${DOMAIN}\u0000${context}`).digest("hex");
}

export function createPayloadSealer(
  ring: KeyRing,
  workspaceId: string,
  options: EnvelopeOptions = {},
): PayloadSealer {
  return {
    async seal(context, value) {
      const record = await encryptCredential(
        ring,
        { workspaceId, credentialId: contextId(context) },
        canonicalJson(value),
        options,
      );
      const out = new Uint8Array(HEADER_BYTES + record.ciphertext.length);
      const view = new DataView(out.buffer);
      out[0] = FORMAT_VERSION;
      view.setUint32(1, record.keyVersion, false);
      view.setUint32(5, record.recordVersion, false);
      out.set(record.iv, 9);
      out.set(record.ciphertext, HEADER_BYTES);
      return out;
    },

    async open(context, bytes) {
      if (bytes.length <= HEADER_BYTES || bytes[0] !== FORMAT_VERSION)
        throw new TypeError("The sealed cleanup payload is malformed.");
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const record: EncryptedRecord = {
        keyVersion: view.getUint32(1, false),
        recordVersion: view.getUint32(5, false),
        iv: bytes.slice(9, HEADER_BYTES),
        ciphertext: bytes.slice(HEADER_BYTES),
      };
      const plaintext = await decryptCredential(
        ring,
        { workspaceId, credentialId: contextId(context) },
        record,
        options.subtle === undefined ? {} : { subtle: options.subtle },
      );
      return JSON.parse(plaintext) as unknown;
    },
  };
}
