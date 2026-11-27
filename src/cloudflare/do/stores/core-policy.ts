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
 * Accept `credential` only as a well-formed stored reference, or throw a
 * {@link CredentialPolicyError}. The reference type is reported; nothing else
 * from the rejected reference (an env name or file path) is echoed back.
 *
 * The parameter is `unknown` on purpose. `CredentialRef` has one member, so a
 * typed caller can only pass a stored reference, but this is the last check
 * before a row is written and the value may have come from JSON or from a
 * JavaScript caller. Reading the shape through `in` narrows it without a cast.
 */
export function requireStoredReference(
  credential: unknown,
  path: string,
): CredentialRef {
  const type =
    typeof credential === "object" &&
    credential !== null &&
    "type" in credential
      ? credential.type
      : undefined;
  if (type !== "stored")
    throw new CredentialPolicyError(
      path,
      typeof type === "string" ? type.slice(0, 32) : "(unknown)",
    );
  const id =
    typeof credential === "object" && credential !== null && "id" in credential
      ? credential.id
      : undefined;
  if (typeof id !== "string" || !isCredentialId(id))
    throw new CredentialPolicyError(path, "stored (malformed id)");
  return { type: "stored", id };
}
