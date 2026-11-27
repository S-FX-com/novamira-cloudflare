// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What differs between a push, a restore and a backup creation: the stored
 * plan, what must still match at start, the single mutating request, and the
 * words the operator reads. Everything else is `runners/operation.ts`.
 */

import {
  currentOperationContext,
  runHostingWorkflow,
  withPushHistory,
} from "../../../operation-context.js";
import {
  dispatchBackupRestore,
  pollBackupRestore,
} from "../../../hosting/backup-restore.js";
import {
  dispatchEnvironmentPush,
  pollEnvironmentPush,
} from "../../../hosting/environment-push.js";
import { observeOperation } from "../../../hosting/operations.js";
import { sendGuardedAction } from "../../../hosting/verified-action.js";
import type { ProviderKind } from "../../../config/schema.js";
import { CliError } from "../../../errors.js";
import { canonicalJson } from "../../do/stores/runtime-util.js";
import {
  digestOf,
  parseBackupCreateJobInput,
  parsePushJobInput,
  parseRestoreJobInput,
  type BackupCreateJobInput,
  type PushJobInput,
  type RestoreJobInput,
} from "../payloads.js";
import type { OperationSpec } from "./operation.js";

/** Digest of a hosting profile's configuration (a credential *reference*, never a secret). */
export async function profileDigestOf(
  world: {
    readonly config: { getHostingProfile(name: string): Promise<unknown> };
  },
  name: string,
): Promise<string | undefined> {
  const profile = await world.config.getHostingProfile(name);
  return profile === undefined ? undefined : digestOf(profile);
}

/* -------------------------------------------------------------------------- */
/* Push                                                                        */
/* -------------------------------------------------------------------------- */

export const pushSpec: OperationSpec<PushJobInput> = {
  kind: "push",
  workflow: false,
  messages: {
    starting: "Push is starting. Waiting for the hosting provider.",
    accepted:
      "The hosting provider accepted the push. Waiting for it to finish; accepted is not completed.",
    completed: "Push completed according to the hosting provider.",
    failed: "The provider reported that the push failed.",
    pending: "The provider reports that this push is still in progress.",
    couldNotCheck:
      "The previous operation could not be checked. Its status may no longer be available, or the account may be unreachable. Check your hosting account before starting another push.",
    noOperation:
      "The provider did not supply a verifiable operation for the push. The request may already have taken effect. Check your hosting account before starting another push.",
  },
  parse: parsePushJobInput,
  profileOf: (input) => input.route.hostingProfile,
  windowMs: (world) => world.observeWindowMs.push,

  async verifyUnchanged(world, input) {
    const live = await world.config.getSavedPush(input.route.name);
    if (
      live === undefined ||
      canonicalJson(live) !== canonicalJson(input.route)
    )
      return "The push changed after planning. Review a new plan.";
    const digest = await profileDigestOf(world, input.route.hostingProfile);
    if (digest !== input.profileDigest)
      return "The hosting account changed after planning. Review a new plan.";
    return undefined;
  },

  async dispatch({ clients, input, job, signal }) {
    const plan = input.plan;
    const route = input.route;
    const { push } = await withPushHistory(
      {
        pushJobId: job.id,
        pushName: route.name,
        sourceUrl:
          route.sourceEnvDomain ??
          plan.source.primaryDomain ??
          route.sourceEnvId,
        targetUrl:
          route.targetEnvDomain ??
          plan.target.primaryDomain ??
          route.targetEnvId,
      },
      () => dispatchEnvironmentPush(clients.client, plan, { signal }),
    );
    return push;
  },

  poll: (client, input, operationId) =>
    pollEnvironmentPush(client, input.plan, operationId),
};

/* -------------------------------------------------------------------------- */
/* Restore                                                                     */
/* -------------------------------------------------------------------------- */

export const restoreSpec: OperationSpec<RestoreJobInput> = {
  kind: "restore",
  workflow: true,
  messages: {
    starting: "Restore is starting. Waiting for the hosting provider.",
    accepted:
      "The hosting provider accepted the restore. Waiting for it to finish; accepted is not completed.",
    completed: "Your backup has been restored.",
    failed: "The provider reported that the restore failed.",
    pending: "The provider reports that this restore is still in progress.",
    couldNotCheck:
      "The restore could not be checked. Its status may no longer be available, or the account may be unreachable. Check the site and your hosting account before trying again.",
    noOperation:
      "The provider did not supply a verifiable operation for the restore. It may already be running. Check the site and your hosting account before trying again.",
  },
  parse: parseRestoreJobInput,
  profileOf: (input) => input.profile,
  windowMs: (world) => world.observeWindowMs.restore,

  async verifyUnchanged(world, input) {
    const digest = await profileDigestOf(world, input.profile);
    return digest === input.profileDigest
      ? undefined
      : "The hosting account changed after confirmation. Review a new plan.";
  },

  async dispatch({ world, clients, input, job, signal }) {
    // The journal workflow stays `running` through the observe phase; the poll
    // that reaches a verdict closes it. `runHostingWorkflow` would close it when
    // this function returns, which would mark an unconfirmed restore succeeded.
    return runHostingWorkflow("backup-restore", async () => {
      const context = currentOperationContext();
      if (context !== undefined) world.jobs.attachWorkflow(job.id, context.id);
      try {
        const { restore } = await dispatchBackupRestore(
          clients.client,
          input.plan,
          { signal },
        );
        return restore;
      } finally {
        // Nothing may close the workflow on the way out of this function.
        context?.observers.clear();
      }
    });
  },

  poll: (client, input, operationId) =>
    pollBackupRestore(client, input.plan, operationId),
};

/* -------------------------------------------------------------------------- */
/* Backup creation                                                             */
/* -------------------------------------------------------------------------- */

export const backupCreateSpec: OperationSpec<BackupCreateJobInput> = {
  kind: "backup-create",
  workflow: false,
  messages: {
    starting: "Backup is starting. Waiting for the hosting provider.",
    accepted:
      "The hosting provider accepted the backup. Waiting for it to finish; accepted is not completed.",
    completed: "Your backup is ready.",
    failed: "The provider reported that the backup failed.",
    pending: "The provider reports that this backup is still in progress.",
    couldNotCheck:
      "The backup could not be checked. Open the backup list and check before creating another one.",
    noOperation:
      "The hosting provider started the backup but returns nothing to track it by. Open the backup list and confirm the new backup appeared before creating another one.",
  },
  parse: parseBackupCreateJobInput,
  profileOf: (input) => input.profile,
  windowMs: (world) => world.observeWindowMs.backup,

  async verifyUnchanged(world, input) {
    const digest = await profileDigestOf(world, input.profile);
    return digest === input.profileDigest
      ? undefined
      : "The hosting account changed after confirmation. Review a new plan.";
  },

  async dispatch({ clients, input, signal }) {
    if (clients.client.provider !== (input.provider as ProviderKind))
      throw new CliError(
        "conflict",
        "The backup plan belongs to a different provider.",
      );
    // `wait: false`: a provider that would otherwise block for minutes (cPanel,
    // WHM) starts the backup and answers at once; the alarm never sits in one
    // provider call. Providers that return an operation id are observed.
    return sendGuardedAction(
      clients.client,
      {
        kind: "create-backup",
        envId: input.envId,
        body: { tag: input.tag },
        wait: false,
        signal,
      },
      signal,
    );
  },

  poll: (client, _input, operationId) => observeOperation(client, operationId),
};
