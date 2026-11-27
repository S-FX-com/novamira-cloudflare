// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The log seam of the Worker and the Workspace.
 *
 * `src/` has no `console.*`, so nothing here can write a line by itself: every
 * component takes a {@link LogSink} and the composition root decides where the
 * events go (the default is to drop them). An event is a flat record of
 * closed-set strings, numbers and booleans. **Never** put a request header, a
 * cookie, a token, a secret, an error *message* or a URL query in one: the
 * callers pass the class name of an error and a classification, nothing the
 * request or a callee wrote.
 */

export type LogValue = string | number | boolean | null;

export interface LogEvent {
  /** A dotted, closed-set name such as `pipeline.error`. */
  readonly event: string;
  readonly [field: string]: LogValue | undefined;
}

export type LogSink = (event: LogEvent) => void;

export const noopSink: LogSink = () => undefined;

/**
 * The isolate-wide sink. The Worker entry and the Durable Object both log
 * through {@link logToRuntime}; the composition root installs the real sink with
 * ONE assignment (`runtimeLog.sink = ...`). It is dropped until then, because
 * `src/` has no `console.*` and where events go is a deployment decision.
 */
export const runtimeLog: { sink: LogSink } = { sink: noopSink };

export const logToRuntime: LogSink = (event) => {
  runtimeLog.sink(event);
};

/** Emit one event; a failing sink never breaks the request. */
export function emit(sink: LogSink | undefined, event: LogEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must never break a request or an alarm.
  }
}

/** The class name of an error, for the log. Never its message or stack. */
export function errorName(error: unknown): string {
  return error instanceof Error &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name)
    ? error.name
    : "UnknownError";
}
