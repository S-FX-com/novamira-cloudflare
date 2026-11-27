// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CONFIG_FORMAT_VERSION,
  emptyNameMap,
  parseConfigDocument,
  parseHostingProfile,
  parseSavedPush,
  validateProfileName,
  validateSavedPushName,
  type ConfigDocument,
  type HostingProfile,
  type SavedPush,
} from "../../../config/schema.js";
import { serializeCredentialRecord } from "../../../credentials/neutral.js";
import { CliError } from "../../../errors.js";
import {
  hostingProfileLockKey,
  pushLockKey,
} from "../../../storage/lock-keys.js";
import type {
  ConfigRepository,
  HostingProfileEntry,
  LockManager,
} from "../../../storage/ports.js";
import type { SqlStore } from "../sql.js";
import { settle } from "./core-sync.js";
import type { ActorGetter, Clock } from "./core-types.js";
import { requireStoredReference } from "./core-policy.js";
import type { SealedCredential, SqlCredentialBackend } from "./credentials.js";

/**
 * Hosting profiles and saved pushes in `hosting_profiles` / `saved_pushes`.
 *
 * The desktop `ConfigStore` read-modify-writes one JSON file under a global
 * `config` lock. Here the same operations are:
 *
 * - **Row-level.** Each write upserts or deletes only the rows that changed, in
 *   ONE synchronous `transactionSync` with no `await` inside, so it is atomic
 *   and keeps `created_by` / `created_at` of untouched rows.
 * - **Shape-identical.** A record is stored as the JSON the shared
 *   `parseHostingProfile` / `parseSavedPush` builders produced and is re-parsed
 *   through them on every read, so key order and optional-key omission match the
 *   desktop store exactly (the plan/apply staleness checks compare
 *   `JSON.stringify` and deep equality). Maps handed out are prototype-less,
 *   names such as `toString` are ordinary names, and lists are sorted in JS with
 *   `localeCompare`, never `ORDER BY`.
 * - **Serialised in-isolate.** {@link SqlConfigRepository.mutate} runs the
 *   mutators one at a time through a private promise chain (not a lock key: the
 *   `config` lock collapses into the transaction), and the write is guarded by a
 *   `config_revision` compare-and-swap so a second repository instance over the
 *   same database can never lose an update. Named entry locks
 *   (`hosting-profile:<name>`, `push:<name>`) still come from the injected
 *   {@link LockManager}, because they span provider calls.
 * - **Stored references only** (the hosted credential policy), enforced on write
 *   and on read.
 *
 * Removing a profile deletes its credential row in the same transaction (unless
 * another profile still references the id), and so does re-pointing a profile at
 * a different credential id: there is no orphaned-secret window.
 */

export interface SqlConfigRepositoryOptions {
  readonly workspaceId: string;
  /** Operator stamped on `created_by` / `updated_by`. */
  readonly actor?: ActorGetter;
  readonly now?: Clock;
  /**
   * The credential backend over the SAME database. Required only for
   * {@link SqlConfigRepository.upsertHostingProfileWithSecret}; credential rows
   * are removed with plain SQL either way.
   */
  readonly credentials?: SqlCredentialBackend;
}

/** What a mutator returns: the next document, the caller's result. */
export interface ConfigMutation<T> {
  readonly document: ConfigDocument;
  readonly result: T;
  /** Encrypted secrets to write in the same transaction as the document. */
  readonly sealed?: readonly SealedCredential[];
}

const MAX_MUTATION_ATTEMPTS = 5;

function lookup<T>(
  record: Readonly<Record<string, T>>,
  name: string,
): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function sortedNames(record: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(record).sort((left, right) => left.localeCompare(right));
}

function withKey<T>(
  record: Readonly<Record<string, T>>,
  name: string,
  value: T,
): Record<string, T> {
  const next = emptyNameMap<T>();
  for (const [key, entry] of Object.entries(record)) next[key] = entry;
  next[name] = value;
  return next;
}

function withoutKey<T>(
  record: Readonly<Record<string, T>>,
  name: string,
): Record<string, T> {
  const next = emptyNameMap<T>();
  for (const [key, entry] of Object.entries(record))
    if (key !== name) next[key] = entry;
  return next;
}

function profileNotFound(name: string, profiles: readonly string[]): CliError {
  return new CliError(
    "profile_not_found",
    `Hosting profile ${name} was not found.`,
    { details: { profiles } },
  );
}

