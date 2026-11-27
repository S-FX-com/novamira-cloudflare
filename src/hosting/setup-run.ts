// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the provider-API setup adapters share so a setup run can be cleaned up
 * and judged without guessing.
 *
 * Three setups place something TEMPORARY on a customer's site inside their one
 * `setup-novamira` request: the Hostinger helper plugin, the cPanel must-use
 * installer (also through WHM) and a WHM-created cPanel session. This module
 * holds the pieces that make those artefacts accountable:
 *
 * - **One slug per run.** {@link setupSlug} turns the job's run id into the
 *   generated `novamira-hq-setup-<uuid>` name, deterministically, so the
 *   artefact of a run is found again by its run id alone. Nothing is stored.
 * - **A placement flag on every error.** {@link createPlacementTracker} records
 *   whether a request that could change the site has been sent;
 *   {@link stampSetupError} writes the answer into the error's `details.placed`
 *   at the adapter's single exit, so the job runner never has to infer it from
 *   an error code (a 401 can mean "bad key, nothing happened" or "the key died
 *   after the helper was placed").
 * - **Evidence per temporary artefact.** {@link TemporaryReport} says, kind by
 *   kind, whether the adapter itself verified the artefact absent. The runner
 *   clears a ledger obligation only on such evidence; anything else stays.
 */

import { createHash } from "node:crypto";

import { CliError } from "../errors.js";

/** Every generated name starts with this; nothing else is ever removed. */
export const SETUP_SLUG_PREFIX = "novamira-hq-setup-";

/** The exact shape of a generated setup slug (a UUID after the prefix). */
export const SETUP_SLUG =
  /^novamira-hq-setup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** A job id: what the job store accepts and what travels as the run id. */
const RUN_ID = /^[A-Za-z0-9_-]{8,128}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID.test(value);
}

/**
 * The UUID-shaped token a run id maps to: itself when it already is a UUID,
 * otherwise the first 128 bits of a domain-separated SHA-256. Pure.
 */
export function runIdToUuid(runId: string): string {
  if (UUID.test(runId)) return runId.toLowerCase();
  const hex = createHash("sha256")
    .update(`novamira-hq-setup-run:${runId}`)
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/**
 * The slug every artefact of one setup run is named by. With a `runId` it is a
 * pure function of it (so a later cleanup recomputes it); without one it falls
 * back to the adapter's own random `uuid()`, which is the old behaviour.
 */
export function setupSlug(
  runId: string | undefined,
  uuid: () => string,
): string {
  if (runId === undefined) return `${SETUP_SLUG_PREFIX}${uuid()}`;
  if (!isRunId(runId))
    throw new CliError("usage_error", "The setup run id is malformed.");
  return `${SETUP_SLUG_PREFIX}${runIdToUuid(runId)}`;
}

/* -------------------------------------------------------------------------- */
/* Placement                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Whether a request that could have changed the site was sent: `false` (nothing
 * was; the setup is a plain failure), `true` (something certainly landed), or
 * `"unknown"` (a request went out and its answer was lost or unclear).
 */
export type Placement = false | true | "unknown";

export interface PlacementTracker {
  readonly state: Placement;
  /** Call immediately BEFORE a request that may change the site is sent. */
  sending(): void;
  /** Call once the provider confirmed that request took effect. */
  landed(): void;
}

export function createPlacementTracker(): PlacementTracker {
  let state: Placement = false;
  return {
    get state() {
      return state;
    },
    sending() {
      if (state === false) state = "unknown";
    },
    landed() {
      state = true;
    },
  };
}

/** The temporary artefacts a provider-API setup can place. */
export type TemporaryKind =
  "hostinger-helper" | "cpanel-installer" | "whm-session";

/**
 * What the adapter itself established about one temporary artefact:
 * `never_placed` (the code path that creates it was never entered),
 * `removed_verified` (it was placed and a read after the removal shows it gone)
 * or `unverified` (anything else). Only the first two may clear an obligation.
 */
export type TemporaryEvidence =
  "never_placed" | "removed_verified" | "unverified";

export type TemporaryReport = Partial<Record<TemporaryKind, TemporaryEvidence>>;

export function isTemporaryKind(value: unknown): value is TemporaryKind {
  return (
    value === "hostinger-helper" ||
    value === "cpanel-installer" ||
    value === "whm-session"
  );
}

/** Evidence that lets an obligation be cleared. */
export function isClearingEvidence(value: unknown): boolean {
  return value === "never_placed" || value === "removed_verified";
}

function rank(value: Placement): number {
  return value === false ? 0 : value === "unknown" ? 1 : 2;
}

/** The more pessimistic of two placement answers. */
function worse(left: Placement | undefined, right: Placement): Placement {
  if (left === undefined) return right;
  return rank(left) >= rank(right) ? left : right;
}

interface Stamp {
  readonly placed: Placement;
  readonly temporary?: TemporaryReport;
}

/** Stamps for errors that cannot carry `details` (DOMException, TypeError, ...). */
const STAMPS = new WeakMap<object, Stamp>();

function isPlacement(value: unknown): value is Placement {
  return value === true || value === false || value === "unknown";
}

export function parseTemporaryReport(
  value: unknown,
): TemporaryReport | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const report: Partial<Record<TemporaryKind, TemporaryEvidence>> = {};
  for (const [kind, evidence] of Object.entries(value) as [string, unknown][])
    if (
      isTemporaryKind(kind) &&
      (evidence === "never_placed" ||
        evidence === "removed_verified" ||
        evidence === "unverified")
    )
      report[kind] = evidence;
  return report;
}

