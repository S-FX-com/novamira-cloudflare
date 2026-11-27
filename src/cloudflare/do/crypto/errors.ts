// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { CliError, type ErrorCode } from "../../../errors.js";

/**
 * Why a credential cryptographic operation failed.
 *
 * Every reason has a fixed message. None of them may ever carry key material,
 * plaintext, ciphertext or a WebCrypto error: the credential store attaches a
 * thrown error as the `cause` of other errors, and those travel to logs and
 * dashboards.
 */
export type CredentialCryptoReason =
  /** A `MASTER_KEY_V<n>` secret is missing, malformed or the wrong size. */
  | "key_ring_invalid"
  /** No `MASTER_KEY_V<n>` secret is configured at all. */
  | "key_ring_empty"
  /** A record names a key version this deployment does not hold. */
  | "key_unavailable"
  /** The stored record has an impossible shape (bad IV, truncated, wrong types). */
  | "record_invalid"
  /** The record was written by a format this build does not understand. */
  | "record_version_unsupported"
  /** AES-GCM authentication failed: tampering, wrong key, wrong binding. */
  | "authentication_failed"
  /** The plaintext is empty, oversized or not valid UTF-8. */
  | "plaintext_invalid"
  /** The workspace or credential id handed to the envelope is not acceptable. */
  | "context_invalid"
  /** The platform could not provide secure random bytes. */
  | "random_unavailable";

const MESSAGES: Readonly<Record<CredentialCryptoReason, string>> = {
  key_ring_invalid:
    "The credential master key ring is invalid. Check the MASTER_KEY_V<n> secrets.",
  key_ring_empty:
    "No credential master key is configured. Set a MASTER_KEY_V1 secret before storing credentials.",
  key_unavailable:
    "The stored credential was encrypted with a master key version that is not available.",
  record_invalid: "The stored credential record is malformed.",
  record_version_unsupported:
    "The stored credential record uses an unsupported format version.",
  authentication_failed:
    "The stored credential could not be decrypted or failed its integrity check.",
  plaintext_invalid: "The credential payload is not acceptable.",
  context_invalid: "The credential encryption context is not acceptable.",
  random_unavailable: "Secure random bytes are not available.",
};

const CODES: Readonly<Record<CredentialCryptoReason, ErrorCode>> = {
  key_ring_invalid: "integration_unavailable",
  key_ring_empty: "integration_unavailable",
  key_unavailable: "integration_unavailable",
  record_invalid: "credential_invalid",
  record_version_unsupported: "credential_invalid",
  authentication_failed: "credential_invalid",
  plaintext_invalid: "usage_error",
  context_invalid: "internal_error",
  random_unavailable: "internal_error",
};

/**
 * The only error the credential crypto layer throws. It is a `CliError`, so the
 * credential store, the dashboard and MCP map it exactly like every other
 * credential failure; {@link CredentialCryptoError.reason} is the machine
 * readable part.
 */
export class CredentialCryptoError extends CliError {
  readonly reason: CredentialCryptoReason;

  constructor(
    reason: CredentialCryptoReason,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(CODES[reason], MESSAGES[reason], {
      ...(details === undefined ? {} : { details }),
    });
    this.name = "CredentialCryptoError";
    this.reason = reason;
  }
}
