// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The library's `tokenExchangeCallback`: where a grant becomes accountable to
 * this deployment (DESIGN §3, §9).
 *
 * **`authorization_code`.** The library hands the callback the grant id (it is
 * on no other handler's context). The callback registers the grant with the
 * Workspace Durable Object (`GrantRpc.registerGrant`, which also admits an
 * MCP-only principal and enforces the per-principal cap and the kill switch).
 * A refused registration aborts the exchange with `invalid_grant`, which also
 * revokes the grant. A registration that *fails* (the Durable Object is
 * unreachable) is `temporarily_unavailable`: the code has not been consumed,
 * so the client retries it. The access token receives props without any
 * credential; Entra's refresh token stays in the grant's props only.
 *
 * **`refresh_token`.** Every refresh re-checks the human:
 *
 * 1. the grant is still inside its **30-day absolute age** (measured from the
 *    consent time kept in the encrypted props, never slid by refreshes) and the
 *    Durable Object still holds it as active (the kill switch);
 * 2. Entra's own refresh token is redeemed. `invalid_grant` (and the other
 *    definite answers `refreshWithEntra` classifies, MFA or Conditional Access
 *    now required included) **revokes** the grant; an outage, throttling, a 5xx,
 *    an `invalid_client` from an expired client secret or a response without an
 *    ID token is `temporarily_unavailable` (503) and **revokes nothing**, so an
 *    outage can never sign everyone out;
 * 3. the fresh ID token is re-validated with `nonce: null`, i.e. with the same
 *    membership rules as the dashboard (tenant pin, member account, UPN domain
 *    deny-filter, optional roles). A *membership* denial revokes; any other
 *    failure (including a missing `acct` claim, a deployment problem) is
 *    transient;
 * 4. the refreshed identity must be the grant's identity (`oid` and `tid`);
 * 5. Entra's rotated refresh token replaces the stored one.
 *
 * Every revocation calls `GrantRpc.removeGrant` first and then throws
 * `OAuthError("invalid_grant")`, which makes the library revoke the grant and
 * all its tokens. A grant gone from the index is dead at the `/mcp` handler
 * even if the library's revocation failed.
 */

