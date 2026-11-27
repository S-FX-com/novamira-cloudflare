// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Framework-free handlers for the sign-in routes (DESIGN §3):
 * `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout` and the
 * signed-out/error pages. Each takes a `Request` and returns a `Response`; the
 * Worker routes to them after the Host/Origin guards, and supplies everything
 * stateful (the Durable Object session store) through {@link AuthRouteDeps}.
 *
 * The handlers keep no state of their own. The login transaction lives in a
 * sealed cookie, the session is created and destroyed by the caller, and the
 * only cache is the injected JWKS provider.
 */

import { SIGNED_OUT_PATH, type AuthConfig } from "./config.js";
import {
  LOGIN_COOKIE,
  SESSION_COOKIE,
  clearCookie,
  readCookie,
  setCookie,
} from "./cookies.js";
import {
  defaultClock,
  defaultRandomBytes,
  randomToken,
  timingSafeEqualText,
  type Clock,
  type RandomBytes,
} from "./encoding.js";
import {
  buildAuthorizeUrl,
  buildEndSessionUrl,
  exchangeAuthorizationCode,
  isLoginHint,
  validateIdToken,
  type Principal,
} from "./entra.js";
import { AuthDenied, type AuthDiagnostics } from "./errors.js";
import type { FetchLike } from "./http.js";
import type { JwksProvider } from "./jwt.js";
import { SECURITY_HEADERS } from "../http/guards.js";
import { errorPage, signedOutPage } from "./pages.js";
import { codeChallengeS256, newCodeVerifier } from "./pkce.js";
import {
  LOGIN_TRANSACTION_TTL_MS,
  openLoginTransaction,
  safeReturnTo,
  sealLoginTransaction,
  type LoginTransaction,
} from "./seal.js";
import {
  CSRF_HEADER,
  isSessionId,
  sessionClearCookie,
  sessionIdFromCookieHeader,
  sessionSetCookie,
  verifyCsrf,
} from "./session.js";

export { errorPage, signedOutPage };

/** What the caller must tell `createSession` about this sign-in. */
export interface SessionContext {
  /** This sign-in was a `prompt=none` re-validation of an existing session. */
  readonly silent: boolean;
  /**
   * The verified session id from the request's cookie, if any. For a silent
   * re-validation the store must keep the *same* session (same `sid`, same
   * absolute expiry) when `principal.key` matches it, and must otherwise
   * retire it and issue a new one. An interactive sign-in always gets a new id.
   */
  readonly previousSid: string | null;
}

export interface CreatedSession {
  /** A {@link isSessionId} value. */
  readonly sid: string;
  /** Epoch ms: the session's absolute expiry. */
  readonly expiresAt: number;
}

export interface DestroyedSession {
  /** The principal's `login_hint` claim, passed on as `logout_hint` when known. */
  readonly loginHint?: string | null;
}

/** Structured, secret-free audit/observability events (no `console` in `src/`). */
export type AuthEvent =
  | { readonly type: "login_started"; readonly silent: boolean }
  | {
      readonly type: "login_succeeded";
      readonly principalKey: string;
      readonly silent: boolean;
    }
  | {
      readonly type: "login_denied";
      readonly code: string;
      readonly reason: string;
      readonly diagnostics: AuthDiagnostics;
      /** Set only for an unexpected (non-`AuthDenied`) failure: the error's class name. */
      readonly errorName?: string;
    }
  | {
      readonly type: "silent_reauth_ended";
      /** An OAuth `error` literal from Entra, or the `AuthDenied` code. */
      readonly cause: string;
    }
  | { readonly type: "logout"; readonly hadSession: boolean }
  | { readonly type: "session_destroy_failed"; readonly errorName: string };

export interface AuthRouteDeps {
  readonly config: AuthConfig;
  /** One long-lived cache per isolate: see `createJwksCache`. */
  readonly jwks: JwksProvider;
  /** Create (or, for a silent re-validation, extend) the session. */
  readonly createSession: (
    principal: Principal,
    context: SessionContext,
  ) => Promise<CreatedSession>;
  /** End a session. May report the principal's login hint. */
  readonly destroySession: (
    sid: string,
  ) => Promise<DestroyedSession | undefined>;
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly random?: RandomBytes;
  readonly onEvent?: (event: AuthEvent) => void;
}

