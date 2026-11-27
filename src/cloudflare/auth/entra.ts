// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Microsoft Entra ID side of sign-in (DESIGN §3 and §9).
 *
 * - `buildAuthorizeUrl` / `buildMcpUpstreamAuthorizeUrl`: the authorization-code
 *   request, PKCE S256, `response_mode=query`, tenant-pinned.
 * - `exchangeAuthorizationCode`: the back-channel redemption (client secret,
 *   form-encoded, no `Origin`, bounded, the access token discarded).
 * - `refreshWithEntra`: the MCP offboarding re-check, classified so an outage
 *   can never be mistaken for a revocation.
 * - `validateIdToken`: every membership rule of DESIGN §3, in order, fail
 *   closed.
 *
 * Nothing here logs. No error message or `AuthDenied` field contains a token,
 * a code, a secret or a claim value, and Entra's `error_description` is never
 * read.
 */

import type { AuthConfig } from "./config.js";
import {
  cleanDisplay,
  isGuid,
  timingSafeEqualText,
  utf8Decode,
} from "./encoding.js";
import {
  AuthDenied,
  safeDiagnostics,
  type AuthDeniedCode,
  type AuthDiagnostics,
} from "./errors.js";
import {
  defaultFetch,
  fetchBounded,
  type BoundedFailure,
  type FetchLike,
} from "./http.js";
import { verifyJwt, type JwksProvider } from "./jwt.js";

export const DASHBOARD_SCOPE = "openid profile";
export const MCP_UPSTREAM_SCOPE = "openid profile offline_access";

/** Clock skew tolerated on `exp`, `nbf` and `iat`. */
export const CLOCK_SKEW_MS = 60_000;

const TOKEN_ENDPOINT_TIMEOUT_MS = 10_000;
const TOKEN_ENDPOINT_MAX_BYTES = 64 * 1024;
const MAX_CODE_CHARS = 4096;
const MAX_REFRESH_TOKEN_CHARS = 8192;

/* -------------------------------------------------------------------------- */
/* Authorization request                                                       */
/* -------------------------------------------------------------------------- */

export interface AuthorizeRequest {
  /** Opaque random value bound to the browser by the sealed login cookie. */
  readonly state: string;
  readonly nonce: string;
  /** `BASE64URL(SHA-256(verifier))`. */
  readonly codeChallenge: string;
  /** The `login_hint` claim of an earlier sign-in; a UX hint only. */
  readonly loginHint?: string;
}

export interface DashboardAuthorizeRequest extends AuthorizeRequest {
  /** `prompt=none`: silent re-validation of an existing session. */
  readonly silent?: boolean;
}

const OPAQUE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const LOGIN_HINT_PATTERN = /^[\x21-\x7e]{1,512}$/u;

/** Is this value usable as a `login_hint` / `logout_hint`? */
export function isLoginHint(value: unknown): value is string {
  return typeof value === "string" && LOGIN_HINT_PATTERN.test(value);
}

function assertAuthorizeRequest(request: AuthorizeRequest): void {
  // Programmer errors, not user input: the message carries no value.
  if (
    !OPAQUE_PATTERN.test(request.state) ||
    !OPAQUE_PATTERN.test(request.nonce) ||
    !CHALLENGE_PATTERN.test(request.codeChallenge)
  ) {
    throw new TypeError(
      "state, nonce and codeChallenge must be base64url values of the expected size.",
    );
  }
  if (request.loginHint !== undefined && !isLoginHint(request.loginHint)) {
    throw new TypeError("loginHint must be 1-512 printable ASCII characters.");
  }
}

function query(entries: readonly (readonly [string, string])[]): string {
  return entries
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
    )
    .join("&");
}

