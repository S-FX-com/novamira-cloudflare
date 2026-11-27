// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The tool registry: what a tool is, how it is published and how its result is
 * shaped. Transport-free; `handler.ts` is the only caller that knows HTTP.
 *
 * **Every tool declares exactly one required OAuth scope** (`scope`), typed as
 * {@link HqScope} so a tool without one does not compile, and re-checked at
 * runtime by {@link assertToolDefinitions} so a cast cannot smuggle one in. The
 * handler compares that scope with the grant's scopes before it does anything
 * else with a call, including before the arguments are validated.
 */

import type { Actor } from "../cloudflare/actor.js";
import type { HostingOperations } from "../cloudflare/ops-port.js";
import type { ConfigReader } from "../storage/ports.js";
import type { HistoryReader } from "../storage/ports.js";
import { asCliError, CliError } from "../errors.js";
import type { HostingClientFactory } from "../hosting/factory.js";
import { redact, redactText } from "../output/redact.js";
import { HQ_SCOPES, isHqScope, type HqScope } from "./scopes.js";
import type { ToolInputSchema, ValidatedArguments } from "./tool-schema.js";

export interface ToolAnnotations {
  /**
   * The tool does not change anything. A tool that records even a short-lived
   * HQ-side row (a plan's confirmation) is not read-only.
   */
  readonly readOnlyHint: boolean;
  /**
   * The tool may replace or remove existing data (as opposed to adding to it).
   */
  readonly destructiveHint: boolean;
  /**
   * Repeating the call with the same arguments has no further effect. `false`
   * is the conservative answer: it tells a client not to retry blindly.
   */
  readonly idempotentHint: boolean;
  /** The tool reaches an external system (a hosting provider). */
  readonly openWorldHint: boolean;
}

export interface McpToolContext {
  /** The grant's actor: `channel: "mcp"` with `clientId`, `grantId`, `scopes`. */
  readonly actor: Actor;
  readonly signal: AbortSignal;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** The one scope a grant must carry to call this tool. */
  readonly scope: HqScope;
  readonly inputSchema: ToolInputSchema;
  readonly annotations: ToolAnnotations;
  /** Return a JSON-serialisable value; throw a `CliError` for an expected failure. */
  readonly run: (
    args: ValidatedArguments,
    context: McpToolContext,
  ) => Promise<unknown>;
}

/** Everything the tools read or call. All of it is injected. */
export interface McpToolDependencies {
  readonly history: HistoryReader;
  /** Only the two reads the tools need; never a writer. */
  readonly store: Pick<ConfigReader, "listHostingProfiles" | "listPushes">;
  readonly hosting: Pick<HostingClientFactory, "clientFromProfile">;
  /** The durable plan/apply/jobs seam (`src/cloudflare/jobs/operations.ts`). */
  readonly ops: HostingOperations;
}

/** The scope key published in a tool's `_meta`. */
export const TOOL_SCOPE_META_KEY = "ai.novamira/requiredScope";

export interface ToolListEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: ToolInputSchema;
  readonly annotations: ToolAnnotations & { readonly title: string };
  readonly _meta: Readonly<Record<string, string>>;
}

export function defineTool(definition: McpToolDefinition): McpToolDefinition {
  return definition;
}

/**
 * Refuse a registry that is malformed: a duplicate or badly named tool, a scope
 * that is not an HQ scope, a read-only tool that is also marked destructive, a
 * required argument without a property. Throws at construction time, so a bad
 * tool never reaches a request.
 */
export function assertToolDefinitions(
  tools: readonly McpToolDefinition[],
): readonly McpToolDefinition[] {
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/u.test(tool.name)) {
      throw new TypeError(`Tool name ${tool.name} is not a valid MCP name.`);
    }
    if (names.has(tool.name)) {
      throw new TypeError(`Tool ${tool.name} is registered twice.`);
    }
    names.add(tool.name);
    // `scope` is typed, but a JS caller or a cast could still omit it.
    const scope: unknown = tool.scope;
    if (!isHqScope(scope)) {
      throw new TypeError(
        `Tool ${tool.name} must declare exactly one of: ${HQ_SCOPES.join(", ")}.`,
      );
    }
    if (tool.annotations.readOnlyHint && tool.annotations.destructiveHint) {
      throw new TypeError(
        `Tool ${tool.name} cannot be read-only and destructive.`,
      );
    }
    if (tool.annotations.readOnlyHint && tool.scope !== "hq:read") {
      throw new TypeError(
        `Tool ${tool.name} is read-only but needs ${tool.scope}: only hq:read tools may be read-only.`,
      );
    }
    for (const name of tool.inputSchema.required) {
      if (!(name in tool.inputSchema.properties)) {
        throw new TypeError(
          `Tool ${tool.name} requires unknown argument ${name}.`,
        );
      }
    }
  }
  return tools;
}

/** The `tools/list` entries, in registry order (deterministic). */
export function listTools(
  tools: readonly McpToolDefinition[],
): readonly ToolListEntry[] {
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: `${tool.description} Requires OAuth scope ${tool.scope}.`,
    inputSchema: tool.inputSchema,
    annotations: { ...tool.annotations, title: tool.title },
    _meta: { [TOOL_SCOPE_META_KEY]: tool.scope },
  }));
}

/* -------------------------------------------------------------------------- */
/* Results                                                                     */
/* -------------------------------------------------------------------------- */

/** Larger tool results are refused rather than streamed into a model context. */
export const MAX_TOOL_RESULT_CHARS = 2 * 1024 * 1024;

export interface ToolCallResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: true;
}

/** A successful result: redacted JSON as one text block. */
export function toolResult(value: unknown): ToolCallResult {
  const text = JSON.stringify(redact(value));
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    return toolError(
      new CliError(
        "usage_error",
        "The result is too large to return. Narrow the request (a smaller limit, one environment).",
      ),
    );
  }
  return { content: [{ type: "text", text }] };
}

/**
 * An expected failure as a tool-execution error (`isError: true`), so the model
 * can read it and adjust. Only the `CliError` taxonomy reaches here: an
 * unexpected exception is mapped to `internal_error` with a fixed message, and
 * every field passes through the secret redactor.
 */
export function toolError(error: unknown): ToolCallResult {
  const cliError = asCliError(error);
  const safe = redact({
    code: cliError.code,
    message: redactText(cliError.message),
    retryable: cliError.retryable,
    ...(cliError.remoteCode === undefined
      ? {}
      : { remoteCode: cliError.remoteCode }),
    ...(cliError.details === undefined ? {} : { details: cliError.details }),
  });
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    isError: true,
  };
}
