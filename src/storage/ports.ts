// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Type-only storage ports.
 *
 * `ConfigStore`, `HistoryStore` and `ProfileLockManager` all carry `private`
 * members, which makes them nominal types: nothing else can satisfy them
 * structurally. These interfaces are the public method contracts of those
 * classes, extracted without change, so that a second implementation (the
 * Workspace Durable Object's SQL stores) can stand in wherever a consumer only
 * needs the contract.
 *
 * Nothing here is a value and nothing here imports a Node built-in. The file
 * classes `implements` these interfaces; they remain exported unchanged.
 */

import type { HostingProfileLock } from "../credentials/neutral.js";
import type {
  ConfigDocument,
  HostingProfile,
  ProviderKind,
  SavedPush,
} from "../config/schema.js";
import type { ErrorCode } from "../errors.js";
import type {
  HistoryBeginInput,
  HistoryEntry,
  HistoryStatus,
} from "../history/entry.js";
import type { WorkflowStatus } from "../operation-context.js";

/* -------------------------------------------------------------------------- */
/* Locks                                                                      */
/* -------------------------------------------------------------------------- */

export interface LockOptions {
  /** Longest a caller waits for the lock before failing with a retryable error. */
  readonly timeoutMs?: number;
  /** Cross-process stale-lock age. Meaningless for an in-isolate mutex. */
  readonly staleMs?: number;
  /** Cross-process polling interval. Meaningless for an in-isolate mutex. */
  readonly pollMs?: number;
}

/**
 * Named exclusion. Key names (`hosting-profile:<NFC name>`, `push:<name>`; see
 * `./lock-keys.ts`) are the contract: they decide which operations exclude each
 * other, so every implementation must treat them as opaque, case-sensitive
 * strings and must honour the lock order "entry lock first".
 */
export interface LockManager {
  withLock<T>(
    key: string,
    operation: () => Promise<T>,
    options?: LockOptions,
  ): Promise<T>;
}

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

export interface HostingProfileEntry {
  readonly name: string;
  readonly profile: HostingProfile;
}

/** The read half of the configuration store. */
export interface ConfigReader {
  /** Display label: a file path on desktop, `workspace:<id>` in the cloud. */
  readonly configFile: string;
  load(): Promise<ConfigDocument>;
  listHostingProfiles(): Promise<HostingProfileEntry[]>;
  getHostingProfile(name: string): Promise<HostingProfile | undefined>;
  /** Like {@link ConfigReader.getHostingProfile}, but fails with `profile_not_found`. */
  requireHostingProfile(name: string): Promise<HostingProfileEntry>;
  /** The profile is never inferred, it must be named (CLI `--profile`). */
  selectHostingProfile(
    requested: string | undefined,
  ): Promise<HostingProfileEntry>;
  listPushes(): Promise<SavedPush[]>;
  getSavedPush(name: string): Promise<SavedPush | undefined>;
  requireSavedPush(name: string): Promise<SavedPush>;
}

/**
 * The configuration store's full mutation contract.
 *
 * A credential write and the matching config write share one lock acquisition:
 * take {@link ConfigRepository.withHostingProfileLock} once and then use the
 * `*WithProfileLockHeld` mutators. Taking the same key again from inside its own
 * operation fails fast with `internal_error` rather than deadlocking.
 */
export interface ConfigRepository extends ConfigReader, HostingProfileLock {
  withHostingProfileLock<T>(
    name: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  /** Alias kept for symmetry with the site CLI's `withProfileLock` naming. */
  withProfileLock<T>(name: string, operation: () => Promise<T>): Promise<T>;
  withSavedPushLock<T>(name: string, operation: () => Promise<T>): Promise<T>;

  upsertHostingProfile(
    name: string,
    profile: HostingProfile,
  ): Promise<HostingProfile>;
  /** Upsert without taking the profile lock; the caller must already hold it. */
  upsertHostingProfileWithProfileLockHeld(
    name: string,
    profile: HostingProfile,
  ): Promise<HostingProfile>;
  removeHostingProfile(name: string): Promise<HostingProfile>;
  /** Remove without taking the profile lock; the caller must already hold it. */
  removeHostingProfileWithProfileLockHeld(
    name: string,
  ): Promise<HostingProfile>;

  upsertSavedPush(push: SavedPush): Promise<SavedPush>;
  /** Upsert without taking the push lock; the caller must hold it. */
  upsertSavedPushWithLockHeld(push: SavedPush): Promise<SavedPush>;
  removeSavedPush(name: string): Promise<SavedPush>;
  /** Remove without taking the push lock; the caller must hold it. */
  removeSavedPushWithLockHeld(name: string): Promise<SavedPush>;
}

/* -------------------------------------------------------------------------- */
/* History                                                                    */
/* -------------------------------------------------------------------------- */

export interface HistoryJournal {
  /** Newest first (by write order, not by timestamp). */
  list(profile?: string): Promise<readonly HistoryEntry[]>;
  /**
   * Record the intent to dispatch a request and return its id. The entry starts
   * as `needs_verification`; callers must await this BEFORE dispatching.
   */
  begin(input: HistoryBeginInput): Promise<string>;
  finish(
    id: string,
    status: HistoryStatus,
    extra?: Pick<HistoryEntry, "operationId" | "errorCode">,
  ): Promise<void>;
  finishWorkflow(
    id: string,
    status: WorkflowStatus,
    errorCode?: ErrorCode,
  ): Promise<void>;
  observe(
    profile: string,
    provider: ProviderKind,
    operationId: string,
    status: HistoryStatus,
  ): Promise<void>;
}

/** What the read-only surfaces (web, MCP) take. */
export type HistoryReader = Pick<HistoryJournal, "list">;