function authorizeUrl(
  config: AuthConfig,
  request: AuthorizeRequest,
  redirectUri: string,
  scope: string,
  silent: boolean,
): string {
  assertAuthorizeRequest(request);
  const entries: [string, string][] = [
    ["client_id", config.clientId],
    ["response_type", "code"],
    ["redirect_uri", redirectUri],
    ["response_mode", "query"],
    ["scope", scope],
    ["state", request.state],
    ["nonce", request.nonce],
    ["code_challenge", request.codeChallenge],
    ["code_challenge_method", "S256"],
  ];
  if (request.loginHint !== undefined) {
    entries.push(["login_hint", request.loginHint]);
  }
  if (silent) {
    entries.push(["prompt", "none"]);
  }
  return `${config.endpoints.authorize}?${query(entries)}`;
}

/** The dashboard sign-in request (`scope=openid profile`, no refresh token). */
export function buildAuthorizeUrl(
  config: AuthConfig,
  request: DashboardAuthorizeRequest,
): string {
  return authorizeUrl(
    config,
    request,
    config.loginRedirectUri,
    DASHBOARD_SCOPE,
    request.silent === true,
  );
}

/**
 * The MCP upstream login: the human signs in to Entra on behalf of an AI
 * client's authorisation. Asks for `offline_access` so the stored refresh token
 * can re-check the account at every grant refresh, and returns to
 * `/oauth/entra/callback`. Interactive only: there is no silent variant.
 */
export function buildMcpUpstreamAuthorizeUrl(
  config: AuthConfig,
  request: AuthorizeRequest,
): string {
  return authorizeUrl(
    config,
    request,
    config.mcpRedirectUri,
    MCP_UPSTREAM_SCOPE,
    false,
  );
}

/** The tenant `end_session_endpoint` URL for a sign-out redirect. */
export function buildEndSessionUrl(
  config: AuthConfig,
  options: { readonly logoutHint?: string | null } = {},
): string {
  const entries: [string, string][] = [
    ["post_logout_redirect_uri", config.postLogoutRedirectUri],
  ];
  if (isLoginHint(options.logoutHint)) {
    entries.push(["logout_hint", options.logoutHint]);
  }
  return `${config.endpoints.endSession}?${query(entries)}`;
}

/* -------------------------------------------------------------------------- */
/* Token endpoint                                                              */
/* -------------------------------------------------------------------------- */

export interface EntraClientOptions {
  readonly fetch?: FetchLike;
  readonly timeoutMs?: number;
}

export type EntraFlow = "dashboard" | "mcp";

export interface CodeExchangeRequest {
  readonly code: string;
  readonly codeVerifier: string;
  /** Selects the redirect URI and scope; defaults to `dashboard`. */
  readonly flow?: EntraFlow;
}

export interface CodeExchangeResult {
  /** The raw ID token. Validate it with {@link validateIdToken}; never store it. */
  readonly idToken: string;
  /** Present only for the `mcp` flow (`offline_access`). Store it encrypted. */
  readonly refreshToken?: string;
}

type TokenResponse =
  | { readonly kind: "ok"; readonly json: Record<string, unknown> }
  | {
      readonly kind: "error";
      readonly status: number;
      readonly json: Record<string, unknown> | null;
    }
  | { readonly kind: "failed"; readonly failure: BoundedFailure };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One form-encoded POST to the tenant token endpoint.
 *
 * Headers are built fresh: no `Origin` (Entra rejects client credentials sent
 * with one), no cookies, no `Authorization`. The body is never logged and
 * never leaves this function except as parsed JSON fields the callers pick.
 */
async function postToken(
  config: AuthConfig,
  form: readonly (readonly [string, string])[],
  options: EntraClientOptions,
): Promise<TokenResponse> {
  const body = new URLSearchParams();
  for (const [key, value] of form) {
    body.append(key, value);
  }
  const result = await fetchBounded(
    options.fetch ?? defaultFetch,
    config.endpoints.token,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: body.toString(),
    },
    {
      timeoutMs: options.timeoutMs ?? TOKEN_ENDPOINT_TIMEOUT_MS,
      maxBytes: TOKEN_ENDPOINT_MAX_BYTES,
    },
  );
  if (!result.ok) {
    return { kind: "failed", failure: result.kind };
  }
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(utf8Decode(result.body));
    json = isPlainObject(parsed) ? parsed : null;
  } catch {
    json = null;
  }
  if (result.status === 200) {
    return json === null
      ? { kind: "error", status: 200, json: null }
      : { kind: "ok", json };
  }
  return { kind: "error", status: result.status, json };
}

