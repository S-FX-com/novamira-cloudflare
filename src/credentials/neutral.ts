// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The platform-neutral half of the credential store.
 *
 * Everything that does not touch the file system or a child process lives here:
 * the {@link SecretValue} carrier, credential ids, the store and transaction
 * contracts, and {@link BackendCredentialStore}, which wraps any
 * {@link CredentialBackend}. `./store.ts` re-exports all of it (and adds the
 * owner-only file backend and the OS-backend factory), so every existing import
 * path keeps working; the Workspace Durable Object imports this module directly
 * and never pulls `node:fs` or `node:child_process` into the Worker bundle.
 */

import { createHash } from "node:crypto";

import type { ProviderKind } from "../config/schema.js";
import { CliError } from "../errors.js";

export const CREDENTIAL_RECORD_VERSION = 1;

/** The credential field a provider profile stores when it has only one secret. */
export const DEFAULT_CREDENTIAL_FIELD = "apiKey";

const CREDENTIAL_ID_PATTERN = /^[0-9a-f]{64}$/;

/** Marker printed instead of a secret by every accidental stringification. */
export const SECRET_PLACEHOLDER = "[REDACTED]";

const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

/**
 * Where a secret came from. There is one place: the credential store. (The
 * desktop build also read environment variables, files and standard input; the
 * hosted service reads none of them.)
 */
export type SecretSource = "stored";

/**
 * An opaque carrier for a provider secret. `toString`, template interpolation,
 * `JSON.stringify` and `util.inspect` all yield {@link SECRET_PLACEHOLDER}; the
 * value is only obtainable through {@link SecretValue.reveal}.
 */
export class SecretValue {
  readonly source: SecretSource;
  /** Non-secret description of where the value came from, e.g. `stored:<id>`. */
  readonly description: string;
  readonly length: number;
  #value: string;

  constructor(value: string, source: SecretSource, description: string) {
    this.#value = value;
    this.source = source;
    this.description = description;
    this.length = value.length;
    Object.freeze(this);
  }

  reveal(): string {
    return this.#value;
  }