function emit(deps: AuthRouteDeps, event: AuthEvent): void {
  try {
    deps.onEvent?.(event);
  } catch {
    // Observability must never break authentication.
  }
}

function newHeaders(): Headers {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Cache-Control", "no-store");
  return headers;
}

function redirect(
  status: 302 | 303,
  location: string,
  cookies: readonly string[],
): Response {
  const headers = newHeaders();
  headers.set("Location", location);
  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(null, { status, headers });
}

function methodNotAllowed(allow: "GET" | "POST"): Response {
  const headers = newHeaders();
  headers.set("Allow", allow);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response("Method not allowed.", { status: 405, headers });
}

function toDenied(error: unknown): AuthDenied {
  return error instanceof AuthDenied
    ? error
    : new AuthDenied("internal_error", "internal");
}

function reportDenied(
  deps: AuthRouteDeps,
  denied: AuthDenied,
  error: unknown,
): void {
  emit(deps, {
    type: "login_denied",
    code: denied.code,
    reason: denied.reason,
    diagnostics: denied.diagnostics,
    ...(error instanceof AuthDenied
      ? {}
      : { errorName: error instanceof Error ? error.name : "unknown" }),
  });
}

/* -------------------------------------------------------------------------- */
/* GET /auth/login                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Start a sign-in: seal the transaction into `__Host-hq_login` and redirect to
 * Entra. Query parameters: `returnTo` (validated same-origin path, default
 * `/`), `silent=1` (`prompt=none`), `login_hint` (an Entra hint, ignored unless
 * well-formed).
 */
export async function beginLogin(
  request: Request,
  deps: AuthRouteDeps,
): Promise<Response> {
  if (request.method !== "GET") {
    return methodNotAllowed("GET");
  }
  try {
    const { config } = deps;
    const now = (deps.now ?? defaultClock)();
    const random = deps.random ?? defaultRandomBytes;
    const query = new URL(request.url).searchParams;

    const silent = query.get("silent") === "1";
    const hint = query.get("login_hint");
    const loginHint = isLoginHint(hint) ? hint : undefined;

    const verifier = newCodeVerifier(random);
    const transaction: LoginTransaction = {
      state: randomToken(random, 32),
      verifier,
      nonce: randomToken(random, 32),
      returnTo: safeReturnTo(query.get("returnTo")),
      silent,
      expiresAt: now + LOGIN_TRANSACTION_TTL_MS,
    };
    const sealed = await sealLoginTransaction(
      config.sessionKey,
      transaction,
      random,
    );
    const location = buildAuthorizeUrl(config, {
      state: transaction.state,
      nonce: transaction.nonce,
      codeChallenge: await codeChallengeS256(verifier),
      silent,
      ...(loginHint === undefined ? {} : { loginHint }),
    });
    emit(deps, { type: "login_started", silent });
    return redirect(302, location, [
      setCookie(
        LOGIN_COOKIE,
        sealed,
        Math.floor(LOGIN_TRANSACTION_TTL_MS / 1000),
      ),
    ]);
  } catch (error) {
    const denied = toDenied(error);
    reportDenied(deps, denied, error);
    return errorPage(denied);
  }
}

/* -------------------------------------------------------------------------- */
/* GET /auth/callback                                                          */
/* -------------------------------------------------------------------------- */

/** Entra error literals that mean "no silent session": the re-validation failed. */
const SILENT_FAILURES: ReadonlySet<string> = new Set([
  "login_required",
  "interaction_required",
  "consent_required",
  "account_selection_required",
]);

const OAUTH_ERROR_PATTERN = /^[a-z][a-z0-9_]{0,63}$/u;

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/**
 * Finish a sign-in.
 *
 * Order matters: the login cookie is authenticated and opened first; `state`
 * must equal the cookie's; an `error` parameter is handled before any `code`
 * is looked at; and *every* response this handler returns, success or failure,
 * clears the login cookie, so a transaction can never be replayed from the same
 * browser, including when the token call fails or throws.
 */