function failureToDenied(failure: BoundedFailure): AuthDenied {
  switch (failure) {
    case "timeout":
      return new AuthDenied("idp_unavailable", "timeout");
    case "network":
      return new AuthDenied("idp_unavailable", "network");
    default:
      // A redirect or an oversized body from the token endpoint is not an answer.
      return new AuthDenied("idp_error", "exchange_response_invalid");
  }
}

function errorToDenied(
  status: number,
  json: Record<string, unknown> | null,
): AuthDenied {
  const diagnostics = safeDiagnostics(json ?? {});
  if (status === 429) {
    return new AuthDenied("idp_unavailable", "rate_limited", diagnostics);
  }
  if (status >= 500) {
    return new AuthDenied("idp_unavailable", "server_error", diagnostics);
  }
  if (status === 200 || json === null) {
    return new AuthDenied(
      "idp_error",
      "exchange_response_invalid",
      diagnostics,
    );
  }
  switch (diagnostics.oauthError) {
    case "invalid_grant":
      // An expired, reused or mis-bound code (or a user Entra now refuses).
      return new AuthDenied(
        "login_expired",
        "exchange_invalid_grant",
        diagnostics,
      );
    case "invalid_client":
    case "unauthorized_client":
      // Our own credentials were refused: an expired or wrong client secret.
      return new AuthDenied(
        "auth_misconfigured",
        "exchange_client_rejected",
        diagnostics,
      );
    default:
      return new AuthDenied("idp_error", "exchange_rejected", diagnostics);
  }
}

/**
 * Redeem an authorization code (confidential client, PKCE).
 *
 * The access token Entra returns (it targets Microsoft Graph UserInfo) is
 * discarded unread. For the dashboard flow a refresh token is never requested
 * and never returned; for the MCP flow it is returned and *required*, because
 * a grant whose Entra account cannot be re-checked would never be offboarded.
 *
 * @throws {AuthDenied} `login_expired` (code expired/used), `auth_misconfigured`
 *   (client credentials refused), `idp_unavailable` (network/timeout/429/5xx),
 *   `idp_error` (anything else).
 */
export async function exchangeAuthorizationCode(
  config: AuthConfig,
  request: CodeExchangeRequest,
  options: EntraClientOptions = {},
): Promise<CodeExchangeResult> {
  if (
    request.code === "" ||
    request.code.length > MAX_CODE_CHARS ||
    request.codeVerifier === ""
  ) {
    throw new AuthDenied("state_invalid", "code_invalid");
  }
  const flow = request.flow ?? "dashboard";
  const response = await postToken(
    config,
    [
      ["client_id", config.clientId],
      ["client_secret", config.clientSecret],
      ["grant_type", "authorization_code"],
      ["code", request.code],
      [
        "redirect_uri",
        flow === "mcp" ? config.mcpRedirectUri : config.loginRedirectUri,
      ],
      ["code_verifier", request.codeVerifier],
      ["scope", flow === "mcp" ? MCP_UPSTREAM_SCOPE : DASHBOARD_SCOPE],
    ],
    options,
  );
  if (response.kind === "failed") {
    throw failureToDenied(response.failure);
  }
  if (response.kind === "error") {
    throw errorToDenied(response.status, response.json);
  }
  const idToken = response.json.id_token;
  if (typeof idToken !== "string" || idToken === "") {
    throw new AuthDenied("idp_error", "exchange_response_invalid");
  }
  if (flow === "mcp") {
    const refreshToken = response.json.refresh_token;
    if (
      typeof refreshToken !== "string" ||
      refreshToken === "" ||
      refreshToken.length > MAX_REFRESH_TOKEN_CHARS
    ) {
      throw new AuthDenied("idp_error", "exchange_response_invalid");
    }
    return { idToken, refreshToken };
  }
  return { idToken };
}

