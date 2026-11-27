// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The MCP consent page and the small error pages of the authorize flow.
 *
 * The consent page is the human's one chance to decide what an AI client may
 * do, so it is built to the MCP authorization spec and security best
 * practices:
 *
 * - it shows the client's **name**, its full **client id** (for a CIMD client,
 *   a URL on a domain the client controls, shown prominently) and the
 *   **redirect host** that will receive the result, with a warning for a
 *   loopback redirect (any local process could be listening);
 * - every scope is its own checkbox; **only `hq:read` is pre-ticked**, and only
 *   the scopes the client actually asked for are listed;
 * - **consent is always asked**: nothing here remembers a decision;
 * - everything that came from the client is escaped and stripped of control and
 *   bidirectional-override characters before it is rendered;
 * - the page has no script and no inline style (it complies with the repo's
 *   CSP: `script-src 'self' 'unsafe-eval'`, `style-src 'self'`) and cannot be
 *   framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`);
 * - the form's `handle` is a 256-bit single-use value bound to this browser by
 *   a `__Host-` cookie and stored server-side with the request, so a forged
 *   post from another site (which has neither) is refused, and nothing the
 *   server acts on is taken from the form except the handle and which boxes
 *   were ticked.
 *
 * The page overrides the dashboard's `Referrer-Policy: no-referrer` with
 * `same-origin` (header and `<meta name="referrer">`): under `no-referrer` a
 * browser serialises the `Origin` of a navigation form post as `null`, and the
 * Origin checks on `POST /authorize` would refuse every real consent. Not
 * verifiable without a browser; listed as a post-deploy acceptance check.
 *
 * No `form-action` directive is set on purpose: after the post the browser is
 * redirected to Microsoft and then to the client's redirect URI, and Chrome
 * applies `form-action` to the redirects that follow a submission.
 */

import type { AuthDenied, AuthDeniedCode } from "../auth/errors.js";
import { SECURITY_HEADERS } from "../http/guards.js";
import {
  HQ_SCOPES,
  SCOPE_DESCRIPTIONS,
  type HqScope,
} from "../../mcp/scopes.js";

/** The page's `Content-Security-Policy`: the repo's, plus `frame-ancestors 'none'`. */
export const CONSENT_CSP = `${SECURITY_HEADERS["Content-Security-Policy"] ?? "default-src 'self'"}; frame-ancestors 'none'`;

const BIDI_AND_CONTROL =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069\ufeff]/gu;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

/** Client-supplied text, made safe to show: no controls, no bidi tricks, bounded. */
export function displayText(value: string, maxChars: number): string {
  const cleaned = value.replace(BIDI_AND_CONTROL, "").trim();
  return cleaned.length > maxChars
    ? `${cleaned.slice(0, maxChars - 1)}\u2026`
    : cleaned;
}

export interface ConsentView {
  readonly clientId: string;
  readonly clientName: string;
  /** For a CIMD client: the host of its client id. Absent for a registered client. */
  readonly clientDomain?: string | undefined;
  readonly redirectHost: string;
  readonly redirectIsLoopback: boolean;
  /** Offered scopes (requested ∩ offered), canonical order. */
  readonly scopes: readonly HqScope[];
  /** The single-use consent handle. */
  readonly handle: string;
}

function scopeRow(scope: HqScope): string {
  const description = SCOPE_DESCRIPTIONS[scope];
  const checked = scope === "hq:read" ? " checked" : "";
  const warning =
    description.impact === "overwrite"
      ? " <strong>This can overwrite a live site.</strong>"
      : "";
  return `      <p><label><input type="checkbox" name="scope" value="${escapeHtml(scope)}"${checked}> <strong>${escapeHtml(description.label)}</strong> (${escapeHtml(scope)}): ${escapeHtml(description.summary)}${warning}</label></p>`;
}

export function renderConsentPage(view: ConsentView): string {
  const name = escapeHtml(displayText(view.clientName, 100));
  const clientId = escapeHtml(displayText(view.clientId, 256));
  const redirectHost = escapeHtml(displayText(view.redirectHost, 200));
  const origin =
    view.clientDomain === undefined
      ? "This app registered itself, so its name is not verified."
      : `This app is published by <strong>${escapeHtml(displayText(view.clientDomain, 200))}</strong>.`;
  const loopback = view.redirectIsLoopback
    ? "\n    <p><strong>This sends access to an app running on your own computer.</strong> Continue only if you just started signing in from an app you installed.</p>"
    : "";
  const rows = HQ_SCOPES.filter((scope) => view.scopes.includes(scope))
    .map(scopeRow)
    .join("\n");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="robots" content="noindex">
    <meta name="referrer" content="same-origin">
    <title>Authorize ${name} - Novamira HQ</title>
  </head>
  <body>
    <main>
    <h1>Allow ${name} to use Novamira HQ for you?</h1>
    <p>${origin} Client ID: <code>${clientId}</code></p>
    <p>If you allow it, your browser returns to <strong>${redirectHost}</strong> after you sign in with Microsoft.${loopback}</p>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${escapeHtml(view.handle)}">
      <fieldset>
        <legend>What this app may do for you</legend>
${rows}
      </fieldset>
      <p>Tick only what you want this app to do. You can always say no. This choice is asked every time.</p>
      <p><button type="submit" name="decision" value="approve">Allow and sign in</button> <button type="submit" name="decision" value="deny">Deny</button></p>
    </form>
    </main>
  </body>
</html>
`;
}

/** The fixed, value-free messages of the authorize flow's own error pages. */
export type AuthorizeProblem =
  | "invalid_request"
  | "client_unverified"
  | "expired"
  | "csrf"
  | "rate_limited"
  | "unavailable";

