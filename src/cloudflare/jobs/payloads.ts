// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The plain-data payloads that cross a confirmation or a job row.
 *
 * Nothing here is a live object: a plan is JSON that the runner turns back into
 * a provider client and a fresh `prepare*` run when the job starts. Because the
 * payload comes back out of SQLite it is re-validated structurally before use;
 * a row that does not look like what this module wrote fails the job instead of
 * being half-trusted.
 */

import { createHash } from "node:crypto";

import { isProviderKind, type SavedPush } from "../../config/schema.js";
import type { BackupRestorePlan } from "../../hosting/backup-restore.js";
import type { EnvironmentPushPlan } from "../../hosting/environment-push.js";
import { asRecord } from "../../json.js";
import { canonicalJson } from "../do/stores/runtime-util.js";
import type { SetupInput } from "../ops-port.js";

export const PAYLOAD_VERSION = 1;

/** A stable digest of any JSON value (key order does not matter). */
export function digestOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export interface PushJobInput {
  readonly version: typeof PAYLOAD_VERSION;
  /** The saved route exactly as it was when the plan was made. */
  readonly route: SavedPush;
  /** Digest of the hosting profile's configuration at plan time (no secret in it). */
  readonly profileDigest: string;
  readonly plan: EnvironmentPushPlan;
}

export interface RestoreJobInput {
  readonly version: typeof PAYLOAD_VERSION;
  readonly profile: string;
  readonly profileDigest: string;
  readonly plan: BackupRestorePlan;
}

export interface BackupCreateJobInput {
  readonly version: typeof PAYLOAD_VERSION;
  readonly profile: string;
  readonly profileDigest: string;
  readonly provider: string;
  readonly envId: string;
  readonly siteId: string;
  /** The provider-side label of the backup. */
  readonly tag: string;
}

export interface SetupJobInput extends SetupInput {
  readonly version: typeof PAYLOAD_VERSION;
}

function str(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function bool(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function environmentOk(value: unknown): boolean {
  const record = asRecord(value);
  return (
    record !== undefined &&
    str(record, "id") !== undefined &&
    typeof record.name === "string" &&
    typeof record.displayName === "string"
  );
}

export function parsePushJobInput(value: unknown): PushJobInput | undefined {
  const record = asRecord(value);
  const route = asRecord(record?.route);
  const plan = asRecord(record?.plan);
  if (
    record?.version !== PAYLOAD_VERSION ||
    route === undefined ||
    plan === undefined ||
    str(record, "profileDigest") === undefined ||
    str(route, "name") === undefined ||
    str(route, "hostingProfile") === undefined ||
    str(route, "siteId") === undefined ||
    str(route, "sourceEnvId") === undefined ||
    str(route, "targetEnvId") === undefined ||
    !isProviderKind(plan.provider) ||
    str(plan, "siteId") === undefined ||
    !environmentOk(plan.source) ||
    !environmentOk(plan.target) ||
    bool(plan, "database") === undefined ||
    bool(plan, "allFiles") === undefined ||
    bool(plan, "searchReplace") === undefined ||
    !Array.isArray(plan.files)
  )
    return undefined;
  return value as PushJobInput;
}

export function parseRestoreJobInput(
  value: unknown,
): RestoreJobInput | undefined {
  const record = asRecord(value);
  const plan = asRecord(record?.plan);
  if (
    record?.version !== PAYLOAD_VERSION ||
    plan === undefined ||
    str(record, "profile") === undefined ||
    str(record, "profileDigest") === undefined ||
    !isProviderKind(plan.provider) ||
    str(plan, "targetEnvironmentId") === undefined ||
    str(plan, "backupId") === undefined ||
    plan.scope !== "all-content"
  )
    return undefined;
  return value as RestoreJobInput;
}

export function parseBackupCreateJobInput(
  value: unknown,
): BackupCreateJobInput | undefined {
  const record = asRecord(value);
  if (
    record?.version !== PAYLOAD_VERSION ||
    str(record, "profile") === undefined ||
    str(record, "profileDigest") === undefined ||
    str(record, "provider") === undefined ||
    str(record, "envId") === undefined ||
    str(record, "siteId") === undefined ||
    str(record, "tag") === undefined
  )
    return undefined;
  return value as BackupCreateJobInput;
}

export function parseSetupJobInput(value: unknown): SetupJobInput | undefined {
  const record = asRecord(value);
  if (
    record?.version !== PAYLOAD_VERSION ||
    str(record, "profile") === undefined ||
    str(record, "envId") === undefined ||
    bool(record, "aiAbilities") === undefined
  )
    return undefined;
  return value as SetupJobInput;
}