/* -------------------------------------------------------------------------- */
/* Refresh (MCP offboarding re-check)                                          */
/* -------------------------------------------------------------------------- */

/**
 * AADSTS codes that mean "this user/grant can no longer be refreshed":
 * 50057 account disabled, 50173 grant revoked/password changed,
 * 70043 refresh token expired (sign-in frequency), 700082 and 70008 refresh
 * token expired from inactivity, 50105 user not assigned to the application.
 */
export const REFRESH_INVALID_GRANT_CODES: ReadonlySet<number> = new Set([
  50057, 50173, 70043, 700082, 70008, 50105,
  // The user must sign in interactively again: MFA required (50072, 50074,
  // 50076, 50079), external security challenge (50158), password expired
  // (50055), session expired or revoked (50132, 50133), or Conditional Access
  // now blocks the sign-in (53003). A grant that can no longer refresh silently
  // must answer the MCP client with invalid_grant so it restarts authorisation
  // in a browser, where the user can complete the challenge; a 503 here would
  // make the client retry forever without ever prompting anyone.
  50072, 50074, 50076, 50079, 50158, 50055, 50132, 50133, 53003,
]);

/**
 * OAuth error names that are definite answers ("this grant cannot continue
 * without the user"), never an outage. Outages are 5xx, throttling or
 * `temporarily_unavailable`, which stay transient.
 */
const REFRESH_INVALID_GRANT_ERRORS: ReadonlySet<string> = new Set([
  "invalid_grant",
  "interaction_required",
  "login_required",
  "consent_required",
]);

export type RefreshTransientReason =
  | "network"
  | "timeout"
  | "rate_limited"
  | "server_error"
  /** Entra refused *our* credentials or request: a deployment problem, not the user's. */
  | "client_rejected"
  | "rejected"
  | "response_invalid";

export type RefreshResult =
  | {
      readonly status: "ok";
      readonly tokens: {
        /** Re-validate with {@link validateIdToken} (`nonce: null`) to refresh roles. */
        readonly idToken?: string;
        /** Entra rotates refresh tokens: store this one in place of the old. */
        readonly refreshToken?: string;
      };
    }
  | {
      /** Positive evidence the grant is dead. The only outcome that may revoke. */
      readonly status: "invalid_grant";
      readonly diagnostics: AuthDiagnostics;
    }
  | {
      /** Outage or deployment problem: refuse this refresh, revoke nothing. */
      readonly status: "transient";
      readonly reason: RefreshTransientReason;
      readonly diagnostics: AuthDiagnostics;
    };

/**
 * Use a stored refresh token and classify the answer.
 *
 * `invalid_grant` is returned only when Entra says so (`error=invalid_grant`,
 * `interaction_required`, `login_required`, `consent_required`, or one of
 * {@link REFRESH_INVALID_GRANT_CODES}) because that result revokes
 * the grant and every token under it. Everything else that is not a success,
 * including `invalid_client` from an expired client secret and every
 * unrecognised error, is `transient`: the refresh is refused, nothing is
 * revoked, and an outage can never log everyone out.
 */
