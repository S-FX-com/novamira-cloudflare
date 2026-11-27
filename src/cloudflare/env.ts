// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker's environment bindings, written by hand.
 *
 * `wrangler types` is run with `--include-env=false` on purpose: under
 * `moduleResolution: NodeNext` the generated `Env` imports the worker module
 * without a `.js` extension, which TypeScript reports as TS2835 (hidden by
 * `skipLibCheck`) and then silently degrades every binding generic to `any`.
 * A hand-written `Env` keeps the bindings typed.
 */
export interface Env {
  /** The one Workspace Durable Object namespace (`idFromName("s-fx")`). */
  readonly WORKSPACE: DurableObjectNamespace;
  /** Owned exclusively by @cloudflare/workers-oauth-provider. */
  readonly OAUTH_KV: KVNamespace;
  readonly ASSETS: Fetcher;

  // Non-secret configuration (wrangler `vars`).
  readonly PUBLIC_ORIGIN: string;
  readonly ENTRA_TENANT_ID: string;
  readonly ENTRA_CLIENT_ID: string;
  readonly ALLOWED_UPN_DOMAINS?: string;
  readonly ENTRA_REQUIRE_ACCT?: string;
  readonly ENTRA_REQUIRED_ROLES?: string;
  readonly ADMIN_OIDS?: string;
  readonly SOURCE_URL?: string;
  /**
   * Extra exact origins (comma or space separated) accepted in the `Origin`
   * header of `/mcp`, for example a browser-based MCP client such as
   * `http://localhost:6274`. The public origin is always accepted; a request
   * without an `Origin` (every non-browser client) is accepted. Optional.
   */
  readonly MCP_ALLOWED_ORIGINS?: string;
  /**
   * Restrict OAuth client-ID-metadata-document clients to these host names
   * (comma or space separated, exact, lower-case, for example
   * `claude.ai, chatgpt.com`). Empty or unset allows any public https host,
   * which is what lets a new MCP client work without a deploy; set it to close
   * the anonymous metadata fetch to a known client list. Optional.
   */
  readonly MCP_TRUSTED_CLIENT_HOSTS?: string;

  // Secrets (wrangler secrets; never in `vars`, never in process.env).
  readonly ENTRA_CLIENT_SECRET: string;
  readonly SESSION_SIGNING_KEY: string;
  /** Versioned key ring: MASTER_KEY_V1, MASTER_KEY_V2, ... (base64, 32 bytes). */
  readonly [name: `MASTER_KEY_V${number}`]: string | undefined;
}
