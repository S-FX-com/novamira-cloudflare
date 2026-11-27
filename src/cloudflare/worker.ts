// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Worker entry (DESIGN §2): the module the platform loads. The stateless
 * request pipeline in front of the one Workspace Durable Object, with the OAuth
 * authorization server for the MCP endpoint composed around it.
 *
 * With `workspace.ts`, one of the only two modules that import
 * `cloudflare:workers`. All the composition (layer order, the OAuth provider,
 * the admin routes) is `worker/entry.ts`, which takes the platform bindings as
 * parameters and runs under `node --test`; this file only supplies them:
 *
 * - **Only classes and functions may be named exports.** workerd refuses to
 *   load a main module that exports anything else (a symbol, a constant); the
 *   services seam therefore lives only in `workspace.ts`.
 * - **The log sink** is installed here, with ONE assignment: a single JSON line
 *   per event through `console.log`, which Workers Logs (observability) collects.
 *   It is the one `console` use allowed anywhere in `src/` (a static test pins
 *   that). Events carry only closed-set names, setting names, GUIDs and error
 *   class names, never a message, URL query, header, cookie or secret.
 */

import type { Actor as WireActor } from "./auth/index.js";
import type { Env } from "./env.js";
import { createWorkerEntry } from "./worker/entry.js";
import { logToRuntime, runtimeLog } from "./worker/log.js";
import type { WorkspaceStub } from "./worker/pipeline.js";
import { WORKSPACE_ID } from "./worker/workspace-id.js";

// Every named export of the main module must be a class or a function.
export { Workspace } from "./workspace.js";

runtimeLog.sink = (event) => {
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(event));
};

/**
 * The one workspace's stub. `WORKSPACE` is typed without the class (the hand
 * written `Env` cannot import it), so the stub is narrowed here, once, to the
 * RPC surface of `workspace-port.ts` and the admin session lookup.
 */
function workspaceStub(env: Env): WorkspaceStub {
  const namespace = env.WORKSPACE;
  return namespace.get(
    namespace.idFromName(WORKSPACE_ID),
  ) as unknown as WorkspaceStub;
}

// Module scope: the configuration, the JWKS cache and the OAuth provider live
// as long as the isolate.
const entry = createWorkerEntry({
  workspace: workspaceStub,
  assets: (env) => env.ASSETS,
  log: logToRuntime,
});

/** The dashboard pipeline alone, as a plain async function. */
export function handleRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  return entry.handleRequest(request, env, ctx);
}

/**
 * The Host / Origin / Fetch-Site guards as a ready response (`null` = pass).
 * The default export already runs them first, in front of the OAuth provider.
 */
export function guardRequest(request: Request, env: Env): Response | null {
  return entry.guard(request, env);
}

/**
 * Forward an authenticated `/mcp` request to the Workspace with a signed
 * `channel: "mcp"` actor (cookies, credentials and any inbound `x-hq-*` header
 * are dropped first). The Workspace re-checks the grant on every request and
 * answers 401 when it is no longer active.
 */
export function forwardToWorkspace(
  request: Request,
  env: Env,
  actor: WireActor,
): Promise<Response> {
  return entry.forwardToWorkspace(request, env, actor);
}

export default {
  fetch: (request, env, ctx) => entry.fetch(request, env, ctx),
} satisfies ExportedHandler<Env>;
