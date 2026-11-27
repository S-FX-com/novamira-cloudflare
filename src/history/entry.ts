// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The hosting-history entry model and its pure rules.
 *
 * Everything here is storage-agnostic: no `node:fs`, no locks, no clock. The
 * file-backed `HistoryStore` (`./index.ts`) and the Workspace Durable Object's
 * `SqlHistoryJournal` both validate every row they read or write through
 * {@link parseEntry}, so the two stores accept and reject exactly the same
 * documents. `./index.ts` re-exports this module, so existing import paths keep
 * working.
 */

import type { WorkflowKind, WorkflowStatus } from "../operation-context.js";
import { isProviderKind, type ProviderKind } from "../config/schema.js";
import { CliError, ERROR_CODES, type ErrorCode } from "../errors.js";
import {
  isActionRequestKind,
  type ActionRequestKind,
} from "../hosting/client.js";
import { asRecord } from "../json.js";
import { redactText } from "../output/redact.js";

export type HistoryChannel = "cli" | "dashboard" | "mcp";
export type HistoryStatus =
  "needs_verification" | "accepted" | "succeeded" | "failed";
export interface HistoryEntry {
  readonly pushJobId?: string;
  readonly pushName?: string;
  readonly sourceUrl?: string;
  readonly targetUrl?: string;
  readonly workflowId?: string;
  readonly workflowKind?: WorkflowKind;
  readonly workflowStatus?: WorkflowStatus;
  readonly workflowErrorCode?: ErrorCode;
  readonly sourceEnvironmentId?: string;
  readonly scope?: string;
  /**
   * Who started the request. Hosted only: the Entra object id and the display
   * UPN of the signed-in operator. Never an identity key; the oid is.
   */
  readonly actorOid?: string;
  readonly actorUpn?: string;
  readonly id: string;
  readonly profile: string;
  readonly provider: ProviderKind;
  readonly channel: HistoryChannel;
  readonly action: ActionRequestKind;
  readonly siteId?: string;
  readonly environmentId?: string;
  readonly operationId?: string;
  readonly status: HistoryStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly errorCode?: ErrorCode;
}

/** What a caller supplies when it records the intent to dispatch a request. */
export type HistoryBeginInput = Pick<
  HistoryEntry,
  | "profile"
  | "pushJobId"
  | "pushName"
  | "sourceUrl"
  | "targetUrl"
  | "provider"
  | "channel"
  | "action"
  | "siteId"
  | "environmentId"
  | "sourceEnvironmentId"
  | "scope"
  | "workflowId"
  | "workflowKind"
  | "workflowStatus"
  | "actorOid"
  | "actorUpn"
>;

export const HISTORY_LIMIT = 500;

/**
 * The closed set of persisted keys. Anything else in a stored row is treated as
 * corruption: the journal must never grow a field that was not reviewed for
 * what it may contain.
 */
export const STRING_KEYS = [
  "pushJobId",
  "pushName",
  "sourceUrl",
  "targetUrl",
  "id",
  "profile",
  "siteId",
  "environmentId",
  "operationId",
  "workflowId",
  "sourceEnvironmentId",
  "scope",
  "actorOid",
  "actorUpn",
] as const;
export const KEYS: ReadonlySet<string> = new Set([
  ...STRING_KEYS,
  "provider",
  "channel",
  "action",
  "status",
  "startedAt",
  "updatedAt",
  "errorCode",
  "workflowKind",
  "workflowStatus",
  "workflowErrorCode",
]);

export function needsAttention(entry: HistoryEntry): boolean {
  return (
    entry.workflowStatus !== "succeeded" &&
    (entry.workflowStatus === "failed" ||
      entry.status === "failed" ||
      entry.status === "needs_verification" ||
      entry.status === "accepted")
  );
}