export async function completeLogin(
  request: Request,
  deps: AuthRouteDeps,
): Promise<Response> {
  if (request.method !== "GET") {
    return methodNotAllowed("GET");
  }
  const clearLogin = clearCookie(LOGIN_COOKIE);
  // Set once the (authentic) login transaction is open: a silent re-validation
  // that is *denied* must end the session it was meant to extend.
  let silentRevalidation = false;
  try {
    const { config } = deps;
    const clock = deps.now ?? defaultClock;
    const params = new URL(request.url).searchParams;
    const cookieHeader = request.headers.get("cookie");

    const sealed = readCookie(cookieHeader, LOGIN_COOKIE);
    if (sealed === null) {
      throw new AuthDenied("login_expired", "login_cookie_missing");
    }
    const transaction = await openLoginTransaction(
      config.sessionKey,
      sealed,
      clock(),
    );
    silentRevalidation = transaction.silent;
    const state = single(params, "state");
    if (state === null) {
      throw new AuthDenied("state_invalid", "state_missing");
    }
    if (!timingSafeEqualText(state, transaction.state)) {
      throw new AuthDenied("state_invalid", "state_mismatch");
    }

    const idpError = params.getAll("error");
    if (idpError.length > 0) {
      return await handleIdpError(
        deps,
        transaction,
        idpError.length === 1 ? (idpError[0] ?? "") : "",
        cookieHeader,
        clearLogin,
      );
    }

    const code = single(params, "code");
    if (code === null) {
      throw new AuthDenied("state_invalid", "code_missing");
    }

    // The code is single-use at Entra; the cookie is cleared on this response
    // whatever happens next, so this browser cannot replay the transaction.
    const { idToken } = await exchangeAuthorizationCode(
      config,
      { code, codeVerifier: transaction.verifier, flow: "dashboard" },
      deps.fetch === undefined ? {} : { fetch: deps.fetch },
    );
    const principal = await validateIdToken(idToken, {
      config,
      jwks: deps.jwks,
      nonce: transaction.nonce,
      now: clock(),
    });

    const previousSid = await sessionIdFromCookieHeader(
      cookieHeader,
      config.sessionKey,
    );
    const created = await deps.createSession(principal, {
      silent: transaction.silent,
      previousSid,
    });
    const issuedAt = clock();
    if (!isSessionId(created.sid) || !(created.expiresAt > issuedAt)) {
      throw new AuthDenied("internal_error", "internal");
    }
    emit(deps, {
      type: "login_succeeded",
      principalKey: principal.key,
      silent: transaction.silent,
    });
    return redirect(303, `${config.origin}${transaction.returnTo}`, [
      await sessionSetCookie(
        created.sid,
        created.expiresAt,
        issuedAt,
        config.sessionKey,
      ),
      clearLogin,
    ]);
  } catch (error) {
    const denied = toDenied(error);
    reportDenied(deps, denied, error);
    const cookies = [clearLogin];
    if (silentRevalidation && ENDS_SILENT_SESSION.has(denied.code)) {
      // Positive evidence the account no longer qualifies (role removed, turned
      // into a guest, wrong tenant): the session ends now. An outage or an
      // unverifiable response (idp_unavailable, token_invalid, ...) does not.
      await endPreviousSession(
        deps,
        request.headers.get("cookie"),
        denied.code,
      );
      cookies.push(sessionClearCookie());
    }
    return errorPage(denied, { setCookies: cookies });
  }
}

/** Denials that are positive evidence a still-open session must end. */
const ENDS_SILENT_SESSION: ReadonlySet<string> = new Set([
  "not_a_member",
  "domain_not_allowed",
  "tenant_mismatch",
  "role_required",
]);

/**
 * End the session named by the request's (verified) cookie, if any. A store
 * failure is reported but never blocks the response: the store refuses a stale
 * session until it is re-validated anyway.
 */
