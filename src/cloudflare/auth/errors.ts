// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Typed failures of the Entra sign-in path.
 *
 * `AuthDenied` is the only error the browser-facing handlers turn into an
 * error page. Its `code` is a stable machine value (the page text, the HTTP
 * status and the audit trail key off it); its `reason` is a finer, equally
 * stable value that says *which rule* failed, so a negative test can prove a
 * token was rejected for the right reason and an operator can diagnose it.
 *
 * Hard rule: neither `message` nor any other field ever contains a token, a
 * code, a state value, a nonce, a secret, or a claim *value*. `reason` is
 * drawn from a closed set of literals; `diagnostics` is a whitelist of
 * validated, non-secret fields (an OAuth error literal, numeric AADSTS codes,
 * and a GUID correlation id). Entra's free-text `error_description` is never
 * stored anywhere.
 */

export type AuthDeniedCode =
  /** The app registration or deployment is wrong (names the fix on the page). */
  | "auth_misconfigured"
  /** A guest, external or otherwise non-member account. */
  | "not_a_member"
  /** The account's domain is not on the allow-list. */
  | "domain_not_allowed"
  /** The token belongs to another tenant. */
  | "tenant_mismatch"
  /** `ENTRA_REQUIRED_ROLES` is set and the account has none of them. */
  | "role_required"
  /** The ID token, or the sign-in response carrying it, is not acceptable. */
  | "token_invalid"
  /** The `state` parameter or the login cookie does not check out. */
  | "state_invalid"
  /** The login transaction expired or was already used. */
  | "login_expired"
  /** Microsoft ended the sign-in with an error (cancelled, denied, ...). */
  | "idp_error"
  /** Microsoft could not be reached or answered with a server error. */
  | "idp_unavailable"
  /** A state-changing request lacked a valid CSRF token. */
  | "csrf_invalid"
  /** The Entra account is valid, but an administrator disabled it in HQ. */
  | "principal_disabled"
  /** Anything unexpected; the page says nothing specific. */
  | "internal_error";

export type AuthDeniedReason =
  // Structure and signature of the JWT.
  | "token_too_large"
  | "token_malformed"
  | "header_malformed"
  | "payload_malformed"
  | "alg_not_allowed"
  | "typ_not_allowed"
  | "kid_missing"
  | "kid_unknown"
  | "header_forbidden_field"
  | "header_crit"
  | "signature_invalid"
  | "key_unusable"
  | "jwks_unavailable"
  // Claim rules, in the order DESIGN §3 applies them.
  | "iss_mismatch"
  | "tid_mismatch"
  | "aud_mismatch"
  | "ver_mismatch"
  | "exp_missing"
  | "token_expired"
  | "nbf_missing"
  | "token_not_yet_valid"
  | "iat_missing"
  | "iat_in_future"
  | "nonce_missing"
  | "nonce_mismatch"
  | "oid_invalid"
  | "sub_missing"
  | "acct_missing"
  | "acct_not_member"
  | "idp_mismatch"
  | "username_missing"
  | "username_ext"
  | "domain_not_allowed"
  | "roles_missing"
  // Login transaction (state/cookie) and the callback.
  | "login_cookie_missing"
  | "login_cookie_invalid"
  | "login_expired"
  | "state_missing"
  | "state_mismatch"
  | "code_missing"
  | "code_invalid"
  // The token endpoint.
  | "exchange_invalid_grant"
  | "exchange_client_rejected"
  | "exchange_rejected"
  | "exchange_response_invalid"
  | "network"
  | "timeout"
  | "rate_limited"
  | "server_error"
  // Entra reported an error on the redirect.
  | "idp_error_reported"
  | "idp_unavailable_reported"
  // Other.
  | "csrf_missing"
  | "csrf_mismatch"
  | "principal_disabled"
  | "internal";

/**
 * The only dynamic data an `AuthDenied` may carry. Every field is validated
 * against a strict pattern before it is stored, so none can smuggle a secret.
 */
export interface AuthDiagnostics {
  /** An OAuth `error` literal such as `invalid_grant`. */
  readonly oauthError?: string;
  /** Numeric AADSTS codes from the token endpoint's `error_codes`. */
  readonly aadstsCodes?: readonly number[];
  /** Entra's `correlation_id` (a GUID). */
  readonly correlationId?: string;
}

const OAUTH_ERROR_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;
const GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Keep only the whitelisted, pattern-checked diagnostic fields. */
export function safeDiagnostics(input: {
  readonly error?: unknown;
  readonly error_codes?: unknown;
  readonly correlation_id?: unknown;
}): AuthDiagnostics {
  const diagnostics: {
    oauthError?: string;
    aadstsCodes?: number[];
    correlationId?: string;
  } = {};
  if (
    typeof input.error === "string" &&
    OAUTH_ERROR_PATTERN.test(input.error)
  ) {
    diagnostics.oauthError = input.error;
  }
  if (Array.isArray(input.error_codes)) {
    const codes = (input.error_codes as unknown[])
      .filter(
        (entry): entry is number =>
          typeof entry === "number" &&
          Number.isSafeInteger(entry) &&
          entry > 0 &&
          entry < 10_000_000,
      )
      .slice(0, 8);
    if (codes.length > 0) {
      diagnostics.aadstsCodes = codes;
    }
  }
  if (
    typeof input.correlation_id === "string" &&
    GUID_PATTERN.test(input.correlation_id)
  ) {
    diagnostics.correlationId = input.correlation_id.toLowerCase();
  }
  return diagnostics;
}

export class AuthDenied extends Error {
  readonly code: AuthDeniedCode;
  readonly reason: AuthDeniedReason;
  readonly diagnostics: AuthDiagnostics;

  constructor(
    code: AuthDeniedCode,
    reason: AuthDeniedReason,
    diagnostics: AuthDiagnostics = {},
  ) {
    // Only closed-set literals reach the message.
    super(`Sign-in denied (${code}: ${reason}).`);
    this.name = "AuthDenied";
    this.code = code;
    this.reason = reason;
    this.diagnostics = diagnostics;
  }
}

/** The configuration is unusable; lists every problem, never a value. */
export class AuthConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      `Invalid authentication configuration (${String(problems.length)} problem${
        problems.length === 1 ? "" : "s"
      }):\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
    this.name = "AuthConfigError";
    this.problems = Object.freeze([...problems]);
  }
}
