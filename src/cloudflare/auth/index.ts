// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The public surface of the Entra auth module (DESIGN §3). */

export {
  ENTRA_AUTHORITY,
  LOGIN_CALLBACK_PATH,
  MCP_UPSTREAM_CALLBACK_PATH,
  SIGNED_OUT_PATH,
  parseAuthConfig,
  type AuthConfig,
  type AuthEnv,
} from "./config.js";
export { LOGIN_COOKIE, SESSION_COOKIE } from "./cookies.js";
export {
  AuthConfigError,
  AuthDenied,
  type AuthDeniedCode,
  type AuthDeniedReason,
  type AuthDiagnostics,
} from "./errors.js";
export {
  buildAuthorizeUrl,
  buildEndSessionUrl,
  buildMcpUpstreamAuthorizeUrl,
  exchangeAuthorizationCode,
  principalKey,
  refreshWithEntra,
  validateIdToken,
  type CodeExchangeResult,
  type Principal,
  type RefreshResult,
} from "./entra.js";
export type { FetchLike } from "./http.js";
export {
  createJwksCache,
  verifyJwt,
  type JwksCache,
  type JwksProvider,
} from "./jwt.js";
export { codeChallengeS256, newCodeVerifier } from "./pkce.js";
export { errorPage, signedOutPage } from "./pages.js";
export {
  beginLogin,
  completeLogin,
  logout,
  type AuthEvent,
  type AuthRouteDeps,
  type CreatedSession,
  type SessionContext,
} from "./routes.js";
export { parseReturnTo, safeReturnTo } from "./seal.js";
export {
  CSRF_HEADER,
  actorHeaders,
  csrfTokenFor,
  headersForActor,
  isSessionId,
  newSessionId,
  sessionIdDigest,
  stripInternalHeaders,
  verifyActorHeaders,
  verifyCsrf,
  type Actor,
} from "./session.js";
