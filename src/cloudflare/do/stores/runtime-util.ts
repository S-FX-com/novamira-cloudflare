// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared plumbing for the runtime stores.
 *
 * Everything here is synchronous and Worker-safe (`node:crypto` is supported by
 * workerd; nothing touches `fs`). The stores need *synchronous* hashing and
 * randomness because every multi-step invariant (consume, claim, intent) must
 * run inside one `transactionSync` with no `await`.
 */

import { createHash } from "node:crypto";

import { redact, redactText } from "../../../output/redact.js";

/** Milliseconds since the Unix epoch. Injected so tests never sleep. */
export type Clock = () => number;

/** Random bytes. Injected so tests are deterministic. */
export type RandomSource = (length: number) => Uint8Array;

export interface RuntimeStoreOptions {
  readonly now?: Clock;
  readonly random?: RandomSource;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A limit enforced by a store was exceeded (size, TTL range, cap). */
export class StoreLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreLimitError";
  }
}

export const defaultRandom: RandomSource = (length) => {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
};

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

export function randomBase64Url(
  length: number,
  random: RandomSource = defaultRandom,
): string {
  return toBase64Url(random(length));
}

export function randomHex(
  length: number,
  random: RandomSource = defaultRandom,
): string {
  let out = "";
  for (const byte of random(length)) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Deterministic JSON: object keys sorted, `undefined` properties omitted. Used
 * for stored payloads and for the payload hash, so two key orders of the same
 * plan hash identically (the old `JSON.stringify` comparison did not).
 * Throws on values JSON cannot carry (functions, bigint, non-finite numbers,
 * cycles).
 */
export function canonicalJson(value: unknown): string {
  return canonicalize(value, new Set<object>());
}

function canonicalize(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value))
        throw new StoreLimitError("JSON cannot carry a non-finite number.");
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (seen.has(value))
        throw new StoreLimitError("JSON cannot carry a cycle.");
      seen.add(value);
      try {
        if (Array.isArray(value))
          return `[${value
            .map((item: unknown) =>
              item === undefined ? "null" : canonicalize(item, seen),
            )
            .join(",")}]`;
        const entries = Object.entries(value as Record<string, unknown>)
          .filter(([, item]) => item !== undefined)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(
            ([key, item]) =>
              `${JSON.stringify(key)}:${canonicalize(item, seen)}`,
          );
        return `{${entries.join(",")}}`;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new StoreLimitError("JSON cannot carry this value.");
  }
}

/** Canonical JSON with a byte ceiling. */
export function encodeJson(
  value: unknown,
  label: string,
  maxBytes: number,
): string {
  const text = canonicalJson(value);
  if (utf8Length(text) > maxBytes)
    throw new StoreLimitError(
      `${label} is larger than ${String(maxBytes)} bytes.`,
    );
  return text;
}

/** Redact, then canonical JSON with a byte ceiling (for anything persisted from provider output). */
export function encodeRedactedJson(
  value: unknown,
  label: string,
  maxBytes: number,
): string {
  return encodeJson(redact(value), label, maxBytes);
}

/** Parse a stored JSON column; a corrupt value reads as `null` rather than throwing. */
export function decodeJson(text: string | null): JsonValue | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

/** Redact then cap a free-form message so a provider cannot flood a row. */
export function safeMessage(message: string, maxChars = 2000): string {
  const safe = redactText(message);
  return safe.length > maxChars ? `${safe.slice(0, maxChars - 1)}…` : safe;
}

/** Row ceilings (DESIGN §4: every row stays well under 2 MB). */
export const ROW_LIMITS = {
  payloadBytes: 256 * 1024,
  stateBytes: 1_000_000,
  resultBytes: 256 * 1024,
  inventoryBytes: 1_900_000,
  auditDetailBytes: 8 * 1024,
  ledgerPayloadBytes: 64 * 1024,
  receiptBytes: 64 * 1024,
} as const;

/** The smaller of the given times; `null` when none is a number. */
export function earliest(
  ...times: readonly (number | null | undefined)[]
): number | null {
  let min: number | null = null;
  for (const time of times)
    if (typeof time === "number" && (min === null || time < min)) min = time;
  return min;
}

/** An integer column read back from a row. */
export function int(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : (value as number);
}