export async function refreshWithEntra(
  config: AuthConfig,
  refreshToken: string,
  options: EntraClientOptions = {},
): Promise<RefreshResult> {
  if (refreshToken === "" || refreshToken.length > MAX_REFRESH_TOKEN_CHARS) {
    // Not something Entra could ever have issued: treat it as a dead grant.
    return { status: "invalid_grant", diagnostics: {} };
  }
  const response = await postToken(
    config,
    [
      ["client_id", config.clientId],
      ["client_secret", config.clientSecret],
      ["grant_type", "refresh_token"],
      ["refresh_token", refreshToken],
      ["scope", MCP_UPSTREAM_SCOPE],
    ],
    options,
  );
  if (response.kind === "failed") {
    const reason: RefreshTransientReason =
      response.failure === "timeout"
        ? "timeout"
        : response.failure === "network"
          ? "network"
          : "response_invalid";
    return { status: "transient", reason, diagnostics: {} };
  }
  if (response.kind === "ok") {
    const idToken = response.json.id_token;
    const next = response.json.refresh_token;
    return {
      status: "ok",
      tokens: {
        ...(typeof idToken === "string" && idToken !== "" ? { idToken } : {}),
        ...(typeof next === "string" &&
        next !== "" &&
        next.length <= MAX_REFRESH_TOKEN_CHARS
          ? { refreshToken: next }
          : {}),
      },
    };
  }

  const { status, json } = response;
  const diagnostics = safeDiagnostics(json ?? {});
  if (status === 429) {
    return { status: "transient", reason: "rate_limited", diagnostics };
  }
  if (status >= 500) {
    return { status: "transient", reason: "server_error", diagnostics };
  }
  if (json === null) {
    return { status: "transient", reason: "response_invalid", diagnostics };
  }
  if (
    (diagnostics.oauthError !== undefined &&
      REFRESH_INVALID_GRANT_ERRORS.has(diagnostics.oauthError)) ||
    (diagnostics.aadstsCodes ?? []).some((code) =>
      REFRESH_INVALID_GRANT_CODES.has(code),
    )
  ) {
    return { status: "invalid_grant", diagnostics };
  }
  const reason: RefreshTransientReason =
    diagnostics.oauthError === "invalid_client" ||
    diagnostics.oauthError === "unauthorized_client"
      ? "client_rejected"
      : "rejected";
  return { status: "transient", reason, diagnostics };
}

/* -------------------------------------------------------------------------- */
/* ID-token validation                                                         */
/* -------------------------------------------------------------------------- */

/**
 * The authenticated person, as far as authorisation is concerned: just the
 * identity key. Everything else is display-only and must never gate access.
 */
export interface Principal {
  /** `${tid}:${oid}`, lower-case. The one identity key. */
  readonly key: string;
  readonly tid: string;
  readonly oid: string;
  /** `preferred_username`: display and audit only. */
  readonly upn: string | null;
  /** `name`: display only. */
  readonly name: string | null;
  /** The `login_hint` claim: only ever passed back to Entra as a hint. */
  readonly loginHint: string | null;
  /** The assigned app roles (informational; groups are never read). */
  readonly roles: readonly string[];
}

export function principalKey(tid: string, oid: string): string {
  return `${tid.toLowerCase()}:${oid.toLowerCase()}`;
}

export interface ValidateIdTokenOptions {
  readonly config: AuthConfig;
  readonly jwks: JwksProvider;
  /**
   * The nonce of the login transaction. `null` is for a token obtained by
   * refresh (OIDC does not require the nonce there); it is a deliberate
   * argument, not an omission, so a forgotten nonce is a type error.
   */
  readonly nonce: string | null;
  /** Current time, epoch milliseconds. */
  readonly now: number;
}

function deny(
  code: AuthDeniedCode,
  reason: ConstructorParameters<typeof AuthDenied>[1],
): never {
  throw new AuthDenied(code, reason);
}

function guidEquals(value: unknown, expected: string): boolean {
  return (
    typeof value === "string" &&
    isGuid(value) &&
    value.toLowerCase() === expected
  );
}

function wellFormedRoles(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 256) {
    return null;
  }
  const roles: string[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "string" || entry === "" || entry.length > 256) {
      return null;
    }
    roles.push(entry);
  }
  return roles;
}

/**
 * Validate an Entra v2 ID token and derive the {@link Principal}.
 *
 * Rules run in DESIGN §3's order and the first failure wins:
 * signature (RS256, `kid` from the tenant JWKS) → `iss` → `tid` → `aud` →
 * `ver` → `exp`/`nbf`/`iat` (60 s skew) → `nonce` → `oid` (and `sub`) → `acct`
 * → `idp` → UPN domain filter (deny-only, `#EXT#` rejected) → required roles.
 *
 * Identity is `tid:oid`. `preferred_username`, `name`, `sub` and the rest are
 * display-only. Group claims (`groups`, `hasgroups`, `_claim_names`, an
 * overage payload) are never read, so they can authorise nothing.
 *
 * @throws {AuthDenied} with a stable `code` and `reason`; never a claim value.
 */