function pushNotFound(name: string, pushes: readonly string[]): CliError {
  return new CliError("profile_not_found", `Push ${name} was not found.`, {
    details: { pushes },
  });
}

function corrupt(what: string, name: string, cause: unknown): CliError {
  return new CliError(
    "config_error",
    `The stored ${what} ${name} is unreadable or invalid.`,
    { cause },
  );
}

function credentialIdOf(profile: HostingProfile): string {
  return requireStoredReference(profile.credential, "credential").id;
}

export class SqlConfigRepository implements ConfigRepository {
  readonly configFile: string;
  readonly #sql: SqlStore;
  readonly #locks: LockManager;
  readonly #actor: ActorGetter | undefined;
  readonly #now: Clock;
  readonly #credentials: SqlCredentialBackend | undefined;
  #gate: Promise<unknown> = Promise.resolve();

  constructor(
    sql: SqlStore,
    locks: LockManager,
    options: SqlConfigRepositoryOptions,
  ) {
    this.#sql = sql;
    this.#locks = locks;
    this.#actor = options.actor;
    this.#now = options.now ?? Date.now;
    this.#credentials = options.credentials;
    this.configFile = `workspace:${options.workspaceId}`;
  }

  /* ------------------------------ reading ------------------------------ */

  load(): Promise<ConfigDocument> {
    return this.#sync(() => this.#readDocument());
  }

  async listHostingProfiles(): Promise<HostingProfileEntry[]> {
    const { hostingProfiles } = await this.load();
    return sortedNames(hostingProfiles).flatMap((name) => {
      const profile = lookup(hostingProfiles, name);
      return profile === undefined ? [] : [{ name, profile }];
    });
  }

  getHostingProfile(name: string): Promise<HostingProfile | undefined> {
    return this.#sync(() => this.#readProfile(validateProfileName(name)));
  }

