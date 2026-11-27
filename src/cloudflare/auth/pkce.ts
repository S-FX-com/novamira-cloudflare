// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PKCE (RFC 7636), S256 only. `plain` is never produced and Entra's support
 * for it is never relied on.
 */

import {
  base64urlEncode,
  defaultRandomBytes,
  utf8Encode,
  type RandomBytes,
} from "./encoding.js";

/** 32 random bytes encode to a 43-character verifier, the RFC minimum. */
export function newCodeVerifier(
  random: RandomBytes = defaultRandomBytes,
): string {
  return base64urlEncode(random(32));
}

/** `BASE64URL(SHA-256(ASCII(verifier)))`. */
export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Encode(verifier));
  return base64urlEncode(new Uint8Array(digest));
}