const PROBLEM_PAGES: Readonly<
  Record<AuthorizeProblem, { status: number; heading: string; body: string }>
> = {
  invalid_request: {
    status: 400,
    heading: "This request cannot be used",
    body: "The app that sent you here made a request that Novamira HQ cannot accept. Go back to the app and start again.",
  },
  client_unverified: {
    status: 400,
    heading: "This app could not be verified",
    body: "Novamira HQ could not confirm who this app is, or it is not on the list of apps this deployment trusts. Go back to the app and try again, or ask an administrator.",
  },
  expired: {
    status: 400,
    heading: "This authorization expired",
    body: "The authorization took too long, was already used, or was opened in a different browser. Go back to the app and start again.",
  },
  csrf: {
    status: 403,
    heading: "The request could not be verified",
    body: "Go back to the app and start again.",
  },
  rate_limited: {
    status: 429,
    heading: "Too many requests",
    body: "Wait a minute, then go back to the app and try again.",
  },
  unavailable: {
    status: 503,
    heading: "Authorization is temporarily unavailable",
    body: "Try again in a moment.",
  },
};

export function problemStatus(problem: AuthorizeProblem): number {
  return PROBLEM_PAGES[problem].status;
}

export function renderProblemPage(problem: AuthorizeProblem): string {
  const page = PROBLEM_PAGES[problem];
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="robots" content="noindex">
    <title>${escapeHtml(page.heading)} - Novamira HQ</title>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(page.heading)}</h1>
      <p>${escapeHtml(page.body)}</p>
    </main>
  </body>
</html>
`;
}

/* -------------------------------------------------------------------------- */
/* Upstream (Microsoft) sign-in failures                                       */
/* -------------------------------------------------------------------------- */

interface DeniedPage {
  readonly status: number;
  readonly heading: string;
  readonly body: string;
}

const AGAIN = " Go back to the app and start again.";

const DENIED_PAGES: Readonly<Record<AuthDeniedCode, DeniedPage>> = {
  auth_misconfigured: {
    status: 500,
    heading: "Sign-in is not configured correctly",
    body: "An administrator needs to review the Microsoft Entra app registration and the application settings for Novamira HQ.",
  },
  not_a_member: {
    status: 403,
    heading: "This account cannot be used",
    body: `Only member accounts of the organisation can use Novamira HQ. Guest and external accounts are not allowed.${AGAIN}`,
  },
  domain_not_allowed: {
    status: 403,
    heading: "This account's domain is not allowed",
    body: `The domain of this Microsoft account is not on the list of domains allowed to use Novamira HQ.${AGAIN}`,
  },
  tenant_mismatch: {
    status: 403,
    heading: "Wrong Microsoft tenant",
    body: `This sign-in came from a different Microsoft tenant than the one this deployment trusts.${AGAIN}`,
  },
  role_required: {
    status: 403,
    heading: "Access has not been granted",
    body: "Your account has not been assigned the role that Novamira HQ requires. Ask an administrator to assign it, then start again.",
  },
  token_invalid: {
    status: 400,
    heading: "The sign-in response could not be verified",
    body: `Microsoft's sign-in response was not accepted.${AGAIN}`,
  },
  state_invalid: {
    status: 400,
    heading: "The sign-in request could not be verified",
    body: `The sign-in does not match this browser. It may have been opened in a different browser or window.${AGAIN}`,
  },
  login_expired: {
    status: 400,
    heading: "The sign-in expired",
    body: `The sign-in took too long or has already been used.${AGAIN}`,
  },
  idp_error: {
    status: 400,
    heading: "Microsoft did not complete the sign-in",
    body: `The sign-in was cancelled or refused.${AGAIN}`,
  },
  idp_unavailable: {
    status: 503,
    heading: "Microsoft sign-in is unavailable",
    body: "Microsoft sign-in could not be reached just now. Try again in a moment.",
  },
  csrf_invalid: {
    status: 403,
    heading: "The request could not be verified",
    body: `Go back to the app and start again.`,
  },
  principal_disabled: {
    status: 403,
    heading: "Access has been disabled",
    body: "An administrator has disabled your access to Novamira HQ. Ask an administrator to re-enable it, then start again.",
  },
  internal_error: {
    status: 500,
    heading: "Something went wrong",
    body: `Signing in failed unexpectedly.${AGAIN}`,
  },
};

/** The two failures whose fix an operator must be told precisely. */
const DENIED_REASON_BODIES: Readonly<Record<string, string>> = {
  acct_missing:
    'Microsoft Entra did not include the optional claim "acct" in the ID token, so Novamira HQ cannot confirm that you are a member of the organisation. An administrator must add the optional claim "acct" to the ID token of the Entra app registration, then try again.',
  exchange_client_rejected:
    "Microsoft rejected this application's credentials. An administrator must check the client secret of the Entra app registration (it may have expired) and update ENTRA_CLIENT_SECRET.",
};

export function deniedStatus(denied: AuthDenied): number {
  return DENIED_PAGES[denied.code].status;
}

/** The page for a failed Microsoft sign-in during an MCP authorization. No dynamic value. */
export function renderDeniedPage(denied: AuthDenied): string {
  const page = DENIED_PAGES[denied.code];
  const body = DENIED_REASON_BODIES[denied.reason] ?? page.body;
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="robots" content="noindex">
    <title>${escapeHtml(page.heading)} - Novamira HQ</title>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(page.heading)}</h1>
      <p>${escapeHtml(body)}</p>
    </main>
  </body>
</html>
`;
}