  /**
   * A one-way digest of the secret, for keying in-memory caches by credential
   * (a rotated secret has a different fingerprint, so nothing cached for the
   * old one is ever reused). It is not a secret and not an authenticator, but
   * it is still never logged, stored or put in a message.
   */
  fingerprint(): string {
    return createHash("sha256").update(this.#value, "utf8").digest("hex");
  }

  toString(): string {
    return SECRET_PLACEHOLDER;
  }

  toJSON(): string {
    return SECRET_PLACEHOLDER;
  }

  [Symbol.toPrimitive](): string {
    return SECRET_PLACEHOLDER;
  }

  [INSPECT_CUSTOM](): string {
    return `SecretValue<${this.source}> ${SECRET_PLACEHOLDER}`;
  }
}

/**
 * Identifies the keychain record for one credential field of one hosting
 * profile. The account is derived from these three parts, so replacing or
 * deleting a profile deterministically replaces or deletes its secret.
 */
export interface CredentialTarget {
  /** Provider kind, e.g. `kinsta`. */
  readonly provider: ProviderKind;
  /** Hosting-profile name as it appears in `config.json`. */
  readonly profile: string;
  /** Credential field; defaults to {@link DEFAULT_CREDENTIAL_FIELD}. */
  readonly field?: string;
}

/** Opaque, deterministic credential identifier stored in `config.json`. */
export type CredentialId = string;

export function credentialId(target: CredentialTarget): CredentialId {
  return createHash("sha256")
    .update(target.provider)
    .update("\0")
    .update(target.profile)
    .update("\0")
    .update(target.field ?? DEFAULT_CREDENTIAL_FIELD)
    .digest("hex");
}

export function isCredentialId(value: string): boolean {
  return CREDENTIAL_ID_PATTERN.test(value);
}

export function requireCredentialId(id: CredentialId): CredentialId {
  if (!isCredentialId(id)) {
    throw new CliError(
      "usage_error",
      "The credential identifier is not a valid credential ID.",
    );
  }
  return id;
}

interface CredentialRecord {
  readonly version: typeof CREDENTIAL_RECORD_VERSION;
  readonly secret: string;
}

/**
 * The plaintext a backend stores for one secret. Exported so a backend that
 * writes a secret together with other rows (the hosted configuration
 * repository) produces the exact payload `BackendCredentialStore` would.
 */
export function serializeCredentialRecord(secret: string): string {
  const record: CredentialRecord = {
    version: CREDENTIAL_RECORD_VERSION,
    secret,
  };
  return JSON.stringify(record);
}

function corruptCredential(cause?: unknown): CliError {
  return new CliError(
    "credential_invalid",
    "The stored credential record is corrupt; store the provider secret again.",
    { ...(cause === undefined ? {} : { cause }) },
  );
}

function validateCredentialRecord(value: unknown): CredentialRecord {
  if (value === null || typeof value !== "object") throw corruptCredential();
  const record = value as Partial<CredentialRecord>;
  const keys = Object.keys(record).sort();
  if (JSON.stringify(keys) !== JSON.stringify(["secret", "version"])) {
    throw corruptCredential();
  }
  if (
    record.version !== CREDENTIAL_RECORD_VERSION ||
    typeof record.secret !== "string" ||
    record.secret === ""
  ) {
    throw corruptCredential();
  }
  return record as CredentialRecord;
}

/**
 * What was observed at a credential id immediately before it was mutated.
 *
 * Three states on purpose. "The backend could not be read" must never collapse
 * into "nothing was there", because a rollback maps a positively observed
 * absence to a delete: conflating them turns a transient read failure (unsafe
 * fallback permissions, a locked keyring) into the silent destruction of the
 * operator's real secret.
 */
export type CredentialPriorState =
  | { readonly state: "absent" }
  /** The raw backend payload, kept verbatim so a rollback restores it byte for byte. */
  | { readonly state: "present"; readonly record: SecretValue }
  | { readonly state: "unknown"; readonly cause: unknown };

/**
 * The prior state of one credential, retained in memory so a failed config save
 * can restore it. The record itself stays wrapped in a {@link SecretValue}.
 */
export interface CredentialSnapshot {
  readonly id: CredentialId;
  readonly previous: CredentialPriorState;
}

/**
 * Where a credential backend keeps its records. Declared here, not imported
 * from `keychain-backends.ts`, so this module stays free of every child-process
 * and file-system import. The desktop union is a subset of this one, which keeps
 * the desktop backends assignable to {@link CredentialBackend}.
 */
export type CredentialBackendKind =
  | "macos-keychain"
  | "linux-secret-service"
  | "windows-credential-manager"
  | "file"
  | "cloudflare-do-aes-gcm";

export interface CredentialDiagnostic {
  readonly backend: CredentialBackendKind;
  readonly osBackedEncryption: boolean;
  readonly warning?: string;
}

/**
 * The seam under {@link BackendCredentialStore}. `serialized` is the full
 * plaintext record JSON and `read` must return that exact plaintext string.
 * A backend that cannot read a record MUST throw: returning `undefined` means
 * "positively absent", and a rollback acts on that.
 */
export interface CredentialBackend {
  read(account: string): Promise<string | undefined>;
  replace(account: string, serialized: string): Promise<void>;
  delete(account: string): Promise<void>;
  diagnostic(): CredentialDiagnostic;
}

export interface CredentialStore {
  /** Reads the secret, or `undefined` when no record exists. */
  read(id: CredentialId): Promise<SecretValue | undefined>;
  /** Reads the secret, failing with `credential_missing` when absent. */
  require(id: CredentialId): Promise<SecretValue>;
  /** Writes the secret and returns the state it replaced. */
  replace(id: CredentialId, secret: string): Promise<CredentialSnapshot>;
  /** Removes the secret and returns the state it replaced. */
  delete(id: CredentialId): Promise<CredentialSnapshot>;
  /** Restores a snapshot taken by {@link replace} or {@link delete}. */
  restore(snapshot: CredentialSnapshot): Promise<void>;
  diagnostic(): CredentialDiagnostic;
}

/**
 * Credential store over a single backend.
 *
 * The store never acquires a lock of its own: every mutating call must run
 * inside the caller's hosting-profile lock so that a config write and its
 * credential write form one critical section. Use
 * {@link withLockedCredentialTransaction} to get that for free.
 */
export class BackendCredentialStore implements CredentialStore {
  #warned = false;