async function endPreviousSession(
  deps: AuthRouteDeps,
  cookieHeader: string | null,
  cause: string,
): Promise<void> {
  const previousSid = await sessionIdFromCookieHeader(
    cookieHeader,
    deps.config.sessionKey,
  );
  if (previousSid !== null) {
    try {
      await deps.destroySession(previousSid);
    } catch (error) {
      emit(deps, {
        type: "session_destroy_failed",
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
  emit(deps, { type: "silent_reauth_ended", cause });
}

async function handleIdpError(
  deps: AuthRouteDeps,
  transaction: LoginTransaction,
  rawError: string,
  cookieHeader: string | null,
  clearLogin: string,
): Promise<Response> {
  // Entra's `error_description` is free text (it can quote user input) and is
  // never read, stored or rendered; only the OAuth `error` literal is used.
  const oauthError = OAUTH_ERROR_PATTERN.test(rawError) ? rawError : "";
  const diagnostics: AuthDiagnostics = oauthError === "" ? {} : { oauthError };

  if (transaction.silent && SILENT_FAILURES.has(oauthError)) {
    // The silent re-validation found no usable Entra session (signed out,
    // disabled, unassigned): end the session and fall back to an interactive
    // sign-in, which shows Entra's own page if the account is no longer allowed.
    await endPreviousSession(deps, cookieHeader, oauthError);
    return redirect(
      303,
      `${deps.config.origin}/auth/login?returnTo=${encodeURIComponent(transaction.returnTo)}`,
      [sessionClearCookie(), clearLogin],
    );
  }

  if (
    oauthError === "temporarily_unavailable" ||
    oauthError === "server_error"
  ) {
    throw new AuthDenied(
      "idp_unavailable",
      "idp_unavailable_reported",
      diagnostics,
    );
  }
  throw new AuthDenied("idp_error", "idp_error_reported", diagnostics);
}

/* -------------------------------------------------------------------------- */
/* POST /auth/logout                                                           */
/* -------------------------------------------------------------------------- */

const MAX_FORM_BYTES = 4096;

async function csrfFromRequest(request: Request): Promise<string | null> {
  const header = request.headers.get(CSRF_HEADER);
  if (header !== null) {
    return header;
  }
  // A plain HTML form cannot set a header: accept a `csrf` field for this one
  // route. The token is secret and per-session, so an attacker cannot forge it
  // from another origin either way.
  const type = request.headers.get("content-type") ?? "";
  if (
    !type.toLowerCase().startsWith("application/x-www-form-urlencoded") ||
    request.body === null
  ) {
    return null;
  }
  const reader = request.body.getReader();
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > MAX_FORM_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  return new URLSearchParams(chunks.join("")).get("csrf");
}

/**
 * End the session and sign out of Entra. `POST` only. When a valid session
 * cookie is present the request must carry that session's CSRF token (header
 * `X-Novamira-Dashboard-Token`, or a `csrf` form field); a wrong token is a 403
 * and the session is left alone. Without a session there is nothing to end, so
 * the browser is sent to the local signed-out page and *not* on to Entra: a
 * forged request must not be able to sign someone out of Microsoft.
 */
export async function logout(
  request: Request,
  deps: AuthRouteDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return methodNotAllowed("POST");
  }
  const { config } = deps;
  const clearSession = sessionClearCookie();
  try {
    const sid = await sessionIdFromCookieHeader(
      request.headers.get("cookie"),
      config.sessionKey,
    );
    if (sid === null) {
      emit(deps, { type: "logout", hadSession: false });
      return redirect(303, config.postLogoutRedirectUri, [clearSession]);
    }
    if (
      !(await verifyCsrf(
        await csrfFromRequest(request),
        sid,
        config.sessionKey,
      ))
    ) {
      throw new AuthDenied("csrf_invalid", "csrf_mismatch");
    }
    let destroyed: DestroyedSession | undefined;
    try {
      destroyed = await deps.destroySession(sid);
    } catch (error) {
      emit(deps, {
        type: "session_destroy_failed",
        errorName: error instanceof Error ? error.name : "unknown",
      });
      throw new AuthDenied("internal_error", "internal");
    }
    emit(deps, { type: "logout", hadSession: true });
    return redirect(
      303,
      buildEndSessionUrl(config, { logoutHint: destroyed?.loginHint ?? null }),
      [clearSession],
    );
  } catch (error) {
    const denied = toDenied(error);
    reportDenied(deps, denied, error);
    // A CSRF failure leaves the session (and its cookie) untouched; any other
    // failure still clears the browser's cookie.
    return errorPage(denied, {
      setCookies: denied.code === "csrf_invalid" ? [] : [clearSession],
    });
  }
}

/** Where the Entra sign-out redirect lands (registered as a redirect URI). */
export const SIGNED_OUT_ROUTE = SIGNED_OUT_PATH;

export { SESSION_COOKIE, LOGIN_COOKIE };
