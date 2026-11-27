// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Constant-time string comparison in pure JavaScript.
 *
 * The CSRF token is compared against the `X-Novamira-Dashboard-Token` header on
 * every mutating request. An early-exit comparison would let a network observer
 * learn how many leading bytes of a guess were right, so every byte of the longer
 * of the two values is always visited and the result is one accumulated bit.
 *
 * No `Buffer` and no `node:crypto`: the Workspace Durable Object has neither as a
 * hard dependency, and this module has to run wherever the dashboard does. The
 * comparison is over UTF-8 bytes, so a non-ASCII header value cannot collide with
 * an ASCII token through UTF-16 code-unit truncation.
 *
 * What it does leak is the *length* of the longer operand, which here is public:
 * the token is a fixed 64-character hex string and a header is never longer than
 * the platform's header limit.
 */

import { utf8Bytes } from "./bytes.js";

export function constantTimeEqual(left: string, right: string): boolean {
  const a = utf8Bytes(left);
  const b = utf8Bytes(right);
  const length = Math.max(a.length, b.length);
  // Length mismatch is folded into the accumulator rather than returned early,
  // so the loop below runs the same number of times whatever the inputs are.
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}