/** The placement flag an adapter stamped on `error`, or `undefined` when none. */
export function placementOf(error: unknown): Placement | undefined {
  if (error instanceof CliError) {
    const placed = error.details?.placed;
    if (isPlacement(placed)) return placed;
  }
  if (typeof error === "object" && error !== null)
    return STAMPS.get(error)?.placed;
  return undefined;
}

/** The per-artefact evidence an adapter stamped on `error`, if any. */
export function temporaryOf(error: unknown): TemporaryReport | undefined {
  if (error instanceof CliError) {
    const report = parseTemporaryReport(error.details?.temporary);
    if (report !== undefined) return report;
  }
  if (typeof error === "object" && error !== null)
    return STAMPS.get(error)?.temporary;
  return undefined;
}

/**
 * The error to throw from an adapter's single exit: the same error, with
 * `details.placed` (and `details.temporary` when given) written in. A
 * `CliError` is rebuilt (its fields are readonly) with every other field kept;
 * any other error object is stamped on the side. A flag already on the error is
 * never made more optimistic.
 */
export function stampSetupError(
  error: unknown,
  placed: Placement,
  temporary?: TemporaryReport,
): unknown {
  const merged = worse(placementOf(error), placed);
  if (error instanceof CliError) {
    return new CliError(error.code, error.message, {
      retryable: error.retryable,
      ...(error.remoteCode === undefined
        ? {}
        : { remoteCode: error.remoteCode }),
      details: {
        ...error.details,
        placed: merged,
        ...(temporary === undefined ? {} : { temporary }),
      },
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
  }
  if (typeof error === "object" && error !== null)
    STAMPS.set(error, {
      placed: merged,
      ...(temporary === undefined ? {} : { temporary }),
    });
  return error;
}

/* -------------------------------------------------------------------------- */
/* Cleanup                                                                     */
/* -------------------------------------------------------------------------- */

/** How long to leave an obligation alone when no retry can fix it. */
export const MANUAL_CLEANUP_RETRY_MS = 24 * 60 * 60_000;

/**
 * Thrown by a cleanup that HQ cannot finish by itself (nothing it may call
 * finds or removes the artefact). The obligation is kept, the operator is told,
 * and the alarm looks again only after `retryAfterMs`: retrying every few
 * minutes would fix nothing.
 */
export class CleanupNotAutomaticError extends CliError {
  readonly retryAfterMs: number = MANUAL_CLEANUP_RETRY_MS;

  constructor(message: string) {
    super("provider_unsupported", message);
    this.name = "CleanupNotAutomaticError";
  }
}
