// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The contract between the thin Worker and the Workspace Durable Object, and
 * between the Durable Object and the two request handlers it hosts. **Types
 * only.**
 *
 * Topology (DESIGN §2): the Worker is stateless. It applies the request guards,
 * runs the Entra sign-in routes, checks the session cookie's MAC, and forwards
 * everything else to the one Workspace Durable Object with a signed actor
 * (`headersForActor` from `src/cloudflare/auth`). The Durable Object is the
 * "process": it verifies the actor headers, resolves the session, and runs the
 * dashboard app or the MCP handler against the SQLite-backed stores.
 *
 * Two ways in, and nothing else:
 *
 * 1. `stub.fetch(request)` — dashboard and MCP traffic. The request carries the
 *    `x-hq-actor*` headers. The Durable Object verifies them (60 s freshness)
 *    before it trusts anything about the caller, and answers `401` for a
 *    missing, stale or forged actor.
 * 2. RPC methods ({@link SessionRpc}, {@link GrantRpc}) — session and grant
 *    bookkeeping the Worker cannot do itself. Every argument is plain data.
 *
 * Neither handler below ever sees a cookie, an `Authorization` header or a
 * client-supplied `x-hq-*` header: the Worker strips them (`stripInternalHeaders`).
 */

import type { Actor } from "./actor.js";

/* -------------------------------------------------------------------------- */
/* Sessions (dashboard)                                                        */
/* -------------------------------------------------------------------------- */

export interface SessionIdentity {
  readonly tid: string;
  readonly oid: string;
  /** Display only. */
  readonly upn?: string;
  /** Display only. */
  readonly name?: string;
  /** Entra `login_hint` claim, kept for `prompt=none` re-validation and sign-out. */
  readonly loginHint?: string;
  readonly roles?: readonly string[];
}

export type CreateSessionResult =
  | { readonly ok: true; readonly sid: string; readonly expiresAt: number }
  | { readonly ok: false; readonly reason: "principal_disabled" };

export interface SessionRpc {
  /**
   * Create a session for an identity the Worker has just validated against
   * Entra. `sid` is the Worker-generated 256-bit id (`newSessionId`); only its
   * digest is stored. For `silent: true` with a `previousSid` that resolves to a
   * live session of the SAME principal, extend `validated_at` and return the
   * same `sid` with the ORIGINAL absolute expiry (the 10 h cap must not reset).
   * Otherwise retire `previousSid` and issue the new one. An interactive
   * sign-in always gets a new session.
   */
  createSession(input: {
    readonly sid: string;
    readonly identity: SessionIdentity;
    readonly silent: boolean;
    readonly previousSid?: string;
  }): Promise<CreateSessionResult>;

  /** Revoke a session. Returns the stored `loginHint` for the Entra sign-out hint. */
  destroySession(
    sid: string,
  ): Promise<{ readonly loginHint?: string } | undefined>;
}

/* -------------------------------------------------------------------------- */
/* Grants and the admin kill switch (MCP)                                      */
/* -------------------------------------------------------------------------- */

export interface GrantRegistration {
  readonly identity: {
    readonly tid: string;
    readonly oid: string;
    readonly upn?: string;
    readonly name?: string;
  };
  readonly grantId: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  /** Milliseconds since the Unix epoch (convert the OAuth library's seconds). */
  readonly createdAt: number;
  readonly expiresAt?: number;
}

export type RegisterGrantResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        "principal_disabled" | "too_many_grants" | "grant_id_conflict";
    };

export interface KillPrincipalReport {
  readonly principalKey: string;
  readonly sessionsRevoked: number;
  readonly confirmationsDeleted: number;
  readonly queuedJobsFailed: number;
  /**
   * Running jobs of this principal whose runner was told to stop (the engine's
   * `cancelJobsFor`); each settles itself, nothing is re-sent.
   */
  readonly runningJobsCancelled?: number;
  /** The caller revokes each of these in the OAuth library, then calls `removeGrant`. */
  readonly grantIds: readonly string[];
}

export interface GrantRpc {
  /** Records the grant and admits the principal (MCP-only users included). */
  registerGrant(input: GrantRegistration): Promise<RegisterGrantResult>;
  /** After each OAuth-library revocation. Idempotent. */
  removeGrant(grantId: string): Promise<void>;
  /**
   * Strongly consistent liveness check for one grant: the grant is in the index
   * AND `PrincipalStore.isActive(principalKey, grant.createdAt)`. Fail closed.
   */
  isGrantActive(input: {
    readonly grantId: string;
    readonly principalKey: string;
  }): Promise<boolean>;
  /** Disable first, then cut sessions, confirmations and queued jobs. */
  killPrincipal(input: {
    readonly principalKey: string;
    readonly by: Actor | "system";
    readonly reason?: string;
  }): Promise<KillPrincipalReport>;
  /** Re-admits the principal. Old sessions and grants stay dead. */
  enablePrincipal(input: {
    readonly principalKey: string;
    readonly by: Actor | "system";
  }): Promise<void>;
}

/** What the Worker holds a stub of. */
export interface WorkspaceRpc extends SessionRpc, GrantRpc {}

/* -------------------------------------------------------------------------- */
/* The two handlers the Durable Object hosts                                   */
/* -------------------------------------------------------------------------- */

export interface DashboardRequestContext {
  /** Verified by the Durable Object from the signed `x-hq-actor*` headers. */
  readonly actor: Actor;
  /**
   * The request's CSRF token: `csrfTokenFor(sid, SESSION_SIGNING_KEY)`. Rendered
   * into the root `data-signals` of every page and compared (constant time)
   * against the `X-Novamira-Dashboard-Token` header on every `auth: "token"`
   * route. There is no per-process token any more.
   */
  readonly csrfToken: string;
  /** Aborts when the client disconnects (SSE and any other long handler). */
  readonly signal: AbortSignal;
}

/** Implemented by `src/web/app.ts`. Never throws for a handler failure: it answers. */
export interface DashboardAppPort {
  handle(request: Request, context: DashboardRequestContext): Promise<Response>;
}

export interface McpRequestContext {
  /** `channel: "mcp"`, with `clientId`, `grantId` and `scopes` set. */
  readonly actor: Actor;
  readonly signal: AbortSignal;
}

/**
 * Implemented by `src/mcp/handler.ts`. One stateless JSON-RPC exchange per HTTP
 * request: no session id, no `initialize` requirement, no server-sent stream.
 */
export interface McpHandlerPort {
  handle(request: Request, context: McpRequestContext): Promise<Response>;
}
