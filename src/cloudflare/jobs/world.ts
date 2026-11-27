// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a runner needs, injected. Nothing in `src/cloudflare/jobs` reads a global
 * clock, a global timer, `process.env` or a Durable Object context: time,
 * sleeping, randomness, the alarm and the outbound HTTP seam are all parameters,
 * which is what lets the scheduler be driven with fake time in `node --test`.
 */

import type { Actor } from "../actor.js";
import { parseActorKey } from "../actor.js";
import type { ProviderClient } from "../../hosting/client.js";
import type { HostingClientFactory } from "../../hosting/factory.js";
import type { HttpFetch } from "../../provisioning/http.js";
import type { ConfigRepository, HistoryJournal } from "../../storage/ports.js";
import type { AuditLog } from "../do/stores/audit.js";
import type { ConfirmationStore } from "../do/stores/confirmations.js";
import type { Job, JobStore } from "../do/stores/jobs.js";
import type { CleanupLedger, Obligation } from "../do/stores/ledger.js";
import type { GrantIndex, PrincipalStore } from "../do/stores/principals.js";
import type { Clock, RandomSource } from "../do/stores/runtime-util.js";
import type { PayloadSealer } from "./sealed-payload.js";

/** Resolves after `ms`, or immediately when `signal` aborts. Never rejects. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** The stores the front-end half (plan/apply, reads, resolve) needs. */
export interface OperationStores {
  readonly confirmations: ConfirmationStore;
  readonly jobs: JobStore;
  /** The cleanup obligations: read for the job page, ended by the operator. */
  readonly ledger: CleanupLedger;
  readonly principals: PrincipalStore;
  readonly grants: GrantIndex;
  readonly audit: AuditLog;
  readonly history: HistoryJournal;
}

export interface OperationsDependencies {
  readonly config: ConfigRepository;
  /**
   * The hosting client factory. Pass one **without** the history decorator
   * (`decorateClient`): the job runners add the history journal themselves, in
   * the one place where it has to sit between the caller and the at-most-once
   * guard. A pre-decorated factory would journal every request twice.
   */
  readonly hosting: HostingClientFactory;
  readonly stores: OperationStores;
  /** Arms the alarm (the Durable Object calls `setAlarm`). Never `ctx`. */
  readonly wake: () => void;
  readonly now: Clock;
  readonly random: RandomSource;
}

/**
 * Removes whatever a setup left on a customer's site. Resolve only when the
 * removal is *verified*; reject (or throw) to retry later with backoff.
 */
export type CleanupExecutor = (request: CleanupRequest) => Promise<void> | void;

export interface CleanupRequest {
  readonly obligation: Obligation;
  /** The decrypted payload: `{ runId, envId, profile, kind }`. */
  readonly payload: CleanupPayload;
  /** A raw (non-journalled) client for the obligation's profile. */
  readonly client: ProviderClient;
  readonly signal: AbortSignal;
}

export interface CleanupPayload {
  readonly runId: string;
  readonly envId: string;
  readonly profile: string;
  readonly kind: string;
}

export type CleanupExecutors = Readonly<Record<string, CleanupExecutor>>;

/** Everything the runners (start, poll, cleanup) share. */
export interface JobWorld {
  readonly config: ConfigRepository;
  readonly hosting: HostingClientFactory;
  readonly history: HistoryJournal;
  readonly jobs: JobStore;
  readonly ledger: CleanupLedger;
  readonly audit: AuditLog;
  /** The one outbound-HTTP seam handed to provisioning (egress policy lives in it). */
  readonly fetch: HttpFetch;
  readonly sealer: PayloadSealer;
  readonly executors: CleanupExecutors;
  readonly now: Clock;
  readonly random: RandomSource;
  /** How long an accepted push/restore is observed before it needs verification. */
  readonly observeWindowMs: {
    readonly push: number;
    readonly restore: number;
    readonly backup: number;
  };
}

/** The actor a job runs as (reconstructed from its row; display only). */
export function actorOfJob(job: Job): Actor {
  const parts = parseActorKey(job.actorKey);
  return {
    oid: parts?.oid ?? job.actorKey,
    tid: parts?.tid ?? "unknown",
    ...(job.actorLabel === null ? {} : { upn: job.actorLabel }),
    channel: job.channel,
    ...(job.clientId === null ? {} : { clientId: job.clientId }),
    ...(job.grantId === null ? {} : { grantId: job.grantId }),
  };
}