  constructor(
    private readonly backend: CredentialBackend,
    private readonly onWarning?: (message: string) => void,
  ) {}

  async read(id: CredentialId): Promise<SecretValue | undefined> {
    this.warnOnce();
    const serialized = await this.backend.read(requireCredentialId(id));
    if (serialized === undefined) return undefined;
    return new SecretValue(
      this.deserialize(serialized).secret,
      "stored",
      `stored:${id}`,
    );
  }

  async require(id: CredentialId): Promise<SecretValue> {
    const secret = await this.read(id);
    if (secret === undefined) {
      throw new CliError(
        "credential_missing",
        "No stored provider secret was found for this profile.",
        { details: { storedId: id } },
      );
    }
    return secret;
  }

  async replace(id: CredentialId, secret: string): Promise<CredentialSnapshot> {
    this.warnOnce();
    if (secret === "") {
      throw new CliError(
        "usage_error",
        "The provider secret must not be empty.",
      );
    }
    const snapshot = await this.snapshot(id);
    await this.backend.replace(id, serializeCredentialRecord(secret));
    return snapshot;
  }

  async delete(id: CredentialId): Promise<CredentialSnapshot> {
    this.warnOnce();
    const snapshot = await this.snapshot(id);
    await this.backend.delete(id);
    return snapshot;
  }

  async restore(snapshot: CredentialSnapshot): Promise<void> {
    const id = requireCredentialId(snapshot.id);
    const previous = snapshot.previous;
    switch (previous.state) {
      case "absent":
        // Only a positively observed absence may delete.
        await this.backend.delete(id);
        return;
      case "present":
        await this.backend.replace(id, previous.record.reveal());
        return;
      case "unknown":
        // The record is left exactly as the mutation left it: destroying a
        // record whose prior content was merely unreadable is never a
        // rollback. The caller surfaces this through `onRollbackFailure`.
        throw new CliError(
          "credential_invalid",
          "The prior provider secret could not be read before it was replaced, so it cannot be restored; the stored record was left untouched.",
          { details: { storedId: id }, cause: previous.cause },
        );
      default: {
        const exhaustive: never = previous;
        return exhaustive;
      }
    }
  }

  diagnostic(): CredentialDiagnostic {
    return this.backend.diagnostic();
  }

  private async snapshot(id: CredentialId): Promise<CredentialSnapshot> {
    requireCredentialId(id);
    // Snapshotting the raw backend payload rather than the parsed record keeps
    // a corrupt prior record restorable — it must not block the replacement,
    // and it must not be mistaken for an absent one either.
    try {
      const serialized = await this.backend.read(id);
      return {
        id,
        previous:
          serialized === undefined
            ? { state: "absent" }
            : {
                state: "present",
                record: new SecretValue(serialized, "stored", `stored:${id}`),
              },
      };
    } catch (cause) {
      return { id, previous: { state: "unknown", cause } };
    }
  }

  private deserialize(serialized: string): CredentialRecord {
    try {
      return validateCredentialRecord(JSON.parse(serialized) as unknown);
    } catch (cause) {
      if (cause instanceof CliError) throw cause;
      throw corruptCredential(cause);
    }
  }

