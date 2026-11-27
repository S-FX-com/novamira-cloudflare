// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The few byte-level helpers the web layer needs, over Web-standard globals
 * only. `src/web/` imports no `node:` module and uses no `Buffer`, so the whole
 * layer runs unchanged inside the Workspace Durable Object.
 */

const ENCODER = new TextEncoder();

/** The UTF-8 bytes of a string. */
export function utf8Bytes(value: string): Uint8Array {
  return ENCODER.encode(value);
}

/** The UTF-8 length of a string, without keeping the bytes. */
export function utf8Length(value: string): number {
  return ENCODER.encode(value).byteLength;
}

/** Lower-case hex of the UTF-8 bytes of a string (a selector-safe, injective encoding). */
export function utf8Hex(value: string): string {
  let hex = "";
  for (const byte of ENCODER.encode(value))
    hex += byte.toString(16).padStart(2, "0");
  return hex;
}
