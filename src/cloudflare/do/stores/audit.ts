// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Append-only audit trail with bounded retention.
 *
 * Every row records **who** (the canonical actor key, or `system` for work no
 * human started), **what** (a dotted kind such as `push.apply`) and a
 * **redacted** detail. Rows are never updated. Retention is bounded two ways:
 * at most {@link AUDIT_LIMITS.maxRows} rows (enforced on every append, newest
 * kept) and at most {@link AUDIT_LIMITS.maxAgeMs} of age (enforced by
 * {@link AuditLog.prune}, which the maintenance sweep runs).
 *
 * The detail passes through `redact()` before it is written and is capped at
 * 8 KiB; an oversized detail is replaced by `{ truncated: true, bytes }` rather
 * than dropped, so the row (and its actor) is never lost.
 */

import { actorKey, SYSTEM_ACTOR_KEY, type Actor } from "../../actor.js";
import { redact, redactText } from "../../../output/redact.js";
import type { SqlRow, SqlStore } from "../sql.js";
import {
  canonicalJson,
  decodeJson,
  int,
  ROW_LIMITS,
  StoreLimitError,
  utf8Length,
  type Clock,
  type JsonValue,
  type RuntimeStoreOptions,
} from "./runtime-util.js";

export const AUDIT_LIMITS = {
  maxRows: 20_000,
  maxAgeMs: 400 * 24 * 60 * 60 * 1000,
} as const;

const KIND = /^[a-z0-9][a-z0-9_.:-]{0,63}$/u;

export interface AuditEntry {
  readonly id: number;
  readonly at: number;
  readonly actorKey: string;
  readonly channel: string | null;
  readonly kind: string;
  readonly subject: string | null;
  readonly detail: JsonValue | null;
}

export interface AuditInput {
  /** A human, or `"system"`. */
  readonly actor: Actor | "system";
  readonly kind: string;
  /** What was acted on (a profile, a job id). Redacted, <= 256 characters. */
  readonly subject?: string;
  /** Redacted before the write. Never put a secret here on purpose. */
  readonly detail?: unknown;
}

interface AuditRow extends SqlRow {
  id: number;
  at: number;
  actor_key: string;
  channel: string | null;
  kind: string;
  subject: string | null;
  detail_json: string | null;
}

function rowToEntry(row: AuditRow): AuditEntry {
  return {
    id: int(row.id),
    at: int(row.at),
    actorKey: row.actor_key,
    channel: row.channel,
    kind: row.kind,
    subject: row.subject,
    detail: decodeJson(row.detail_json),
  };
}

export class AuditLog {
  readonly #sql: SqlStore;
  readonly #now: Clock;
  readonly #maxRows: number;
  readonly #maxAgeMs: number;

  constructor(
    sql: SqlStore,
    options: RuntimeStoreOptions & {
      readonly maxRows?: number;
      readonly maxAgeMs?: number;
    } = {},
  ) {
    this.#sql = sql;
    this.#now = options.now ?? Date.now;
    this.#maxRows = options.maxRows ?? AUDIT_LIMITS.maxRows;
    this.#maxAgeMs = options.maxAgeMs ?? AUDIT_LIMITS.maxAgeMs;
  }

  /** Append one row; returns its id. */
  append(input: AuditInput): number {
    if (!KIND.test(input.kind))
      throw new StoreLimitError("Malformed audit kind.");
    const key =
      input.actor === "system" ? SYSTEM_ACTOR_KEY : actorKey(input.actor);
    const channel = input.actor === "system" ? null : input.actor.channel;
    let detail: string | null = null;
    if (input.detail !== undefined) {
      const text = canonicalJson(redact(input.detail));
      detail =
        utf8Length(text) > ROW_LIMITS.auditDetailBytes
          ? canonicalJson({ truncated: true, bytes: utf8Length(text) })
          : text;
    }
    const subject =
      input.subject === undefined
        ? null
        : redactText(input.subject).slice(0, 256);
    const now = this.#now();
    return this.#sql.transactionSync((): number => {
      const id = int(
        this.#sql
          .exec<{ id: number }>(
            `INSERT INTO audit (at, actor_key, channel, kind, subject, detail_json)
             VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
            now,
            key,
            channel,
            input.kind,
            subject,
            detail,
          )
          .one().id,
      );
      // Newest `maxRows` only. Fewer rows: the subquery is NULL, nothing goes.
      this.#sql.exec(
        "DELETE FROM audit WHERE id <= (SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?)",
        this.#maxRows,
      );
      return id;
    });
  }

  /** Newest first. */
  list(
    filter: {
      readonly limit?: number;
      readonly beforeId?: number;
      readonly actorKey?: string;
      readonly kind?: string;
    } = {},
  ): AuditEntry[] {
    const where: string[] = [];
    const bindings: (string | number)[] = [];
    if (filter.beforeId !== undefined) {
      where.push("id < ?");
      bindings.push(filter.beforeId);
    }
    if (filter.actorKey !== undefined) {
      where.push("actor_key = ?");
      bindings.push(filter.actorKey);
    }
    if (filter.kind !== undefined) {
      where.push("kind = ?");
      bindings.push(filter.kind);
    }
    return this.#sql
      .exec<AuditRow>(
        `SELECT * FROM audit ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
         ORDER BY id DESC LIMIT ?`,
        ...bindings,
        Math.max(1, Math.min(filter.limit ?? 100, 500)),
      )
      .toArray()
      .map(rowToEntry);
  }

  count(): number {
    return int(
      this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM audit").one().n,
    );
  }

  /** Delete rows older than the age limit. Returns how many. */
  prune(now: number = this.#now()): number {
    return this.#sql
      .exec(
        "DELETE FROM audit WHERE at <= ? RETURNING id",
        now - this.#maxAgeMs,
      )
      .toArray().length;
  }

  nextSweepAt(): number | null {
    const [row] = this.#sql
      .exec<{ t: number | null }>("SELECT MIN(at) AS t FROM audit")
      .toArray();
    const t = row?.t;
    return t === null || t === undefined ? null : int(t) + this.#maxAgeMs;
  }
}
