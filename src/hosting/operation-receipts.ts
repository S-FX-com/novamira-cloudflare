// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Synthetic operation receipts.
 *
 * cPanel, WHM and Plesk finish an action synchronously and hand back a random
 * operation id of HQ's own making; `operationStatus(id)` is then answered from a
 * record of that completion. When that record lived in the client instance, a
 * rebuilt client (the next request, an alarm tick, an eviction) could not
 * answer, and poll-after-dispatch broke. The record now goes through a small
 * port, {@link OperationReceiptStore}, so the hosting layer stays free of any
 * storage: the default is an in-memory store with the old behaviour, and the
 * Workspace Durable Object plugs its durable `operation_receipts` table in at
 * `src/cloudflare/do/receipt-store.ts`.
 *
 * A receipt is **completion evidence** (the history layer promotes a verified
 * status to `succeeded`), so a receipt read back is accepted only when it is
 * exactly the status this module wrote for that provider and operation id.
 * Receipts hold the already-redacted status and never an action's secrets.
 */

import type { ProviderKind } from "../config/schema.js";
import { CliError } from "../errors.js";
import { unsupportedOperation } from "./client.js";
import type { ActionResult, OperationStatus } from "./types.js";

export interface OperationReceiptInput {
  readonly profile: string;
  readonly operationId: string;
  readonly provider: string;
  /** Plain JSON; the store may serialise it. */
  readonly receipt: unknown;
}

export interface OperationReceiptStore {
  put(input: OperationReceiptInput): void | Promise<void>;
  /**
   * The receipt as it was put, or `undefined` when unknown or expired. An
   * implementation may answer synchronously or with a promise of the receipt;
   * callers always `await` the result.
   */
  get(profile: string, operationId: string): unknown;
}

export const IN_MEMORY_RECEIPTS_PER_PROFILE = 32;
const IN_MEMORY_PROFILES = 256;

/**
 * The default store: process memory, oldest receipt of a profile dropped past
 * 32. It serialises through JSON like a durable store would, so a receipt that
 * is not plain data fails the same way in tests and in production.
 */
export function createInMemoryReceiptStore(
  options: { readonly perProfile?: number } = {},
): OperationReceiptStore {
  const perProfile = options.perProfile ?? IN_MEMORY_RECEIPTS_PER_PROFILE;
  const profiles = new Map<string, Map<string, string>>();
  return {
    put({ profile, operationId, receipt }) {
      const serialised = JSON.stringify(receipt);
      let entries = profiles.get(profile);
      if (entries === undefined) {
        if (profiles.size >= IN_MEMORY_PROFILES)
          profiles.delete(profiles.keys().next().value ?? "");
        entries = new Map();
        profiles.set(profile, entries);
      }
      entries.delete(operationId);
      if (entries.size >= perProfile)
        entries.delete(entries.keys().next().value ?? "");
      entries.set(operationId, serialised);
    },
    get(profile, operationId) {
      const serialised = profiles.get(profile)?.get(operationId);
      return serialised === undefined
        ? undefined
        : (JSON.parse(serialised) as unknown);
    },
  };
}

export interface CompletedActionsOptions {
  /** The hosting profile the receipts belong to. */
  readonly profile?: string;
  readonly receipts?: OperationReceiptStore | undefined;
}

function receiptError(message: string, cause: unknown): CliError {
  return new CliError("config_error", message, { cause });
}

/**
 * A finished action keeps its status here so HQ can confirm it. One instance
 * serves one client; the receipts it writes outlive the client when the store
 * is durable.
 */
export class CompletedActions {
  readonly #provider: ProviderKind;
  readonly #profile: string;
  readonly #receipts: OperationReceiptStore;

  constructor(provider: ProviderKind, options: CompletedActionsOptions = {}) {
    this.#provider = provider;
    this.#profile = options.profile ?? "";
    this.#receipts = options.receipts ?? createInMemoryReceiptStore();
  }

  /**
   * Record that `action` finished and return its result with a fresh
   * operation id. The receipt is written **before** the id is returned: an id
   * the caller holds can always be answered.
   */
  async record(action: string, raw: unknown): Promise<ActionResult> {
    const operationId = globalThis.crypto.randomUUID();
    try {
      await this.#receipts.put({
        profile: this.#profile,
        operationId,
        provider: this.#provider,
        receipt: completedStatus(this.#provider, operationId),
      });
    } catch (cause) {
      throw receiptError(
        "The hosting request finished, but its receipt could not be saved. Verify at the provider before repeating it.",
        cause,
      );
    }
    return {
      provider: this.#provider,
      action,
      status: 200,
      operationId,
      raw,
    };
  }

  async status(operationId: string): Promise<OperationStatus> {
    let receipt: unknown;
    try {
      receipt = await this.#receipts.get(this.#profile, operationId);
    } catch (cause) {
      throw receiptError(
        "The operation receipt could not be read. Verify at the provider before repeating the request.",
        cause,
      );
    }
    const status = readCompletedStatus(receipt, this.#provider, operationId);
    if (status === undefined) {
      // Unknown, expired or not what this module wrote: it says nothing about
      // whether the action happened. `details.receipt` lets a reader see that
      // this is a missing receipt and not a provider without an operation API.
      const unknown = unsupportedOperation(
        this.#provider,
        "unknown operation status",
      );
      throw new CliError(unknown.code, unknown.message, {
        details: { ...unknown.details, receipt: "unknown" },
      });
    }
    return status;
  }
}

function completedStatus(
  provider: ProviderKind,
  operationId: string,
): OperationStatus {
  return {
    provider,
    operationId,
    status: 200,
    done: true,
    failed: false,
    raw: { completed: true },
  };
}

/**
 * The completed status a stored receipt stands for, or `undefined` when it is
 * not exactly what {@link CompletedActions.record} wrote for this provider and
 * operation id. The status is rebuilt from known fields, never passed through.
 */
function readCompletedStatus(
  receipt: unknown,
  provider: ProviderKind,
  operationId: string,
): OperationStatus | undefined {
  if (typeof receipt !== "object" || receipt === null) return undefined;
  const record = receipt as Record<string, unknown>;
  const raw = record.raw;
  const rawKeys =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? Object.keys(raw)
      : [];
  if (
    record.provider !== provider ||
    record.operationId !== operationId ||
    record.status !== 200 ||
    record.done !== true ||
    record.failed !== false ||
    rawKeys.length !== 1 ||
    (raw as Record<string, unknown>).completed !== true
  )
    return undefined;
  return completedStatus(provider, operationId);
}