export async function validateIdToken(
  idToken: string,
  options: ValidateIdTokenOptions,
): Promise<Principal> {
  const { config, nonce, now } = options;
  const { payload } = await verifyJwt(idToken, options.jwks);

  if (payload.iss !== config.issuer) {
    deny("tenant_mismatch", "iss_mismatch");
  }
  if (!guidEquals(payload.tid, config.tenantId)) {
    deny("tenant_mismatch", "tid_mismatch");
  }
  // `aud` must be the client id as a string; an array is rejected on purpose.
  if (!guidEquals(payload.aud, config.clientId)) {
    deny("token_invalid", "aud_mismatch");
  }
  if (payload.ver !== "2.0") {
    deny("token_invalid", "ver_mismatch");
  }

  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    deny("token_invalid", "exp_missing");
  }
  if (now >= exp * 1000 + CLOCK_SKEW_MS) {
    deny("token_invalid", "token_expired");
  }
  const nbf = payload.nbf;
  if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
    deny("token_invalid", "nbf_missing");
  }
  if (now + CLOCK_SKEW_MS < nbf * 1000) {
    deny("token_invalid", "token_not_yet_valid");
  }
  const iat = payload.iat;
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    deny("token_invalid", "iat_missing");
  }
  if (now + CLOCK_SKEW_MS < iat * 1000) {
    deny("token_invalid", "iat_in_future");
  }

  if (nonce !== null) {
    if (typeof payload.nonce !== "string" || payload.nonce === "") {
      deny("token_invalid", "nonce_missing");
    }
    if (!timingSafeEqualText(payload.nonce, nonce)) {
      deny("token_invalid", "nonce_mismatch");
    }
  }

  const oid = payload.oid;
  if (typeof oid !== "string" || !isGuid(oid)) {
    deny("token_invalid", "oid_invalid");
  }
  if (typeof payload.sub !== "string" || payload.sub === "") {
    deny("token_invalid", "sub_missing");
  }

  // Member-only. A present `acct` is always enforced; an absent one is a
  // misconfigured app registration unless the operator relaxed the rule.
  if (!("acct" in payload)) {
    if (config.requireAcct) {
      deny("auth_misconfigured", "acct_missing");
    }
  } else if (payload.acct !== 0) {
    deny("not_a_member", "acct_not_member");
  }
  if ("idp" in payload && payload.idp !== payload.iss) {
    deny("not_a_member", "idp_mismatch");
  }

  // Deny-only domain filter on the display name. Never grants, never a key.
  const username = payload.preferred_username;
  if (typeof username !== "string" || username === "") {
    deny("domain_not_allowed", "username_missing");
  }
  const lowered = username.toLowerCase();
  if (lowered.includes("#ext#")) {
    deny("not_a_member", "username_ext");
  }
  const at = lowered.indexOf("@");
  const domain =
    at > 0 && at === lowered.lastIndexOf("@") ? lowered.slice(at + 1) : null;
  if (domain === null || !config.allowedUpnDomains.includes(domain)) {
    deny("domain_not_allowed", "domain_not_allowed");
  }

  const roles = wellFormedRoles(payload.roles);
  if (config.requiredRoles.length > 0) {
    if (!roles?.some((role) => config.requiredRoles.includes(role))) {
      deny("role_required", "roles_missing");
    }
  }

  const tid = config.tenantId;
  const normalisedOid = oid.toLowerCase();
  return {
    key: principalKey(tid, normalisedOid),
    tid,
    oid: normalisedOid,
    upn: cleanDisplay(username),
    name: cleanDisplay(payload.name),
    loginHint: isLoginHint(payload.login_hint) ? payload.login_hint : null,
    roles: roles ?? [],
  };
}
