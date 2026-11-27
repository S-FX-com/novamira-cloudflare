// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { CliError, type ErrorCode } from "../../../errors.js";
import {
  HISTORY_LIMIT,
  historyFullError,
  historyText,
  historyStorageError,
  isEvictable,
  parseEntry,
  type HistoryBeginInput,
  type HistoryEntry,
  type HistoryStatus,
} from "../../../history/entry.js";
import type { WorkflowStatus } from "../../../operation-context.js";
import type { ProviderKind } from "../../../config/schema.js";
import type { HistoryJournal } from "../../../storage/ports.js";
import type { SqlRow, SqlStore } from "../sql.js";
import type { ActorGetter, Clock } from "./core-types.js";

/**
 * The hosting-history journal in the `history` table.
 *
 * It is the desktop `HistoryStore` state machine on SQL, with the same bounds
 * and the same validation:
 *
 * - every row is validated by the shared `parseEntry` on write AND on read, so
 *   a row that is out of shape (or whose text would change under redaction)
 *   fails closed with `config_error` and is never rewritten;
 * - `begin` is awaited BEFORE dispatch and a failure blocks dispatch; 500 rows
 *   at most, evicting the oldest RESOLVED row, and when none is resolved the
 *   write fails with `conflict` rather than discard an unresolved request;
 * - every operation is one synchronous `transactionSync` (read, modify, write),
 *   so it cannot interleave with another request at an `await`;
 * - nothing is ever replayed: the journal only records, and
 *   {@link SqlHistoryJournal.sweepStaleRunning} only relabels.
 *
 * `json` is the single source of truth for an entry; the other columns are
 * derived from it on every write for indexed lookups and the eviction scan, and
 * are re-derived, never trusted, when a row is read back.
 */

export interface SqlHistoryJournalOptions {
  readonly now?: Clock;
  /** The signed-in operator, stamped on `begin` unless the input names one. */
  readonly actor?: ActorGetter;
  /** Entry id source; tests inject a deterministic one. */
  readonly newId?: () => string;
}

export interface SweepOptions {
  /**
   * Workflows known to be executing in this isolate right now. They are never
   * swept, however old their rows are.
   */
  readonly isLive?: (workflowId: string) => boolean;
}

export interface SweepResult {
  /** Workflow ids relabelled from `running` to `failed`. */
  readonly workflowIds: readonly string[];
  /** Entries relabelled. */
  readonly entries: number;
}

interface StoredRow extends SqlRow {
  id: string;
  json: string;
}

function toStorageError(error: unknown): CliError {
  return error instanceof CliError ? error : historyStorageError();
}

export class SqlHistoryJournal implements HistoryJournal {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #actor: ActorGetter | undefined;
  readonly #newId: () => string;

