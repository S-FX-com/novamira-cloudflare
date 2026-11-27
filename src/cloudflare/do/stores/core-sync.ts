// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Run a synchronous storage operation EAGERLY and hand its outcome back as a
 * promise.
 *
 * The stores expose `Promise`-returning methods (their ports are async), but
 * the work itself is synchronous SQL. Running it immediately, instead of
 * deferring it to a microtask, keeps call order equal to execution order: a
 * `begin()` followed by a `finish()` that nobody awaited still runs in that
 * order, and the work always completes inside one tick with no `await`.
 */
export function settle<T>(operation: () => T): Promise<T> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(
      error instanceof Error
        ? error
        : new Error("A storage operation failed.", { cause: error }),
    );
  }
}