  requireHostingProfile(name: string): Promise<HostingProfileEntry> {
    return this.#sync(() => {
      const key = validateProfileName(name);
      const profile = this.#readProfile(key);
      if (profile === undefined)
        throw profileNotFound(name, this.#profileNames());
      return { name: key, profile };
    });
  }

  selectHostingProfile(
    requested: string | undefined,
  ): Promise<HostingProfileEntry> {
    return this.#sync(() => {
      if (requested === undefined || requested === "") {
        throw new CliError(
          "usage_error",
          "Select a hosting profile with --profile.",
          { details: { profiles: this.#profileNames() } },
        );
      }
      const key = validateProfileName(requested);
      const profile = this.#readProfile(key);
      if (profile === undefined)
        throw profileNotFound(requested, this.#profileNames());
      return { name: key, profile };
    });
  }

  async listPushes(): Promise<SavedPush[]> {
    const { pushes } = await this.load();
    return sortedNames(pushes).flatMap((name) => {
      const push = lookup(pushes, name);
      return push === undefined ? [] : [push];
    });
  }

  getSavedPush(name: string): Promise<SavedPush | undefined> {
    return this.#sync(() => this.#readPush(name));
  }

  requireSavedPush(name: string): Promise<SavedPush> {
    return this.#sync(() => {
      const push = this.#readPush(name);
      if (push === undefined) throw pushNotFound(name, this.#pushNames());
      return push;
    });
  }

  /* ------------------------------- locks ------------------------------- */

  withHostingProfileLock<T>(
    name: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.#locked(
      () => hostingProfileLockKey(validateProfileName(name)),
      operation,
    );
  }

  withProfileLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
    return this.withHostingProfileLock(name, operation);
  }

  withSavedPushLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
    return this.#locked(
      () => pushLockKey(validateSavedPushName(name)),
      operation,
    );
  }

  /* ------------------------- hosting profiles -------------------------- */

  upsertHostingProfile(
    name: string,
    profile: HostingProfile,
  ): Promise<HostingProfile> {
    return this.withHostingProfileLock(name, () =>
      this.upsertHostingProfileWithProfileLockHeld(name, profile),
    );
  }

  /** Upsert without taking the profile lock; the caller must already hold it. */
  async upsertHostingProfileWithProfileLockHeld(
    name: string,
    profile: HostingProfile,
  ): Promise<HostingProfile> {
    const key = validateProfileName(name);
    const validated = this.#validatedProfile(key, profile);
    await this.mutate((document) => ({
      document: {
        ...document,
        hostingProfiles: withKey(document.hostingProfiles, key, validated),
      },
      result: undefined,
    }));
    return validated;
  }

  /**
   * Hosted-only: save a profile AND its secret in one transaction.
   *
   * The secret is encrypted first (the only `await`); the credential row and the
   * profile row are then written by one synchronous `transactionSync`, so a
   * crash or an eviction can leave neither a profile without its secret nor a
   * secret without its profile. `profile.credential` must be the `stored`
   * reference to the credential id the secret belongs under. Re-pointing the
   * profile at a different id deletes the old row in the same transaction.
   *
   * Use this for every save that does not need a network round trip between the
   * secret write and the profile write. The validate-first path (WHM) keeps
   * `withCredentialTransaction`: its compensating rollback is what covers the
   * window across the provider call.
   *
   * The caller must already hold the profile lock.
   */
  async upsertHostingProfileWithSecretWithProfileLockHeld(
    name: string,
    profile: HostingProfile,
    secret: string,
  ): Promise<HostingProfile> {
    const backend = this.#credentials;
    if (backend === undefined)
      throw new CliError(
        "internal_error",
        "This repository was created without a credential backend.",
      );
    if (secret === "")
      throw new CliError(
        "usage_error",
        "The provider secret must not be empty.",
      );
    const key = validateProfileName(name);
    const validated = this.#validatedProfile(key, profile);
    const sealed = await backend.seal(
      credentialIdOf(validated),
      serializeCredentialRecord(secret),
    );
    await this.mutate((document) => ({
      document: {
        ...document,
        hostingProfiles: withKey(document.hostingProfiles, key, validated),
      },
      result: undefined,
      sealed: [sealed],
    }));
    return validated;
  }

  /** {@link SqlConfigRepository.upsertHostingProfileWithSecretWithProfileLockHeld}, taking the lock. */
  upsertHostingProfileWithSecret(
    name: string,
    profile: HostingProfile,
    secret: string,
  ): Promise<HostingProfile> {
    return this.withHostingProfileLock(name, () =>
      this.upsertHostingProfileWithSecretWithProfileLockHeld(
        name,
        profile,
        secret,
      ),
    );
  }

  removeHostingProfile(name: string): Promise<HostingProfile> {
    return this.withHostingProfileLock(name, () =>
      this.removeHostingProfileWithProfileLockHeld(name),
    );
  }

  /**
   * Remove without taking the profile lock; the caller must already hold it.
   * The profile's credential row is deleted in the same transaction.
   */
  async removeHostingProfileWithProfileLockHeld(
    name: string,
  ): Promise<HostingProfile> {
    const key = validateProfileName(name);
    return this.mutate((document) => {
      const existing = lookup(document.hostingProfiles, key);
      if (existing === undefined)
        throw profileNotFound(key, sortedNames(document.hostingProfiles));
      return {
        document: {
          ...document,
          hostingProfiles: withoutKey(document.hostingProfiles, key),
        },
        result: existing,
      };
    });
  }

  /* ---------------------------- saved pushes --------------------------- */

  upsertSavedPush(push: SavedPush): Promise<SavedPush> {
    return this.withSavedPushLock(push.name, () =>
      this.upsertSavedPushWithLockHeld(push),
    );
  }

  /** Upsert without taking the push lock; the caller must hold it. */
  async upsertSavedPushWithLockHeld(push: SavedPush): Promise<SavedPush> {
    const key = validateSavedPushName(push.name);
    const validated = parseSavedPush(push, `pushes.${key}`, key);
    await this.mutate((document) => ({
      document: {
        ...document,
        pushes: withKey(document.pushes, key, validated),
      },
      result: undefined,
    }));
    return validated;
  }

  removeSavedPush(name: string): Promise<SavedPush> {
    return this.withSavedPushLock(name, () =>
      this.removeSavedPushWithLockHeld(name),
    );
  }

  /** Remove without taking the push lock; the caller must hold it. */
  async removeSavedPushWithLockHeld(name: string): Promise<SavedPush> {
    const key = validateSavedPushName(name);
    return this.mutate((document) => {
      const existing = lookup(document.pushes, key);
      if (existing === undefined)
        throw pushNotFound(key, sortedNames(document.pushes));
      return {
        document: { ...document, pushes: withoutKey(document.pushes, key) },
        result: existing,
      };
    });
  }

  /* ------------------------------ mutation ----------------------------- */

  /**
   * Load the document, run `mutator`, validate its result and write it, all as
   * one serialised unit.
   *
   * Calls run strictly one after another (a FIFO promise chain). The write is a
   * single synchronous `transactionSync` guarded by the `config_revision` read
   * together with the document: when the revision moved in the meantime (only
   * possible through another repository instance over the same database) the
   * mutator is run again on the fresh document, up to five times, then the call
   * fails with a retryable `conflict`. So `mutator` must be PURE and must not
   * take a named lock (it holds the in-isolate write slot while it runs).
   *
   * A mutator that throws writes nothing.
   */
  mutate<T>(
    mutator: (
      document: ConfigDocument,
    ) => ConfigMutation<T> | Promise<ConfigMutation<T>>,
  ): Promise<T> {
    const run = this.#gate.then(() => this.#runMutation(mutator));
    this.#gate = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #runMutation<T>(
    mutator: (
      document: ConfigDocument,
    ) => ConfigMutation<T> | Promise<ConfigMutation<T>>,
  ): Promise<T> {
    for (let attempt = 0; attempt < MAX_MUTATION_ATTEMPTS; attempt += 1) {
      const before = this.#readDocument();
      const revision = this.#revision();
      const outcome = await mutator(before);
      const after = parseConfigDocument(outcome.document);
      for (const [name, profile] of Object.entries(after.hostingProfiles))
        requireStoredReference(
          profile.credential,
          `hostingProfiles.${name}.credential`,
        );
      const committed = this.#sql.transactionSync(() => {
        if (this.#revision() !== revision) return false;
        this.#apply(before, after, outcome.sealed ?? []);
        return true;
      });
      if (committed) return outcome.result;
    }
    throw new CliError(
      "conflict",
      "The workspace configuration kept changing while it was being updated. Try again.",
      { retryable: true },
    );
  }

  /* ------------------------------ internals ---------------------------- */

  #sync<T>(read: () => T): Promise<T> {
    return settle(read);
  }

  async #locked<T>(key: () => string, operation: () => Promise<T>): Promise<T> {
    return this.#locks.withLock(key(), operation);
  }

  #validatedProfile(key: string, profile: HostingProfile): HostingProfile {
    // The schema refuses `env` and `file` references too, but the storage layer
    // names the policy itself: a non-stored reference is a
    // `CredentialPolicyError` whatever else is wrong with the profile.
    const reference: unknown = (profile as { credential?: unknown }).credential;
    if (
      typeof reference === "object" &&
      reference !== null &&
      (reference as { type?: unknown }).type !== "stored"
    )
      requireStoredReference(
        reference as HostingProfile["credential"],
        `hostingProfiles.${key}.credential`,
      );
    const validated = parseHostingProfile(profile, `hostingProfiles.${key}`);
    requireStoredReference(
      validated.credential,
      `hostingProfiles.${key}.credential`,
    );
    return validated;
  }

  #revision(): number {
    const [row] = this.#sql
      .exec<{
        value: string;
      }>("SELECT value FROM meta WHERE key = 'config_revision'")
      .toArray();
    return row === undefined ? -1 : Number(row.value);
  }

  #readProfile(key: string): HostingProfile | undefined {
    const [row] = this.#sql
      .exec<{
        json: string;
      }>("SELECT json FROM hosting_profiles WHERE name = ?", key)
      .toArray();
    return row === undefined ? undefined : this.#parseProfile(key, row.json);
  }

  #readPush(name: string): SavedPush | undefined {
    const [row] = this.#sql
      .exec<{
        json: string;
      }>("SELECT json FROM saved_pushes WHERE name = ?", name)
      .toArray();
    return row === undefined ? undefined : this.#parsePush(name, row.json);
  }

  #profileNames(): string[] {
    return this.#sql
      .exec<{ name: string }>("SELECT name FROM hosting_profiles")
      .toArray()
      .map((row) => row.name)
      .sort((left, right) => left.localeCompare(right));
  }

  #pushNames(): string[] {
    return this.#sql
      .exec<{ name: string }>("SELECT name FROM saved_pushes")
      .toArray()
      .map((row) => row.name)
      .sort((left, right) => left.localeCompare(right));
  }

  #parseProfile(name: string, json: string): HostingProfile {
    try {
      if (validateProfileName(name) !== name)
        throw new Error("profile name is not normalised");
      const profile = parseHostingProfile(
        JSON.parse(json) as unknown,
        `hostingProfiles.${name}`,
      );
      requireStoredReference(
        profile.credential,
        `hostingProfiles.${name}.credential`,
      );
      return profile;
    } catch (cause) {
      throw corrupt("hosting profile", name, cause);
    }
  }

  #parsePush(name: string, json: string): SavedPush {
    try {
      return parseSavedPush(
        JSON.parse(json) as unknown,
        `pushes.${name}`,
        name,
      );
    } catch (cause) {
      throw corrupt("push", name, cause);
    }
  }

  #readDocument(): ConfigDocument {
    const profiles = emptyNameMap<HostingProfile>();
    for (const row of this.#sql
      .exec<{ name: string; json: string }>(
        "SELECT name, json FROM hosting_profiles",
      )
      .toArray()
      .sort((left, right) => left.name.localeCompare(right.name)))
      profiles[row.name] = this.#parseProfile(row.name, row.json);
    const pushes = emptyNameMap<SavedPush>();
    for (const row of this.#sql
      .exec<{ name: string; json: string }>(
        "SELECT name, json FROM saved_pushes",
      )
      .toArray()
      .sort((left, right) => left.name.localeCompare(right.name)))
      pushes[row.name] = this.#parsePush(row.name, row.json);
    return {
      version: CONFIG_FORMAT_VERSION,
      hostingProfiles: profiles,
      pushes,
    };
  }

  /** Write the difference between two documents. Runs inside `transactionSync`. */
  #apply(
    before: ConfigDocument,
    after: ConfigDocument,
    sealed: readonly SealedCredential[],
  ): void {
    const actor = this.#actor?.()?.oid ?? null;
    const now = this.#now();

    if (sealed.length > 0) {
      const backend = this.#credentials;
      if (backend === undefined)
        throw new CliError(
          "internal_error",
          "This repository was created without a credential backend.",
        );
      for (const secret of sealed) backend.writeSealed(secret);
    }

    for (const [name, profile] of Object.entries(after.hostingProfiles)) {
      const previous = lookup(before.hostingProfiles, name);
      const json = JSON.stringify(profile);
      if (previous !== undefined && JSON.stringify(previous) === json) continue;
      this.#sql.exec(
        "INSERT INTO hosting_profiles (name, provider, credential_type, credential_id, json, revision, created_at, updated_at, created_by, updated_by) VALUES (?, ?, 'stored', ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET provider = excluded.provider, credential_type = excluded.credential_type, credential_id = excluded.credential_id, json = excluded.json, revision = hosting_profiles.revision + 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
        name,
        profile.provider,
        credentialIdOf(profile),
        json,
        now,
        now,
        actor,
        actor,
      );
    }
    for (const name of Object.keys(before.hostingProfiles))
      if (!Object.hasOwn(after.hostingProfiles, name))
        this.#sql.exec("DELETE FROM hosting_profiles WHERE name = ?", name);

    for (const [name, push] of Object.entries(after.pushes)) {
      const previous = lookup(before.pushes, name);
      const json = JSON.stringify(push);
      if (previous !== undefined && JSON.stringify(previous) === json) continue;
      this.#sql.exec(
        "INSERT INTO saved_pushes (name, hosting_profile, json, revision, created_at, updated_at, created_by, updated_by) VALUES (?, ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET hosting_profile = excluded.hosting_profile, json = excluded.json, revision = saved_pushes.revision + 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
        name,
        push.hostingProfile,
        json,
        now,
        now,
        actor,
        actor,
      );
    }
    for (const name of Object.keys(before.pushes))
      if (!Object.hasOwn(after.pushes, name))
        this.#sql.exec("DELETE FROM saved_pushes WHERE name = ?", name);

    // A credential row whose last reference just went away goes in the same
    // transaction: removal and re-pointing leave no orphaned secret.
    const referenced = new Set(
      Object.values(after.hostingProfiles).map(credentialIdOf),
    );
    for (const [name, previous] of Object.entries(before.hostingProfiles)) {
      const id = credentialIdOf(previous);
      if (referenced.has(id)) continue;
      const next = lookup(after.hostingProfiles, name);
      if (next !== undefined && credentialIdOf(next) === id) continue;
      this.#sql.exec("DELETE FROM credentials WHERE id = ?", id);
    }

    this.#sql.exec(
      "INSERT INTO meta (key, value) VALUES ('config_revision', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
    );
  }
}
