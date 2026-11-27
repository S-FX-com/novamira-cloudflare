// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lock key vocabulary shared by every `LockManager` implementation.
 *
 * Platform-neutral on purpose (no `node:fs`, no imports at all): the desktop
 * `ProfileLockManager` and the Workspace Durable Object's keyed mutex must agree
 * on key names byte for byte, because the keys are the contract — they decide
 * which operations exclude each other.
 */

/**
 * Lock key that serialises whole-config reads and writes (as opposed to the
 * per-hosting-profile keys). Desktop only: in the Durable Object this lock
 * collapses into one synchronous SQL transaction and is never a lock key.
 */
export const CONFIG_LOCK_KEY = "config";

/**
 * Lock key prefixes. The whole-document key is `CONFIG_LOCK_KEY`, so profile
 * and push keys are namespaced: a hosting profile that happened to be
 * named `config` must not collide with the document lock.
 */
export const HOSTING_PROFILE_LOCK_PREFIX = "hosting-profile:";
export const PUSH_LOCK_PREFIX = "push:";

/** `name` must already be validated and NFC-normalised (`validateProfileName`). */
export function hostingProfileLockKey(name: string): string {
  return `${HOSTING_PROFILE_LOCK_PREFIX}${name}`;
}

export function pushLockKey(name: string): string {
  return `${PUSH_LOCK_PREFIX}${name}`;
}
