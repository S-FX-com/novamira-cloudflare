// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { AsyncLocalStorage } from "node:async_hooks";

import { CliError } from "../../../errors.js";
import { CONFIG_LOCK_KEY } from "../../../storage/lock-keys.js";
import type { LockManager, LockOptions } from "../../../storage/ports.js";
import type { Clock } from "./core-types.js";

/**
 * The Workspace Durable Object's named locks.
 *
 * A Durable Object is one isolate, so exclusion is an in-memory per-key FIFO
 * mutex; there is no file, no pid and no stale-lock recovery (lock death is
 * isolate death, and the held operation dies with it). What it must keep from
 * `ProfileLockManager` + `ConfigStore.runExclusive`:
 *
 * - **FIFO**: overlapping requests for one key wait for each other in arrival
 *   order instead of failing;
 * - **fast-fail re-entrancy**: the same key taken again from inside its own
 *   operation throws `internal_error` rather than deadlocking, detected with
 *   `AsyncLocalStorage` (only `run` and `getStore` are used, the two calls
 *   workerd supports);
 * - **key names and lock order**: `hosting-profile:<NFC name>` and
 *   `push:<name>`, entry lock first. The whole-config `config` key does NOT
 *   exist here: that critical section collapses into one `transactionSync`, and
 *   asking for it is refused.
 *
 * What it adds, because an in-process queue used to wait forever:
 *
 * - a **bounded wait**: a caller that cannot get the lock within the timeout
 *   fails with a retryable `internal_error` (the message `ProfileLockManager`
 *   uses) and leaves the queue without disturbing the callers behind it;
 * - a **maximum hold time**. JavaScript cannot cancel a running operation, so
 *   when the limit passes the lock is RELEASED to the next waiter and the
 *   holder's own `withLock` call rejects with a retryable `internal_error`; the
 *   operation itself keeps running, its late result is swallowed, and from that
 *   moment mutual exclusion no longer covers it. The limit exists so a hung
 *   provider fetch cannot wedge a key until the isolate is evicted; set it
 *   above the longest legitimate hold (the default is the 15-minute alarm wall
 *   time).
 *
 * Alarm-driven jobs must take locks through this same instance: an alarm can
 * run concurrently with requests in the same Durable Object.
 */

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_HOLD_MS = 15 * 60_000;

export interface KeyedMutexTimers {
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

export interface DoLockManagerOptions {
  /** Longest a caller waits for a contended key (default 30 s). */
  readonly waitTimeoutMs?: number;
  /** Longest a holder may keep a key before it is released (default 15 min). */
  readonly maxHoldMs?: number;
  /** Injected so tests need no real time. */
  readonly timers?: KeyedMutexTimers;
  /** Only used for the {@link DoLockManager.snapshot} diagnostics. */
  readonly now?: Clock;
}

interface Holder {
  readonly since: number;
}

interface Waiter {
  done: boolean;
  timer: unknown;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
}

interface KeyState {
  holder: Holder | undefined;
  readonly waiters: Waiter[];
}

export interface LockSnapshot {
  readonly held: readonly {
    readonly key: string;
    readonly heldForMs: number;
  }[];
  readonly waiting: Readonly<Record<string, number>>;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set<string>();

const systemTimers: KeyedMutexTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function waitTimeout(key: string): CliError {
  return new CliError(
    "internal_error",
    `Timed out waiting for profile lock ${key}.`,
    { retryable: true },
  );
}

function holdExpired(key: string, maxHoldMs: number): CliError {
  return new CliError(
    "internal_error",
    `Profile lock ${key} was held longer than ${String(maxHoldMs)} ms and was released; the operation's outcome is unknown.`,
    { retryable: true },
  );
}

export class DoLockManager implements LockManager {
  readonly #held = new AsyncLocalStorage<ReadonlySet<string>>();
  readonly #states = new Map<string, KeyState>();
  readonly #waitTimeoutMs: number;
  readonly #maxHoldMs: number;
  readonly #timers: KeyedMutexTimers;
  readonly #now: Clock;