import {
  GrantType,
  OAuthError,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import type { AuthConfig } from "../auth/config.js";
import { defaultClock, type Clock } from "../auth/encoding.js";
import {
  principalKey,
  refreshWithEntra,
  validateIdToken,
} from "../auth/entra.js";
import { AuthDenied, type AuthDeniedCode } from "../auth/errors.js";
import type { FetchLike } from "../auth/http.js";
import type { JwksProvider } from "../auth/jwt.js";
import { normalizeHqScopes } from "../../mcp/scopes.js";
import { GRANT_MAX_AGE_SECONDS } from "./config.js";
import { emitEvent, type McpOAuthEventSink } from "./events.js";
import {
  accessTokenPropsOf,
  parseGrantProps,
  type GrantProps,
} from "./props.js";
import type { McpEnv, WorkspaceResolver } from "./types.js";

/** A grant must be exchanged within this of the consent (the code's own TTL is 10 minutes). */
const CODE_EXCHANGE_MAX_AGE_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 60_000;
const RETRY_AFTER_SECONDS = "30";

/** Denials that are positive evidence the account no longer qualifies. */
const MEMBERSHIP_DENIALS: ReadonlySet<AuthDeniedCode> = new Set([
  "not_a_member",
  "domain_not_allowed",
  "tenant_mismatch",
  "role_required",
]);

export interface TokenExchangeDependencies {
  readonly auth: AuthConfig;
  readonly jwks: JwksProvider;
  readonly workspace: WorkspaceResolver;
  readonly fetch?: FetchLike;
  readonly now?: Clock;
  readonly onEvent?: McpOAuthEventSink;
}

export type TokenExchangeCallback = (
  options: TokenExchangeCallbackOptions<McpEnv>,
) => Promise<TokenExchangeCallbackResult | undefined>;

function invalidGrant(): OAuthError {
  return new OAuthError("invalid_grant", {
    description: "This authorization is no longer valid. Authorize again.",
    internal: { category: "novamira-hq", reason: "grant_not_valid" },
  });
}

function unavailable(reason: string): OAuthError {
  return new OAuthError("temporarily_unavailable", {
    description: "Authorization is temporarily unavailable. Try again shortly.",
    statusCode: 503,
    headers: { "Retry-After": RETRY_AFTER_SECONDS },
    internal: { category: "novamira-hq", reason },
  });
}

export function createTokenExchangeCallback(
  deps: TokenExchangeDependencies,
): TokenExchangeCallback {
  const clock = deps.now ?? defaultClock;

  /** Remove the grant from the index, then make the library revoke it. */
  async function revoke(
    env: McpEnv,
    grantId: string,
    cause: string,
  ): Promise<never> {
    try {
      await deps.workspace(env).removeGrant(grantId);
    } catch (error) {
      emitEvent(deps.onEvent, {
        type: "grant_index_cleanup_failed",
        grantId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
    emitEvent(deps.onEvent, { type: "grant_revoked", grantId, cause });
    throw invalidGrant();
  }

  async function onAuthorizationCode(
    options: TokenExchangeCallbackOptions<McpEnv>,
  ): Promise<TokenExchangeCallbackResult> {
    const { env, grantId } = options;
    const props = parseGrantProps(options.props);
    const scopes = normalizeHqScopes(options.scope);
    const now = clock();
    if (props === null) {
      return revoke(env, grantId, "grant_props_invalid");
    }
    if (
      props.oid !== options.userId ||
      scopes.length === 0 ||
      props.authorizedAt > now + CLOCK_SKEW_MS ||
      now - props.authorizedAt > CODE_EXCHANGE_MAX_AGE_MS
    ) {
      return revoke(env, grantId, "grant_props_invalid");
    }
    let registration;
    try {
      registration = await deps.workspace(env).registerGrant({
        identity: {
          tid: props.tid,
          oid: props.oid,
          ...(props.upn === undefined ? {} : { upn: props.upn }),
          ...(props.name === undefined ? {} : { name: props.name }),
        },
        grantId,
        clientId: options.clientId,
        scopes,
        // The consent time, not the exchange time: a principal disabled between
        // the two must find this grant already dead.
        createdAt: props.authorizedAt,
        expiresAt: props.authorizedAt + GRANT_MAX_AGE_SECONDS * 1000,
      });
    } catch {
      // Nothing was consumed: the client may retry the same code.
      throw unavailable("grant_registration_unavailable");
    }
    if (!registration.ok) {
      emitEvent(deps.onEvent, {
        type: "grant_registration_refused",
        grantId,
        reason: registration.reason,
      });
      throw invalidGrant();
    }
    emitEvent(deps.onEvent, {
      type: "grant_registered",
      grantId,
      clientId: options.clientId,
    });
    const grantProps: GrantProps = { ...props, grantId };
    return {
      // The grant keeps Entra's refresh token; the access token never does.
      newProps: grantProps,
      accessTokenProps: accessTokenPropsOf(props, grantId),
    };
  }

  async function onRefresh(
    options: TokenExchangeCallbackOptions<McpEnv>,
  ): Promise<TokenExchangeCallbackResult> {
    const { env, grantId } = options;
    const props = parseGrantProps(options.props);
    if (props === null) {
      return revoke(env, grantId, "grant_props_invalid");
    }
    if (props.oid !== options.userId || props.grantId !== grantId) {
      return revoke(env, grantId, "grant_props_invalid");
    }
    if (clock() - props.authorizedAt >= GRANT_MAX_AGE_SECONDS * 1000) {
      return revoke(env, grantId, "grant_expired");
    }

    let active: boolean;
    try {
      active = await deps.workspace(env).isGrantActive({
        grantId,
        principalKey: principalKey(props.tid, props.oid),
      });
    } catch {
      throw unavailable("grant_check_unavailable");
    }
    if (!active) {
      return revoke(env, grantId, "grant_inactive");
    }

    const refreshed = await refreshWithEntra(
      deps.auth,
      props.entraRefreshToken,
      deps.fetch === undefined ? {} : { fetch: deps.fetch },
    );
    if (refreshed.status === "invalid_grant") {
      return revoke(env, grantId, "entra_invalid_grant");
    }
    if (refreshed.status === "transient") {
      emitEvent(deps.onEvent, {
        type: "refresh_unavailable",
        grantId,
        cause: refreshed.reason,
      });
      throw unavailable(`entra_${refreshed.reason}`);
    }
    const { idToken, refreshToken } = refreshed.tokens;
    if (idToken === undefined) {
      emitEvent(deps.onEvent, {
        type: "refresh_unavailable",
        grantId,
        cause: "no_id_token",
      });
      throw unavailable("entra_no_id_token");
    }

    let principal;
    try {
      principal = await validateIdToken(idToken, {
        config: deps.auth,
        jwks: deps.jwks,
        nonce: null,
        now: clock(),
      });
    } catch (error) {
      if (error instanceof AuthDenied && MEMBERSHIP_DENIALS.has(error.code)) {
        return revoke(env, grantId, `membership:${error.code}`);
      }
      emitEvent(deps.onEvent, {
        type: "refresh_unavailable",
        grantId,
        cause: error instanceof AuthDenied ? error.code : "validation_error",
      });
      throw unavailable("id_token_unverifiable");
    }
    if (principal.oid !== props.oid || principal.tid !== props.tid) {
      return revoke(env, grantId, "identity_changed");
    }

    const next: GrantProps = {
      ...props,
      ...(principal.upn === null ? {} : { upn: principal.upn }),
      ...(principal.name === null ? {} : { name: principal.name }),
      // Entra rotates refresh tokens; keep the old one only if it did not.
      entraRefreshToken: refreshToken ?? props.entraRefreshToken,
    };
    emitEvent(deps.onEvent, { type: "refresh_ok", grantId });
    return {
      newProps: next,
      accessTokenProps: accessTokenPropsOf(next, grantId),
    };
  }

  return async (options) => {
    switch (options.grantType) {
      case GrantType.AUTHORIZATION_CODE:
        return onAuthorizationCode(options);
      case GrantType.REFRESH_TOKEN:
        return onRefresh(options);
      default:
        // Token exchange (RFC 8693) and ID-JAG are not enabled; refuse
        // anything that reaches here rather than issue a token unreviewed.
        throw invalidGrant();
    }
  };
}