/** Old failed attempts stop alerting after a newer successful equivalent action. */
export function attentionEntries(
  entries: readonly HistoryEntry[],
): readonly HistoryEntry[] {
  return entries.filter(
    (entry) =>
      needsAttention(entry) &&
      !(
        (entry.status === "failed" || entry.workflowStatus === "failed") &&
        entries.some(
          (newer) =>
            newer.startedAt > entry.startedAt &&
            newer.profile === entry.profile &&
            newer.provider === entry.provider &&
            newer.action === entry.action &&
            newer.environmentId === entry.environmentId &&
            newer.siteId === entry.siteId &&
            (newer.status === "succeeded" ||
              newer.workflowStatus === "succeeded"),
        )
      ),
  );
}

/**
 * True when the retention policy may discard the entry to make room: a
 * successful workflow, or a request that reached a terminal status outside a
 * running workflow. Unresolved entries are never discarded.
 */
export function isEvictable(entry: HistoryEntry): boolean {
  return (
    entry.workflowStatus === "succeeded" ||
    (entry.workflowStatus !== "running" &&
      (entry.status === "succeeded" || entry.status === "failed"))
  );
}

/** Bounded text only; neither request bodies nor provider messages belong here. */
export function historyText(
  value: string,
  secrets: readonly string[] = [],
): string {
  return (
    redactText(value, secrets)
      // eslint-disable-next-line no-control-regex -- journal strings must not inject terminal controls
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .slice(0, 200)
  );
}

export function historyStorageError(): CliError {
  return new CliError(
    "config_error",
    "Hosting history is unreadable or unsafe. Check Novamira HQ state storage before continuing.",
  );
}

/** Raised when the journal is full of unresolved entries. */
export function historyFullError(): CliError {
  return new CliError(
    "conflict",
    "Hosting history contains 500 unresolved requests. Verify their provider operations before starting another mutation; unresolved records are never discarded.",
  );
}

/** Validate one journal row. Throws `config_error` on anything unexpected. */
export function parseEntry(value: unknown): HistoryEntry {
  const row = asRecord(value);
  if (row === undefined) throw historyStorageError();
  if (Object.keys(row).some((key) => !KEYS.has(key)))
    throw historyStorageError();
  for (const key of STRING_KEYS) {
    const field = row[key];
    if (field === undefined && key !== "id" && key !== "profile") continue;
    if (
      typeof field !== "string" ||
      field.length === 0 ||
      field.length > 200 ||
      historyText(field) !== field
    )
      throw historyStorageError();
  }
  if (
    !isProviderKind(row.provider) ||
    !isActionRequestKind(row.action) ||
    !(["cli", "dashboard", "mcp"] as readonly unknown[]).includes(
      row.channel,
    ) ||
    !(
      [
        "needs_verification",
        "accepted",
        "succeeded",
        "failed",
      ] as readonly unknown[]
    ).includes(row.status)
  )
    throw historyStorageError();
  for (const key of ["startedAt", "updatedAt"]) {
    const field = row[key];
    if (
      typeof field !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(field) ||
      !Number.isFinite(Date.parse(field))
    )
      throw historyStorageError();
  }
  if (
    row.errorCode !== undefined &&
    !(ERROR_CODES as readonly unknown[]).includes(row.errorCode)
  )
    throw historyStorageError();
  if (
    row.workflowErrorCode !== undefined &&
    !(ERROR_CODES as readonly unknown[]).includes(row.workflowErrorCode)
  )
    throw historyStorageError();
  if (
    row.workflowId !== undefined &&
    (!(["novamira-setup", "backup-restore"] as readonly unknown[]).includes(
      row.workflowKind,
    ) ||
      !(["running", "succeeded", "failed"] as readonly unknown[]).includes(
        row.workflowStatus,
      ))
  )
    throw historyStorageError();
  if (
    row.workflowId === undefined &&
    (row.workflowKind !== undefined ||
      row.workflowStatus !== undefined ||
      row.workflowErrorCode !== undefined)
  )
    throw historyStorageError();
  return row as unknown as HistoryEntry;
}
