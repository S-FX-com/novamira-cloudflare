// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker entry (DESIGN §2): the stateless request pipeline in front of the
 * one Workspace Durable Object.
 *
 * With `workspace.ts`, the only module that imports `cloudflare:workers`; it is
 * composition only. The pipeline itself (`worker/pipeline.ts`) and the asset
 * server (`assets.ts`) are plain modules that run under `node --test`.
 *
 * {@link handleRequest} is the pipeline as a plain
 * `async (request, env, ctx)` function. The MCP composition wraps it as the OAuth
 * provider's `defaultHandler` and supplies the reserved protocol routes through
 * the pipeline's `protocol` option: the one place those are added.
 */

import type { Actor as WireActor } from "./auth/index.js";
import type { Env } from "./env.js";
import { logToRuntime } from "./worker/log.js";
import { createWorkerHandler, type WorkspaceStub } from "./worker/pipeline.js";
import { WORKSPACE_ID } from "./worker/workspace-id.js";

// Every named export of the main module must be a class or a function: workerd
// refuses to load a module that exports anything else (a symbol, a constant).
// `CREATE_SERVICES` therefore lives only in `workspace.ts`; a composition that
// overrides the services seam imports it from there.
export { Workspace } from "./workspace.js";

/**
 * The one workspace's stub. `WORKSPACE` is typed without the class (the hand
 * written `Env` cannot import it), so the stub is narrowed here, once, to the
 * RPC surface of `workspace-port.ts`.
 */
function workspaceStub(env: Env): WorkspaceStub {
  const namespace = env.WORKSPACE;
  return namespace.get(
    namespace.idFromName(WORKSPACE_ID),
  ) as unknown as WorkspaceStub;
}

// Module scope: the configuration and the JWKS cache live as long as the isolate.
const handler = createWorkerHandler<Env>({
  workspace: workspaceStub,
  assets: (env) => env.ASSETS,
  log: logToRuntime,
});

export function handleRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  return handler(request, env, ctx);
}

/**
 * For the OAuth provider wrapper: the Host / Origin / Fetch-Site guards as a
 * ready response (`null` = pass). Run it BEFORE `OAuthProvider.fetch`, because
 * the library does not check `Host` and answers `/oauth/token`, `/.well-known/*`
 * and `/mcp` itself.
 */
export function guardRequest(request: Request, env: Env): Response | null {
  return handler.guard(request, env);
}

/**
 * For the MCP API handler: forward an authenticated `/mcp` request to the
 * Workspace with a signed `channel: "mcp"` actor (cookies, credentials and any
 * inbound `x-hq-*` header are dropped first). The Workspace re-checks the grant
 * on every request and answers 401 when it is no longer active.
 */
export async function forwardToWorkspace(
  request: Request,
  env: Env,
  actor: WireActor,
): Promise<Response> {
  return workspaceStub(env).fetch(
    await handler.workspaceRequest(request, env, actor),
  );
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;
