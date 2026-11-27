// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Response builders shared by the Worker pipeline, the asset server and the
 * Workspace shell.
 *
 * Every error answer is built here from constants: no builder accepts a message
 * from a callee, a header from a callee, or a stack. {@link finalizeResponse}
 * is the one place the security headers are applied, and the pipeline runs
 * every response it returns (a redirect, an error, an asset, an SSE stream)
 * through it exactly once.
 */

import { plainPage } from "../auth/pages.js";
import {
  defaultRandomBytes,
  hexEncode,
  type RandomBytes,
} from "../auth/encoding.js";
import { SECURITY_HEADERS } from "../http/guards.js";
import { INTERNAL_HEADER_PREFIX } from "../auth/session.js";

/** Statuses a `Response` must not carry a body for. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);

/**
 * A copy of `response` that carries the dashboard's security headers (set, not
 * defaulted: a handler cannot weaken them) and no `x-hq-*` header. The body is
 * passed through unread, so an SSE stream stays a stream and a client
 * disconnect still cancels it at the source.
 */
export function finalizeResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) {
      headers.delete(name);
    }
  }
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(
    NULL_BODY_STATUSES.has(response.status) ? null : response.body,
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
  );
}

/**
 * `finalizeResponse` for the OAuth and MCP routes, where the library and the
 * consent page set headers of their own: the dashboard's security headers are
 * added only where the response does not already carry one, so the consent
 * page's tighter `Content-Security-Policy` (`frame-ancestors 'none'`) and its
 * `Referrer-Policy: same-origin` (what makes the browser send a real `Origin`
 * on the consent form) survive. Every `Set-Cookie` is kept (the headers are
 * copied through `new Headers`, which preserves each one) and any `x-hq-*`
 * header is removed.
 */
export function finalizeOAuthResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) {
      headers.delete(name);
    }
  }
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) {
      headers.set(name, value);
    }
  }
  return new Response(
    NULL_BODY_STATUSES.has(response.status) ? null : response.body,
    {
      status: response.status,
      statusText: response.statusText,
      headers,
    },
  );
}

export interface JsonErrorOptions {
  readonly correlationId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly retryable?: boolean;
}

/**
 * A JSON failure in the dashboard's envelope shape, with the machine code also
 * at the top level (`{"code": "reauthentication_required"}` is what DESIGN §3
 * promises `/_dashboard/*` clients).
 */
export function jsonError(
  status: number,
  code: string,
  message: string,
  options: JsonErrorOptions = {},
): Response {
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(
    JSON.stringify({
      ok: false,
      code,
      error: { code, message, retryable: options.retryable ?? false },
      ...(options.correlationId === undefined
        ? {}
        : { correlationId: options.correlationId }),
    }),
    { status, headers },
  );
}

/** A redirect with `Cache-Control: no-store` and optional `Set-Cookie` values. */
export function redirectResponse(
  location: string,
  status: 302 | 303 = 302,
  setCookies: readonly string[] = [],
): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
  });
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(null, { status, headers });
}

/** 32 hex characters of randomness: quotable by a user, meaningless to an attacker. */
export function newCorrelationId(
  random: RandomBytes = defaultRandomBytes,
): string {
  return hexEncode(random(16));
}

const GENERIC_MESSAGE = "Something went wrong.";

/** The unexpected-failure answer: a generic page or JSON with a correlation id. */
export function serverErrorResponse(
  correlationId: string,
  asPage: boolean,
): Response {
  if (!asPage) {
    return jsonError(500, "internal_error", GENERIC_MESSAGE, { correlationId });
  }
  return plainPage(
    500,
    "Something went wrong - Novamira HQ",
    "Something went wrong",
    `Novamira HQ could not complete the request. If it keeps happening, tell an administrator and quote this reference: ${correlationId}`,
    { action: { href: "/", label: "Back to Novamira HQ" } },
  );
}

/** The broken-configuration answer (503); it names nothing. */
export function unavailableResponse(asPage: boolean): Response {
  if (!asPage) {
    return jsonError(
      503,
      "service_unavailable",
      "The service is not available.",
      {
        retryable: true,
      },
    );
  }
  return plainPage(
    503,
    "Novamira HQ is not available",
    "Novamira HQ is not available",
    "The service is not configured correctly. An administrator needs to review the deployment.",
  );
}

export function notFoundResponse(): Response {
  return jsonError(404, "not_found", "Not found.");
}
