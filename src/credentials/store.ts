// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

import { atomicWriteFile } from "../config/atomic-write.js";
import type { VerifiedFileSecurity } from "../config/file-security.js";
import { CliError } from "../errors.js";
import {
  osCredentialBackend,
  type CommandExecutor,
} from "./keychain-backends.js";
import {
  BackendCredentialStore,
  requireCredentialId,
  type CredentialBackend,
  type CredentialDiagnostic,
  type CredentialStore,
} from "./neutral.js";

// The platform-neutral half moved to `./neutral.ts` so the Workspace Durable
// Object can use it without `node:fs`. Re-exported here so every existing
// import path (and contract test) keeps working unchanged.
export {
  BackendCredentialStore,
  CREDENTIAL_RECORD_VERSION,
  DEFAULT_CREDENTIAL_FIELD,
  SECRET_PLACEHOLDER,
  SecretValue,
  beginCredentialTransaction,
  credentialId,
  isCredentialId,
  serializeCredentialRecord,
  withCredentialTransaction,
  withLockedCredentialTransaction,
} from "./neutral.js";
export type {
  CredentialId,
  CredentialPriorState,
  CredentialSnapshot,
  CredentialStore,
  CredentialTarget,
  CredentialTransaction,
  CredentialTransactionOptions,
  HostingProfileLock,
  RollbackFailure,
  RollbackResult,
  SecretSource,
} from "./neutral.js";

const CREDENTIAL_FILE_VERSION_DIR = "v1";

/**
 * Explicit owner-only file backend for embedders and isolated tests. It is
 * never selected because an OS credential service failed. Unsafe permissions
 * are an error, never a downgrade.
 */
export class FileCredentialBackend implements CredentialBackend {
  constructor(
    private readonly credentialsDir: string,
    private readonly security: VerifiedFileSecurity,
  ) {}

  async read(account: string): Promise<string | undefined> {
    const directory = this.directory();
    const path = this.path(account);
    try {
      if (
        !(await this.security.verifyDirectory(directory)) ||
        !(await this.security.verifyFile(path))
      ) {
        throw new CliError(
          "credential_invalid",
          "Credential fallback permissions are unsafe; store the provider secret again.",
        );
      }
      // The trailing newline is this backend's own framing, not part of the
      // record: stripping it keeps `read` -> `replace` byte-exact, so a
      // rollback restores the payload rather than growing it.
      return (await readFile(path, "utf8")).replace(/\r?\n$/, "");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async replace(account: string, serialized: string): Promise<void> {
    const path = this.path(account);
    await atomicWriteFile(path, `${serialized}\n`, this.security);
    const directorySafe = await this.security.verifyDirectory(this.directory());
    const fileSafe = await this.security.verifyFile(path);
    if (!directorySafe || !fileSafe) {
      await unlink(path).catch(() => undefined);
      throw new CliError(
        "credential_invalid",
        "Credential fallback permissions could not be verified.",
      );
    }
  }

  async delete(account: string): Promise<void> {
    await unlink(this.path(account)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }

  diagnostic(): CredentialDiagnostic {
    return {
      backend: "file",
      osBackedEncryption: false,
      warning:
        "Provider secrets use an owner-only file fallback and are not encrypted by an OS credential service.",
    };
  }

  private directory(): string {
    return join(this.credentialsDir, CREDENTIAL_FILE_VERSION_DIR);
  }

  private path(account: string): string {
    return join(this.directory(), `${requireCredentialId(account)}.json`);
  }
}

export interface CredentialStoreOptions {
  readonly platform?: NodeJS.Platform;
  /** `file` forces the owner-only file fallback and skips OS probing. */
  readonly preference?: "auto" | "file";
  readonly executor?: CommandExecutor;
  readonly onWarning?: (message: string) => void;
}

export async function createCredentialStore(
  credentialsDir: string,
  security: VerifiedFileSecurity,
  options: CredentialStoreOptions = {},
): Promise<CredentialStore> {
  if (options.preference !== "file") {
    const platform = options.platform ?? process.platform;
    const backend =
      options.executor === undefined
        ? osCredentialBackend(platform)
        : osCredentialBackend(platform, options.executor);
    // A missing helper/keyring is an installation error, never consent to
    // plaintext storage. Probe is non-interactive and does not read secrets.
    if (!(await backend.probe())) {
      throw new CliError(
        "integration_unavailable",
        platform === "darwin"
          ? "The Novamira HQ Keychain helper is unavailable. Reinstall HQ or build the development helper. No file fallback was used."
          : "The OS credential service is unavailable. Install or enable it before saving hosting credentials. No file fallback was used.",
      );
    }
    return new BackendCredentialStore(backend, options.onWarning);
  }
  return new BackendCredentialStore(
    new FileCredentialBackend(credentialsDir, security),
    options.onWarning,
  );
}
