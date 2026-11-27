// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AuthDiagnostics } from "../auth/errors.js";

/**
 * Structured, secret-free events of the MCP OAuth server (there is no `console`
 * in `src/`; the Worker wires this sink to its audit/observability path).
 *
 * Hard rule, enforced by `test/cloudflare-mcp-no-leak.test.mjs`: no event ever
 * carries a client secret, an Entra refresh or ID token, an authorization code,
 * a library token, the Entra `state`/nonce/PKCE verifier, a consent handle, a
 * confirmation id, or Entra's free-text `error_description`. Client ids are
 * URLs the client published and grant ids are public identifiers, so they may
 * appear.
 */
export type McpOAuthEvent =
  | { readonly type: "authorize_rejected"; readonly reason: string }
  | { readonly type: "consent_shown"; readonly clientId: string }
  | { readonly type: "consent_denied"; readonly clientId: string }
  | {
      readonly type: "consent_approved";
      readonly clientId: string;
      readonly scopes: readonly string[];
    }
  | { readonly type: "upstream_cancelled"; readonly cause: string }
  | {
      readonly type: "upstream_denied";
      readonly code: string;
      readonly reason: string;
      readonly diagnostics: AuthDiagnostics;
      /** Set only for an unexpected (non-`AuthDenied`) failure: the error's class name. */
      readonly errorName?: string;
    }
  | {
      readonly type: "authorized";
      readonly principalKey: string;
      readonly clientId: string;
      readonly scopes: readonly string[];
    }
  | {
      readonly type: "grant_registered";
      readonly grantId: string;
      readonly clientId: string;
    }
  | {
      readonly type: "grant_registration_refused";
      readonly grantId: string;
      readonly reason: string;
    }
  | { readonly type: "refresh_ok"; readonly grantId: string }
  | {
      readonly type: "grant_revoked";
      readonly grantId: string;
      readonly cause: string;
    }
  | {
      readonly type: "refresh_unavailable";
      readonly grantId: string;
      readonly cause: string;
    }
  | {
      readonly type: "grant_index_cleanup_failed";
      readonly grantId: string;
      readonly errorName: string;
    }
  | { readonly type: "rate_limited"; readonly route: string }
  | { readonly type: "host_rejected" }
  | {
      readonly type: "oauth_error";
      readonly code: string;
      readonly status: number;
      readonly category: string;
      readonly reason: string;
    }
  | {
      readonly type: "kill_switch";
      readonly principalKey: string;
      readonly grantsRevoked: number;
      readonly failures: number;
    }
  | { readonly type: "upstream_error_response"; readonly status: number };

export type McpOAuthEventSink = (event: McpOAuthEvent) => void;

export function emitEvent(
  sink: McpOAuthEventSink | undefined,
  event: McpOAuthEvent,
): void {
  try {
    sink?.(event);
  } catch {
    // Observability must never change an authorization decision.
  }
}
