// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The static pages of the sign-in path: the sign-in error page and the
 * signed-out page.
 *
 * Every string on these pages is a compile-time constant chosen by the error
 * `code` (and, for two cases, `reason`). Nothing from the request, from Entra
 * or from a token is ever interpolated, so there is nothing to escape, nothing
 * to leak, and no injection surface. The pages carry the repo's strict CSP
 * (`script-src 'self' 'unsafe-eval'`, `style-src 'self'`): no inline script and
 * no inline style, so they are plain semantic HTML that relies on the
 * browser's defaults (the stylesheet lives behind the session gate).
 */

import { SECURITY_HEADERS } from "../http/guards.js";
import type { AuthDenied, AuthDeniedCode } from "./errors.js";

interface PageText {
  readonly status: number;
  readonly heading: string;
  readonly body: string;
  /** Where the single call-to-action link goes; `null` for none. */
  readonly action: { readonly href: string; readonly label: string } | null;
}

const RETRY = { href: "/auth/login", label: "Try signing in again" } as const;

const PAGES: Readonly<Record<AuthDeniedCode, PageText>> = {
  auth_misconfigured: {
    status: 500,
    heading: "Sign-in is not configured correctly",
    body: "An administrator needs to review the Microsoft Entra app registration and the application settings for Novamira HQ.",
    action: null,
  },
  not_a_member: {
    status: 403,
    heading: "This account cannot be used",
    body: "Only member accounts of the organisation can use Novamira HQ. Guest and external accounts are not allowed. Sign in with your work account.",
    action: RETRY,
  },
  domain_not_allowed: {
    status: 403,
    heading: "This account's domain is not allowed",
    body: "The domain of this Microsoft account is not on the list of domains allowed to use Novamira HQ. Sign in with your work account.",
    action: RETRY,
  },
  tenant_mismatch: {
    status: 403,
    heading: "Wrong Microsoft tenant",
    body: "This sign-in came from a different Microsoft tenant than the one this deployment trusts. Sign in with your organisation's work account.",
    action: RETRY,
  },
  role_required: {
    status: 403,
    heading: "Access has not been granted",
    body: "Your account has not been assigned the role that Novamira HQ requires. Ask an administrator to assign it, then sign in again.",
    action: RETRY,
  },
  token_invalid: {
    status: 400,
    heading: "The sign-in response could not be verified",
    body: "Microsoft's sign-in response was not accepted. Try signing in again. If it keeps happening, tell an administrator.",
    action: RETRY,
  },
  state_invalid: {
    status: 400,
    heading: "The sign-in request could not be verified",
    body: "The sign-in request does not match this browser. It may have been opened in a different browser or window. Start the sign-in again from the beginning.",
    action: RETRY,
  },
  login_expired: {
    status: 400,
    heading: "The sign-in expired",
    body: "The sign-in took too long or has already been used. Start the sign-in again.",
    action: RETRY,
  },
  idp_error: {
    status: 400,
    heading: "Microsoft did not complete the sign-in",
    body: "The sign-in was cancelled or refused. Try again.",
    action: RETRY,
  },
  idp_unavailable: {
    status: 503,
    heading: "Microsoft sign-in is unavailable",
    body: "Microsoft sign-in could not be reached just now. Try again in a moment.",
    action: RETRY,
  },
  csrf_invalid: {
    status: 403,
    heading: "The request could not be verified",
    body: "Reload the page and try again.",
    action: { href: "/", label: "Back to Novamira HQ" },
  },
  principal_disabled: {
    status: 403,
    heading: "Access has been disabled",
    body: "An administrator has disabled your access to Novamira HQ. Ask an administrator to re-enable it, then sign in again.",
    action: null,
  },
  internal_error: {
    status: 500,
    heading: "Something went wrong",
    body: "Signing in failed unexpectedly. Try again. If it keeps happening, tell an administrator.",
    action: RETRY,
  },
};

/** The two failures whose fix an operator must be told precisely. */
const REASON_BODIES: Readonly<Record<string, string>> = {
  acct_missing:
    'Microsoft Entra did not include the optional claim "acct" in the ID token, so Novamira HQ cannot confirm that you are a member of the organisation. An administrator must add the optional claim "acct" to the ID token of the Entra app registration (Token configuration, Add optional claim, token type ID, claim acct) and then sign in again. If that claim cannot be enabled, the administrator can instead set ENTRA_REQUIRE_ACCT to false and turn on "Assignment required" for the enterprise application.',
  exchange_client_rejected:
    "Microsoft rejected this application's credentials. An administrator must check the client secret of the Entra app registration (it may have expired) and update ENTRA_CLIENT_SECRET.",
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function document(
  title: string,
  heading: string,
  body: string,
  action: PageText["action"],
): string {
  const link =
    action === null
      ? ""
      : `\n    <p><a href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a></p>`;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="robots" content="noindex">
    <title>${escapeHtml(title)}</title>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(heading)}</h1>
      <p>${escapeHtml(body)}</p>${link}
    </main>
  </body>
</html>
`;
}

function htmlResponse(
  status: number,
  markup: string,
  setCookies: readonly string[],
): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(markup, { status, headers });
}

export interface PageOptions {
  /** `Set-Cookie` values to attach (the login cookie is cleared on every exit). */
  readonly setCookies?: readonly string[];
}

/**
 * A static page with the same chrome, headers and no-store policy as the
 * sign-in pages, for the Worker's own failures (a broken configuration, an
 * unexpected error). Every argument must be a constant or a value the Worker
 * itself generated (a correlation id); it is HTML-escaped regardless.
 */
export function plainPage(
  status: number,
  title: string,
  heading: string,
  body: string,
  options: PageOptions & { readonly action?: PageText["action"] } = {},
): Response {
  return htmlResponse(
    status,
    document(title, heading, body, options.action ?? null),
    options.setCookies ?? [],
  );
}

/**
 * The page for a failed sign-in. The status and wording come from the error's
 * `code` (and `reason` for the two cases that name a fix); no dynamic value is
 * ever rendered.
 */
export function errorPage(
  denied: AuthDenied,
  options: PageOptions = {},
): Response {
  const page = PAGES[denied.code];
  const body = REASON_BODIES[denied.reason] ?? page.body;
  return htmlResponse(
    page.status,
    document(`${page.heading} - Novamira HQ`, page.heading, body, page.action),
    options.setCookies ?? [],
  );
}

/** The landing page after the Entra sign-out redirect. */
export function signedOutPage(options: PageOptions = {}): Response {
  return htmlResponse(
    200,
    document(
      "Signed out - Novamira HQ",
      "You have been signed out",
      "You have been signed out of Novamira HQ. Close this window, or sign in again.",
      { href: "/auth/login", label: "Sign in again" },
    ),
    options.setCookies ?? [],
  );
}
