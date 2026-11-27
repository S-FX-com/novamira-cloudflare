// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env.js";
import type { GrantRpc } from "../workspace-port.js";

/**
 * What the Worker holds of the Workspace Durable Object for MCP: the grant RPC
 * methods (`registerGrant`, `removeGrant`, `isGrantActive`, `killPrincipal`)
 * and `fetch`, the only way an authorized `/mcp` request reaches the MCP
 * handler (the Durable Object verifies the signed actor first).
 */
export interface WorkspaceStub extends GrantRpc {
  fetch(request: Request): Promise<Response>;
}

/** Resolve the one Workspace stub (`idFromName("s-fx")`) from the Worker's env. */
export type WorkspaceResolver = (env: Env) => WorkspaceStub;

/**
 * The Worker `env` as the OAuth library leaves it for the handlers it calls:
 * `OAUTH_PROVIDER` is injected by `provider.fetch` (not in `scheduled`).
 */
export type McpEnv = Env & { OAUTH_PROVIDER?: OAuthHelpers };

/** The part of `OAuthHelpers` the kill switch and the reconciliation need. */
export type GrantAdmin = Pick<OAuthHelpers, "revokeGrant" | "listUserGrants">;
