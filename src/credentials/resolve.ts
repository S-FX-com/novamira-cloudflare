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
 * Largest accepted secret. Provider API keys and machine tokens are a few
 * kilobytes at most; anything larger is a mis-pointed path or a paste accident.
 */
export const MAX_SECRET_BYTES = 64 * 1024;

/**
 * Hosted credential policy (DESIGN section 5): **a credential reference is
 * `stored` and nothing else.** `env:` and `file:` references are refused here as
 * well as in the schema, so a reference that somehow reached the resolver still
 * cannot name a Worker secret or a file. This module reads no environment, no
 * file and no process state, and imports neither `node:fs` nor the file-backed
 * credential store.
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

/**
 * Reads a secret from a stream. Kept for embedders that feed a secret in
 * through a pipe; the hosted service never calls it.
 */
export async function readSecretFromStdin(
  stream: AsyncIterable<Uint8Array | string>,
): Promise<SecretValue> {
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  let size = 0;
  for await (const chunk of stream) {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    size += bytes.byteLength;
    if (size > MAX_SECRET_BYTES) {
      throw new CliError(
        "usage_error",
        `The secret read from standard input is larger than ${String(MAX_SECRET_BYTES)} bytes.`,
      );
    }
    chunks.push(bytes);
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const bytes of chunks) {
    joined.set(bytes, offset);
    offset += bytes.byteLength;
  }
  const value = new TextDecoder().decode(joined).replace(/[\r\n]+$/, "");
  if (value === "") {
    throw new CliError(
      "usage_error",
      "No secret was provided on standard input.",
    );
  }
  return new SecretValue(value, "stdin", "stdin");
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
