// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The outbound-fetch seam of the auth path.
 *
 * - `fetch` is an injected parameter. The default is a *wrapper*, never the
 *   stored global: in workerd, `const f = globalThis.fetch; obj.f(...)` throws
 *   `Illegal invocation` (docs/hosted/PROBES.md).
 * - Every call is bounded: a timeout, `redirect: "manual"` (3xx is a failure;
 *   workerd does not implement `"error"`), and a *streamed* byte cap that does
 *   not trust `Content-Length`.
 * - Failures are classified, not described. No message, status text or body
 *   ever flows out of this module except as the bytes of a successful read.
 */

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const defaultFetch: FetchLike = (input, init) => fetch(input, init);

export type BoundedFailure = "network" | "timeout" | "redirect" | "too_large";

export type BoundedResult =
  | { readonly ok: true; readonly status: number; readonly body: Uint8Array }
  | { readonly ok: false; readonly kind: BoundedFailure };

/** Read at most `maxBytes` from a body, cancelling the stream beyond that. */
export async function readBounded(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared)) {
    // A cheap early exit only; the streamed cap below is the real bound.
    if (Number(declared) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (response.body === null) {
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

/**
 * Perform one bounded request. Never throws for transport problems; never
 * follows a redirect; never reads more than `maxBytes`.
 */
export async function fetchBounded(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  limits: { readonly timeoutMs: number; readonly maxBytes: number },
): Promise<BoundedResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(limits.timeoutMs),
    });
  } catch (error) {
    return { ok: false, kind: isTimeout(error) ? "timeout" : "network" };
  }
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, kind: "redirect" };
  }
  let body: Uint8Array | null;
  try {
    body = await readBounded(response, limits.maxBytes);
  } catch (error) {
    return { ok: false, kind: isTimeout(error) ? "timeout" : "network" };
  }
  if (body === null) {
    return { ok: false, kind: "too_large" };
  }
  return { ok: true, status: response.status, body };
}
