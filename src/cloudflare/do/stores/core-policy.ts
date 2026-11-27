// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { isCredentialId } from "../../../credentials/neutral.js";
import type { CredentialRef } from "../../../config/schema.js";
import { CliError } from "../../../errors.js";

/**
 * The hosted credential-reference policy: **`stored` references only**.
 *
 * `env:` and `file:` references would let a signed-in member name any Worker
 * secret (including the master key ring) and have HQ send it to a provider URL
 * they control. Hosted storage therefore refuses them outright, in code (this
 * module) and in the schema (`credential_type = 'stored'`), whatever the
 * schema parser upstream of it accepts.
 */
export class CredentialPolicyError extends CliError {
  readonly referenceType: string;

  constructor(path: string, referenceType: string) {
    super(
      "schema_validation_failed",
      `${path} must be a stored credential reference; "${referenceType}" references are not allowed in a hosted workspace.`,
      { details: { path, referenceType } },
    );
    this.name = "CredentialPolicyError";
    this.referenceType = referenceType;
  }
}

/**
 * Narrow `credential` to the stored variant or throw a
 * {@link CredentialPolicyError}. The reference type is reported; nothing else
 * from the rejected reference (an env name or file path) is echoed back.
 */
export function requireStoredReference(
  credential: CredentialRef,
  path: string,
): Extract<CredentialRef, { type: "stored" }> {
  if (credential.type !== "stored")
    throw new CredentialPolicyError(path, credential.type);
  if (!isCredentialId(credential.id))
    throw new CredentialPolicyError(path, "stored (malformed id)");
  return credential;
}