  constructor(options: DoLockManagerOptions = {}) {
    this.#waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    this.#maxHoldMs = options.maxHoldMs ?? DEFAULT_MAX_HOLD_MS;
    this.#timers = options.timers ?? systemTimers;
    this.#now = options.now ?? Date.now;
  }

  async withLock<T>(
    key: string,
    operation: () => Promise<T>,
    options: LockOptions = {},
  ): Promise<T> {
    if (typeof key !== "string" || key === "")
      throw new CliError("internal_error", "A lock key must not be empty.");
    if (key === CONFIG_LOCK_KEY)
      throw new CliError(
        "internal_error",
        "The whole-config lock does not exist in a workspace; configuration writes are one transaction.",
      );
    const held = this.#held.getStore() ?? EMPTY_KEYS;
    if (held.has(key)) {
      throw new CliError(
        "internal_error",
        `Configuration lock ${key} is already held by this operation.`,
      );
    }
    const release = await this.#acquire(
      key,
      options.timeoutMs ?? this.#waitTimeoutMs,
    );
    try {
      return await this.#runHeld(key, new Set(held).add(key), operation);
    } finally {
      release();
    }
  }

  /** Who holds what and who waits, for diagnostics and tests. */
  snapshot(): LockSnapshot {
    const now = this.#now();
    const held: { key: string; heldForMs: number }[] = [];
    const waiting: Record<string, number> = {};
    for (const [key, state] of this.#states) {
      if (state.holder !== undefined)
        held.push({ key, heldForMs: Math.max(0, now - state.holder.since) });
      const pending = state.waiters.filter((waiter) => !waiter.done).length;
      if (pending > 0) waiting[key] = pending;
    }
    return { held, waiting };
  }

  #acquire(key: string, timeoutMs: number): Promise<() => void> {
    let state = this.#states.get(key);
    if (state === undefined) {
      state = { holder: undefined, waiters: [] };
      this.#states.set(key, state);
    }
    if (state.holder === undefined && state.waiters.length === 0)
      return Promise.resolve(this.#grant(key, state));
    if (!(timeoutMs > 0)) return Promise.reject(waitTimeout(key));

    const contended = state;
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { done: false, timer: undefined, resolve, reject };
      if (Number.isFinite(timeoutMs)) {
        waiter.timer = this.#timers.setTimeout(() => {
          if (waiter.done) return;
          waiter.done = true;
          const index = contended.waiters.indexOf(waiter);
          if (index !== -1) contended.waiters.splice(index, 1);
          reject(waitTimeout(key));
        }, timeoutMs);
      }
      contended.waiters.push(waiter);
    });
  }

  #grant(key: string, state: KeyState): () => void {
    const holder: Holder = { since: this.#now() };
    state.holder = holder;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#handOver(key, state, holder);
    };
  }

  /** Pass the baton to the first waiter still waiting, or free the key. */
  #handOver(key: string, state: KeyState, holder: Holder): void {
    if (state.holder !== holder) return;
    state.holder = undefined;
    for (;;) {
      const next = state.waiters.shift();
      if (next === undefined) break;
      if (next.done) continue;
      next.done = true;
      if (next.timer !== undefined) this.#timers.clearTimeout(next.timer);
      next.resolve(this.#grant(key, state));
      return;
    }
    if (this.#states.get(key) === state) this.#states.delete(key);
  }

  #runHeld<T>(
    key: string,
    nested: ReadonlySet<string>,
    operation: () => Promise<T>,
  ): Promise<T> {
    const maxHoldMs = this.#maxHoldMs;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: unknown;
      const settle = (apply: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) this.#timers.clearTimeout(timer);
        apply();
      };
      if (Number.isFinite(maxHoldMs) && maxHoldMs > 0) {
        timer = this.#timers.setTimeout(() => {
          settle(() => {
            reject(holdExpired(key, maxHoldMs));
          });
        }, maxHoldMs);
      }
      this.#held
        .run(nested, async () => operation())
        .then(
          (value) => {
            settle(() => {
              resolve(value);
            });
          },
          (error: unknown) => {
            settle(() => {
              // The operation's own rejection passes through unchanged.
              // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
              reject(error);
            });
          },
        );
    });
  }
}