  private warnOnce(): void {
    if (this.#warned) return;
    this.#warned = true;
    const warning = this.backend.diagnostic().warning;
    if (warning !== undefined) this.onWarning?.(warning);
  }
}

export interface RollbackFailure {
  readonly id: CredentialId;
  readonly error: unknown;
}

export interface RollbackResult {
  readonly restored: number;
  readonly failures: readonly RollbackFailure[];
}

/**
 * Groups credential mutations so a later failure — typically the config save —
 * can put every touched record back the way it was.
 */
export interface CredentialTransaction {
  replace(id: CredentialId, secret: string): Promise<void>;
  delete(id: CredentialId): Promise<void>;
  /** Undoes every mutation, newest first. Never throws. */
  rollback(): Promise<RollbackResult>;
  /** Drops the retained prior secrets; the mutations become permanent. */
  commit(): void;
}

class StoreCredentialTransaction implements CredentialTransaction {
  #snapshots: CredentialSnapshot[] = [];

  constructor(private readonly store: CredentialStore) {}

  async replace(id: CredentialId, secret: string): Promise<void> {
    this.#snapshots.push(await this.store.replace(id, secret));
  }

  async delete(id: CredentialId): Promise<void> {
    this.#snapshots.push(await this.store.delete(id));
  }

  async rollback(): Promise<RollbackResult> {
    const snapshots = this.#snapshots;
    this.#snapshots = [];
    const failures: RollbackFailure[] = [];
    let restored = 0;
    for (const snapshot of [...snapshots].reverse()) {
      try {
        await this.store.restore(snapshot);
        restored += 1;
      } catch (error) {
        failures.push({ id: snapshot.id, error });
      }
    }
    return { restored, failures };
  }

  commit(): void {
    this.#snapshots = [];
  }
}

export function beginCredentialTransaction(
  store: CredentialStore,
): CredentialTransaction {
  return new StoreCredentialTransaction(store);
}

export interface CredentialTransactionOptions {
  /** Reports records that could not be restored after a rollback. */
  readonly onRollbackFailure?: (result: RollbackResult) => void;
}

/**
 * Runs `operation` against a transaction, rolling every credential mutation
 * back when it throws. The original error is always the one propagated.
 */
export async function withCredentialTransaction<T>(
  store: CredentialStore,
  operation: (transaction: CredentialTransaction) => Promise<T>,
  options: CredentialTransactionOptions = {},
): Promise<T> {
  const transaction = beginCredentialTransaction(store);
  let result: T;
  try {
    result = await operation(transaction);
  } catch (error) {
    const rollback = await transaction.rollback();
    if (rollback.failures.length > 0) options.onRollbackFailure?.(rollback);
    throw error;
  }
  transaction.commit();
  return result;
}

/**
 * The slice of `ConfigStore` this module needs. Deliberately *not* the raw
 * `ProfileLockManager`: that would key the lock on the bare profile name while
 * `ConfigStore` keys it on `hosting-profile:<name>`, giving two different lock
 * files and leaving the credential write and the config write in separate
 * critical sections. Going through `ConfigStore` also inherits its in-process
 * queue, so overlapping dashboard requests wait instead of failing.
 */
export interface HostingProfileLock {
  withHostingProfileLock<T>(
    name: string,
    operation: () => Promise<T>,
  ): Promise<T>;
}

/**
 * Takes the hosting-profile lock, then runs a credential transaction inside it.
 * `operation` should perform the config save as well — through the
 * `*WithProfileLockHeld` mutators, since the lock is already held — so a failed
 * save rolls the credential write back before the lock is released.
 */
export async function withLockedCredentialTransaction<T>(
  lock: HostingProfileLock,
  profileName: string,
  store: CredentialStore,
  operation: (transaction: CredentialTransaction) => Promise<T>,
  options: CredentialTransactionOptions = {},
): Promise<T> {
  return lock.withHostingProfileLock(profileName, async () =>
    withCredentialTransaction(store, operation, options),
  );
}
