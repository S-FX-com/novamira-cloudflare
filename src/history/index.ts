// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import type { WorkflowStatus } from "../operation-context.js";
import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { atomicWriteFile } from "../config/atomic-write.js";
import type { VerifiedFileSecurity } from "../config/file-security.js";
import { historyFilePath, type PlatformPaths } from "../config/paths.js";
import type { ProviderKind } from "../config/schema.js";
import { CliError, type ErrorCode } from "../errors.js";
import { asRecord } from "../json.js";
import type { HistoryJournal, LockManager } from "../storage/ports.js";
import {
  HISTORY_LIMIT,
  historyStorageError,
  isEvictable,
  parseEntry,
  type HistoryBeginInput,
  type HistoryEntry,
  type HistoryStatus,
} from "./entry.js";

// The entry model and its pure rules moved to `./entry.ts` so the Workspace
// Durable Object's SQL journal validates rows with the very same code. They are
// re-exported here so every existing import path keeps working.
export {
  HISTORY_LIMIT,
  attentionEntries,
  historyText,
  needsAttention,
} from "./entry.js";
export type {
  HistoryBeginInput,
  HistoryChannel,
  HistoryEntry,
  HistoryStatus,
} from "./entry.js";

const MAX_BYTES = 2 * 1024 * 1024;
const LOCK_KEY = "__hosting_history__";
function storageError(): CliError {
  return historyStorageError();
}

/** Atomic, private, cross-process serialized storage. Reads never create files. */
export class HistoryStore implements HistoryJournal {
  readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    paths: Pick<PlatformPaths, "stateDir">,
    private readonly locks: LockManager,
    private readonly security: VerifiedFileSecurity,
    private readonly now: () => number = Date.now,
  ) {
    this.file = historyFilePath(paths);
  }

  async list(profile?: string): Promise<readonly HistoryEntry[]> {
    const rows = await this.read();
    return rows
      .filter((row) => profile === undefined || row.profile === profile)
      .reverse();
  }

  async begin(input: HistoryBeginInput): Promise<string> {
    const timestamp = new Date(this.now()).toISOString();
    const row = parseEntry({
      ...input,
      id: randomUUID(),
      status: "needs_verification",
      startedAt: timestamp,
      updatedAt: timestamp,
    });
    await this.change((rows) => {
      const next = [...rows, row];
      while (next.length > HISTORY_LIMIT) {
        const index = next.findIndex((entry) => isEvictable(entry));
        if (index === -1)
          throw new CliError(
            "conflict",
            "Hosting history contains 500 unresolved requests. Verify their provider operations before starting another mutation; unresolved records are never discarded.",
          );
        next.splice(index, 1);
      }
      return next;
    });
    return row.id;
  }

  async finish(
    id: string,
    status: HistoryStatus,
    extra: Pick<HistoryEntry, "operationId" | "errorCode"> = {},
  ): Promise<void> {
    await this.change((rows) =>
      rows.map((row) =>
        row.id === id
          ? parseEntry({
              ...row,
              ...extra,
              status,
              updatedAt: new Date(this.now()).toISOString(),
            })
          : row,
      ),
    );
  }

  async finishWorkflow(
    id: string,
    status: WorkflowStatus,
    errorCode?: ErrorCode,
  ): Promise<void> {
    await this.change((rows) =>
      rows.map((row) =>
        row.workflowId === id
          ? parseEntry({
              ...row,
              workflowStatus: status,
              ...(errorCode ? { workflowErrorCode: errorCode } : {}),
            })
          : row,
      ),
    );
  }

  async observe(
    profile: string,
    provider: ProviderKind,
    operationId: string,
    status: HistoryStatus,
  ): Promise<void> {
    await this.change((rows) =>
      rows.map((row) =>
        row.profile === profile &&
        row.provider === provider &&
        row.operationId === operationId &&
        row.status !== "succeeded" &&
        row.status !== "failed"
          ? parseEntry({
              ...row,
              status,
              updatedAt: new Date(this.now()).toISOString(),
            })
          : row,
      ),
    );
  }

  private change(
    update: (rows: HistoryEntry[]) => HistoryEntry[],
  ): Promise<void> {
    // Serialize locally before taking the cross-process lock. No network inside.
    const pending = this.queue
      .then(() =>
        this.locks.withLock(LOCK_KEY, async () => {
          await atomicWriteFile(
            this.file,
            JSON.stringify({ version: 1, entries: update(await this.read()) }),
            this.security,
          );
        }),
      )
      .catch((error: unknown) => {
        throw error instanceof CliError ? error : storageError();
      });
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  private async read(): Promise<HistoryEntry[]> {
    try {
      let info;
      try {
        info = await lstat(this.file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      if (
        !info.isFile() ||
        info.size > MAX_BYTES ||
        !(await this.security.verifyFile(this.file))
      )
        throw storageError();
      const file = await open(
        this.file,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      let document: Record<string, unknown>;
      try {
        if ((await file.stat()).size > MAX_BYTES) throw storageError();
        document =
          asRecord(JSON.parse(await file.readFile("utf8")) as unknown) ?? {};
      } finally {
        await file.close();
      }
      if (
        document.version !== 1 ||
        !Array.isArray(document.entries) ||
        document.entries.length > HISTORY_LIMIT ||
        Object.keys(document).some(
          (key) => key !== "version" && key !== "entries",
        )
      )
        throw storageError();
      const entries = document.entries.map((row: unknown) => parseEntry(row));
      if (new Set(entries.map((row) => row.id)).size !== entries.length)
        throw storageError();
      return entries;
    } catch {
      throw storageError();
    }
  }
}
