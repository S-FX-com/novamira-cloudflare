// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * **Deprecated frame adapter.** The stdio-shaped `createMcpServer(deps).handle(frame)`
 * dispatcher was replaced by the stateless HTTP handler (`./handler.ts`) and
 * the tool registry (`./tool-registry.ts`, `./tools/`). This thin adapter is
 * kept only so a retained contract test that is owned by another package
 * (`test/history-contract.test.mjs`) keeps compiling until the integrator
 * repoints it at `createMcpHandler`; **it must be deleted then.**
 *
 * It holds no state and no plan map: each frame is one request to the real
 * handler, with a fixed local actor that has `hq:read` and `hq:backup` only
 * (never a scope that overwrites a site) and operations that are unavailable.
 * It is not wired into any production path.
 */

import type { Actor } from "../cloudflare/actor.js";
import type { HostingOperations } from "../cloudflare/ops-port.js";
import { CliError } from "../errors.js";
import { createMcpHandler } from "./handler.js";
import type { HistoryReader, ConfigReader } from "../storage/ports.js";
import type { HostingClientFactory } from "../hosting/factory.js";
import type { RequestId } from "./protocol.js";

export interface McpServerDependencies {
  readonly history: HistoryReader;
  readonly version: string;
  readonly store: Pick<ConfigReader, "listHostingProfiles" | "listPushes">;
  readonly hosting: Pick<HostingClientFactory, "clientFromProfile">;
}

/** One JSON-RPC response object; a notification has none. */
export type JsonRpcResponse =
  | {
      readonly jsonrpc: "2.0";
      readonly id: RequestId;
      readonly result: unknown;
    }
  | {
      readonly jsonrpc: "2.0";
      readonly id: RequestId | null;
      readonly error: { readonly code: number; readonly message: string };
    };

export interface McpServer {
  handle(frame: string): Promise<JsonRpcResponse | undefined>;
}

function unavailable(): never {
  throw new CliError(
    "integration_unavailable",
    "Durable operations are not available through the frame adapter.",
  );
}

const UNAVAILABLE_OPERATIONS: HostingOperations = {
  planPush: unavailable,
  applyPush: unavailable,
  planRestore: unavailable,
  applyRestore: unavailable,
  startSetup: unavailable,
  getJob: unavailable,
  listJobs: unavailable,
  resolveNeedsVerification: unavailable,
  latestJobForTarget: unavailable,
};

const LOCAL_ACTOR: Actor = {
  channel: "mcp",
  oid: "00000000-0000-4000-8000-000000000001",
  tid: "00000000-0000-4000-8000-000000000002",
  clientId: "frame-adapter",
  grantId: "frame-adapter",
  scopes: ["hq:read", "hq:backup"],
};

/** @deprecated Use `createMcpHandler`. Test-only; see the module comment. */
export function createMcpServer(
  dependencies: McpServerDependencies,
): McpServer {
  const handler = createMcpHandler({
    ...dependencies,
    publicOrigin: "https://hq.invalid",
    grants: { isGrantActive: () => Promise.resolve(true) },
    ops: UNAVAILABLE_OPERATIONS,
  });
  return {
    async handle(frame) {
      const response = await handler.handle(
        new Request("https://hq.invalid/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: frame,
        }),
        { actor: LOCAL_ACTOR, signal: new AbortController().signal },
      );
      if (response.status === 202) {
        return undefined;
      }
      const parsed: JsonRpcResponse = await response.json();
      return parsed;
    },
  };
}