  constructor(sql: SqlStore, options: SqlHistoryJournalOptions = {}) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#actor = options.actor;
    this.#newId = options.newId ?? (() => crypto.randomUUID());
  }

  list(profile?: string): Promise<readonly HistoryEntry[]> {
    return this.#run(() => {
      const rows =
        profile === undefined
          ? this.#sql
              .exec<StoredRow>("SELECT id, json FROM history ORDER BY seq DESC")
              .toArray()
          : this.#sql
              .exec<StoredRow>(
                "SELECT id, json FROM history WHERE profile = ? ORDER BY seq DESC",
                profile,
              )
              .toArray();
      return rows.map((row) => this.#entryOf(row));
    });
  }

  begin(input: HistoryBeginInput): Promise<string> {
    return this.#run(() => {
      const timestamp = new Date(this.#now()).toISOString();
      // The request's actor is display text sourced from a token: it is
      // sanitised, never allowed to fail the write (a UPN with an odd character
      // must not block that operator's dispatches). An actor named explicitly in
      // `input` stays strictly validated.
      const actor = input.actorOid === undefined ? this.#actor?.() : undefined;
      const actorOid = actor === undefined ? "" : historyText(actor.oid);
      const actorUpn = actor?.upn === undefined ? "" : historyText(actor.upn);
      const entry = parseEntry({
        ...input,
        ...(actorOid === "" ? {} : { actorOid }),
        ...(actorOid === "" || actorUpn === "" ? {} : { actorUpn }),
        id: this.#newId(),
        status: "needs_verification",
        startedAt: timestamp,
        updatedAt: timestamp,
      });
      this.#sql.transactionSync(() => {
        this.#insert(entry);
        let excess =
          this.#sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM history")
            .one().n - HISTORY_LIMIT;
        while (excess > 0) {
          const [victim] = this.#sql
            .exec<{
              seq: number;
            }>(
              "SELECT seq FROM history WHERE evictable = 1 ORDER BY seq LIMIT 1",
            )
            .toArray();
          // Throwing rolls the insert back: an unresolved request is never
          // discarded to make room, and the new one is not recorded either.
          if (victim === undefined) throw historyFullError();
          this.#sql.exec("DELETE FROM history WHERE seq = ?", victim.seq);
          excess -= 1;
        }
      });
      return entry.id;
    });
  }

  finish(
    id: string,
    status: HistoryStatus,
    extra: Pick<HistoryEntry, "operationId" | "errorCode"> = {},
  ): Promise<void> {
    return this.#run(() => {
      this.#sql.transactionSync(() => {
        const rows = this.#sql
          .exec<StoredRow>("SELECT id, json FROM history WHERE id = ?", id)
          .toArray();
        for (const row of rows)
          this.#update(
            parseEntry({
              ...this.#entryOf(row),
              ...extra,
              status,
              updatedAt: new Date(this.#now()).toISOString(),
            }),
          );
      });
    });
  }

  finishWorkflow(
    id: string,
    status: WorkflowStatus,
    errorCode?: ErrorCode,
  ): Promise<void> {
    return this.#run(() => {
      this.#sql.transactionSync(() => {
        const rows = this.#sql
          .exec<StoredRow>(
            "SELECT id, json FROM history WHERE workflow_id = ?",
            id,
          )
          .toArray();
        // The workflow's own timestamps are left alone, as on desktop. A code
        // recorded by an earlier failure (or by the stale-workflow sweep) does
        // not outlive a workflow that has since succeeded.
        for (const row of rows) {
          const { workflowErrorCode, ...entry } = this.#entryOf(row);
          this.#update(
            parseEntry({
              ...entry,
              workflowStatus: status,
              ...(errorCode
                ? { workflowErrorCode: errorCode }
                : status === "failed" && workflowErrorCode !== undefined
                  ? { workflowErrorCode }
                  : {}),
            }),
          );
        }
      });
    });
  }

  observe(
    profile: string,
    provider: ProviderKind,
    operationId: string,
    status: HistoryStatus,
  ): Promise<void> {
    return this.#run(() => {
      this.#sql.transactionSync(() => {
        const rows = this.#sql
          .exec<StoredRow>(
            "SELECT id, json FROM history WHERE profile = ? AND provider = ? AND operation_id = ? AND status NOT IN ('succeeded', 'failed')",
            profile,
            provider,
            operationId,
          )
          .toArray();
        for (const row of rows)
          this.#update(
            parseEntry({
              ...this.#entryOf(row),
              status,
              updatedAt: new Date(this.#now()).toISOString(),
            }),
          );
      });
    });
  }

  /**
   * Relabel workflows that can no longer be running.
   *
   * A Durable Object is evicted after seconds of idleness and killed by every
   * deploy, and nothing finishes a workflow whose isolate died: its rows would
   * stay `workflowStatus: "running"` forever, which retention never evicts, so
   * enough of them would wedge every mutation behind the 500-row cap. This
   * marks each such workflow `failed` (fixed code `internal_error`) so it shows
   * up as needing attention. It never touches a row's request `status` (what
   * the provider was asked is unchanged and still unverified), never replays or
   * re-sends anything, and never deletes a row.
   *
   * Staleness is judged per WORKFLOW from its newest row: a setup runs for many
   * minutes, `finishWorkflow` never touches `updatedAt`, and a workflow with any
   * fresh row is still live. `now` and `maxAgeMs` are in milliseconds; pass a
   * `maxAgeMs` comfortably above the longest job (and an `isLive` predicate for
   * workflows executing in this isolate).
   */
  sweepStaleRunning(
    now: number,
    maxAgeMs: number,
    options: SweepOptions = {},
  ): Promise<SweepResult> {
    if (!Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0)
      return Promise.reject(
        new CliError(
          "usage_error",
          "The history sweep needs a finite time and a non-negative maximum age.",
        ),
      );
    return this.#run(() =>
      this.#sql.transactionSync(() => {
        const cutoff = new Date(now - maxAgeMs).toISOString();
        const workflows = this.#sql
          .exec<{
            workflow_id: string;
            last: string;
          }>(
            "SELECT workflow_id, MAX(updated_at) AS last FROM history WHERE workflow_status = 'running' GROUP BY workflow_id",
          )
          .toArray();
        const swept: string[] = [];
        let entries = 0;
        for (const workflow of workflows) {
          if (!(workflow.last < cutoff)) continue;
          if (options.isLive?.(workflow.workflow_id) === true) continue;
          const rows = this.#sql
            .exec<StoredRow>(
              "SELECT id, json FROM history WHERE workflow_id = ?",
              workflow.workflow_id,
            )
            .toArray();
          for (const row of rows) {
            const entry = this.#entryOf(row);
            if (entry.workflowStatus !== "running") continue;
            this.#update(
              parseEntry({
                ...entry,
                workflowStatus: "failed",
                workflowErrorCode: "internal_error",
              }),
            );
            entries += 1;
          }
          swept.push(workflow.workflow_id);
        }
        return { workflowIds: swept, entries };
      }),
    );
  }

  #run<T>(operation: () => T): Promise<T> {
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(toStorageError(error));
    }
  }

  /** Parse and cross-check one stored row; any mismatch is corruption. */
  #entryOf(row: StoredRow): HistoryEntry {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.json);
    } catch {
      throw historyStorageError();
    }
    const entry = parseEntry(parsed);
    if (entry.id !== row.id) throw historyStorageError();
    return entry;
  }

  #insert(entry: HistoryEntry): void {
    const columns = columnsOf(entry);
    this.#sql.exec(
      "INSERT INTO history (id, profile, provider, channel, action, status, workflow_id, workflow_status, operation_id, actor_oid, actor_upn, started_at, updated_at, finished_at, evictable, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ...columns,
    );
  }

  #update(entry: HistoryEntry): void {
    const [id, ...columns] = columnsOf(entry);
    // The actor and channel never change after `begin`; started_at neither.
    this.#sql.exec(
      "UPDATE history SET profile = ?, provider = ?, channel = ?, action = ?, status = ?, workflow_id = ?, workflow_status = ?, operation_id = ?, actor_oid = ?, actor_upn = ?, started_at = ?, updated_at = ?, finished_at = ?, evictable = ?, json = ? WHERE id = ?",
      ...columns,
      id,
    );
  }
}

/** Column values for one entry, in the order of the INSERT above (id first). */
function columnsOf(
  entry: HistoryEntry,
): [
  string,
  string,
  string,
  string,
  string,
  string,
  string | null,
  string | null,
  string | null,
  string | null,
  string | null,
  string,
  string,
  string | null,
  number,
  string,
] {
  const terminal = entry.status === "succeeded" || entry.status === "failed";
  return [
    entry.id,
    entry.profile,
    entry.provider,
    entry.channel,
    entry.action,
    entry.status,
    entry.workflowId ?? null,
    entry.workflowStatus ?? null,
    entry.operationId ?? null,
    entry.actorOid ?? null,
    entry.actorUpn ?? null,
    entry.startedAt,
    entry.updatedAt,
    terminal ? entry.updatedAt : null,
    isEvictable(entry) ? 1 : 0,
    JSON.stringify(entry),
  ];
}
