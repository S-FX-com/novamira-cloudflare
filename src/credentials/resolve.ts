// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CredentialRef } from "../config/schema.js";
import { CliError } from "../errors.js";
import { SecretValue, type CredentialStore } from "./neutral.js";

export {
  SECRET_PLACEHOLDER,
  SecretValue,
  type SecretSource,
} from "./neutral.js";

/**
 * Hosted credential policy (DESIGN section 5): **a credential reference is
 * `stored` and nothing else.** `env:` and `file:` references are refused here as
 * well as in the schema, so a reference that somehow reached the resolver still
 * cannot name a Worker secret or a file. This module reads no environment, no
 * file and no process state, and imports no Node built-in.
 */
export interface CredentialResolverOptions {
  /** Where `stored` references are looked up. */
  readonly store?: CredentialStore;
}

export interface CredentialResolver {
  /** Resolves a reference to its secret at call time; nothing is cached. */
  resolve(ref: CredentialRef): Promise<SecretValue>;
}

export function createCredentialResolver(
  options: CredentialResolverOptions = {},
): CredentialResolver {
  return {
    resolve: async (ref: CredentialRef): Promise<SecretValue> =>
      resolveCredential(ref, options),
  };
}

export async function resolveCredential(
  ref: CredentialRef,
  options: CredentialResolverOptions = {},
): Promise<SecretValue> {
  // `CredentialRef` has one member, but a reference that reached here from JSON
  // or a JavaScript caller is untrusted: read its type as `unknown` and refuse
  // anything that is not `stored` before any lookup.
  const type: unknown = ref.type;
  if (type !== "stored") return unsupportedCredentialRef(type);
  return resolveStoredCredential(ref.id, options.store);
}

async function resolveStoredCredential(
  id: string,
  store: CredentialStore | undefined,
): Promise<SecretValue> {
  if (store === undefined) {
    throw new CliError(
      "internal_error",
      "No credential store is available to resolve a stored credential.",
    );
  }
  return store.require(id);
}

function unsupportedCredentialRef(type: unknown): never {
  // Only the discriminator is quoted. The reference itself is never
  // interpolated: an environment-variable name, a file path or a legacy inline
  // `value` would otherwise be echoed straight into the error output.
  throw new CliError(
    "config_error",
    `The credential reference type ${typeof type === "string" ? JSON.stringify(type.slice(0, 32)) : "(unknown)"} is not supported; provider credentials must be stored in Novamira HQ.`,
  );
}
