// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The tools backed by the durable `HostingOperations` port: environment push,
 * backup restore, Novamira setup and the two job views.
 *
 * Plan tools issue a short-lived, one-use confirmation bound to the planning
 * actor, the OAuth client and the grant; the matching apply tool burns it and
 * **queues** a job, returning `{ jobId, status, created }` at once. Nothing
 * here waits for a provider. Progress is read with `hosting_job_get`. Neither
 * restore nor push accepts provider-native JSON, a URL or a free-form scope:
 * their inputs are exactly the typed arguments below.
 *
 * Scopes: push plan and apply need `hq:push`; restore plan and apply need
 * `hq:restore`; setup needs `hq:setup`; the job views are read-only (`hq:read`)
 * and return the port's redacted `JobView` (no confirmation id, no secret).
 * Planning needs the same scope as applying on purpose: a read-only client
 * cannot even mint a confirmation handle.
 */

import type { JobKindName, SetupInput } from "../../cloudflare/ops-port.js";
import {
  defineTool,
  type McpToolDefinition,
  type McpToolDependencies,
} from "../tool-registry.js";
import {
  nonEmptyString,
  objectSchema,
  optionalBooleanArgument,
  optionalIntegerArgument,
  optionalStringArgument,
  stringArgument,
  booleanArgument,
} from "../tool-schema.js";
import { ENVIRONMENT_ID_PROPERTY, PROFILE_PROPERTY } from "./support.js";
import { CliError } from "../../errors.js";

const JOB_KINDS: readonly JobKindName[] = [
  "setup",
  "push",
  "restore",
  "backup-create",
];

const CONFIRMATION_ID_PROPERTY = (producer: string) =>
  nonEmptyString(`One-use ID returned by ${producer}.`);

const WRITE_TOOL = {
  readOnlyHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

export function operationTools(
  dependencies: McpToolDependencies,
): readonly McpToolDefinition[] {
  const { ops } = dependencies;

  return [
    defineTool({
      name: "hosting_environment_push_plan",
      title: "Review an environment push",
      description:
        "Review a saved app push route and issue a short-lived one-use confirmation ID bound to this grant. The saved source, target and scope cannot be overridden. Nothing is pushed.",
      scope: "hq:push",
      inputSchema: objectSchema(
        {
          route: nonEmptyString(
            "Saved push route name from hosting_push_routes_list.",
          ),
        },
        ["route"],
      ),
      annotations: { ...WRITE_TOOL, destructiveHint: false },
      run: async (args, context) => {
        const plan = await ops.planPush(context.actor, {
          route: stringArgument(args, "route"),
        });
        return {
          confirmationId: plan.confirmationId,
          expiresAt: new Date(plan.expiresAt).toISOString(),
          plan: plan.plan,
        };
      },
    }),
    defineTool({
      name: "hosting_environment_push_apply",
      title: "Confirm and run an environment push",
      description:
        "Apply a one-use push plan through the provider's native environment-push operation. This overwrites the target. It queues a job and returns { jobId, status, created } immediately; poll hosting_job_get. Accepted is not completed.",
      scope: "hq:push",
      inputSchema: objectSchema(
        {
          confirmationId: CONFIRMATION_ID_PROPERTY(
            "hosting_environment_push_plan",
          ),
        },
        ["confirmationId"],
      ),
      annotations: { ...WRITE_TOOL, destructiveHint: true },
      run: (args, context) =>
        ops.applyPush(context.actor, {
          confirmationId: stringArgument(args, "confirmationId"),
        }),
    }),
    defineTool({
      name: "hosting_backup_restore_plan",
      title: "Review a backup restore",
      description:
        "Verify a backup in its target environment's catalog and issue a short-lived one-use recovery confirmation ID bound to this grant. Nothing is restored and no backup is created.",
      scope: "hq:restore",
      inputSchema: objectSchema(
        {
          profile: PROFILE_PROPERTY,
          targetEnvironmentId: nonEmptyString(
            "Environment that will be overwritten.",
          ),
          backupId: nonEmptyString(
            "Backup id from that environment's catalog.",
          ),
          allContent: {
            type: "boolean",
            description:
              "Must be true to acknowledge a complete content overwrite.",
          },
          notifiedUserId: nonEmptyString(
            "Kinsta user id to notify; required only for Kinsta.",
          ),
        },
        ["profile", "targetEnvironmentId", "backupId", "allContent"],
      ),
      annotations: { ...WRITE_TOOL, destructiveHint: false },
      run: async (args, context) => {
        const notifiedUserId = optionalStringArgument(args, "notifiedUserId");
        const plan = await ops.planRestore(context.actor, {
          profile: stringArgument(args, "profile"),
          targetEnvironmentId: stringArgument(args, "targetEnvironmentId"),
          backupId: stringArgument(args, "backupId"),
          allContent: booleanArgument(args, "allContent", false),
          ...(notifiedUserId === undefined ? {} : { notifiedUserId }),
        });
        return {
          confirmationId: plan.confirmationId,
          expiresAt: new Date(plan.expiresAt).toISOString(),
          plan: plan.plan,
        };
      },
    }),
    defineTool({
      name: "hosting_backup_restore_apply",
      title: "Confirm and restore a backup",
      description:
        "Apply a one-use restore plan. This overwrites the target with the selected backup; it does not create another backup. It queues a job and returns { jobId, status, created } immediately; poll hosting_job_get. Accepted is not completed.",
      scope: "hq:restore",
      inputSchema: objectSchema(
        {
          confirmationId: CONFIRMATION_ID_PROPERTY(
            "hosting_backup_restore_plan",
          ),
        },
        ["confirmationId"],
      ),
      annotations: { ...WRITE_TOOL, destructiveHint: true },
      run: (args, context) =>
        ops.applyRestore(context.actor, {
          confirmationId: stringArgument(args, "confirmationId"),
        }),
    }),
    defineTool({
      name: "hosting_novamira_setup",
      title: "Set up Novamira on a site",
      description:
        "Install or update the Novamira plugin on one site environment. Queues a background job and returns { jobId, status, created } immediately (created: false means the same target already has an active job); poll hosting_job_get. aiAbilities: true explicitly activates AI abilities on an existing installation (new installs enable them). temporaryInstaller: true approves the temporary installer cPanel needs without WP Toolkit. Does not authorize WordPress access.",
      scope: "hq:setup",
      inputSchema: objectSchema(
        {
          profile: PROFILE_PROPERTY,
          envId: ENVIRONMENT_ID_PROPERTY,
          aiAbilities: {
            type: "boolean",
            default: false,
            description:
              "Explicitly activate AI abilities on an existing installation.",
          },
          temporaryInstaller: {
            type: "boolean",
            description:
              "Approve the temporary installer (cPanel, directly or through WHM, without WP Toolkit).",
          },
        },
        ["profile", "envId"],
      ),
      // Setup replaces the plugin's files on an existing installation, which is
      // an update, not an addition; it never removes site content.
      annotations: { ...WRITE_TOOL, destructiveHint: true },
      run: (args, context) => {
        const temporaryInstaller = optionalBooleanArgument(
          args,
          "temporaryInstaller",
        );
        const input: SetupInput = {
          profile: stringArgument(args, "profile"),
          envId: stringArgument(args, "envId"),
          aiAbilities: booleanArgument(args, "aiAbilities", false),
          ...(temporaryInstaller === undefined ? {} : { temporaryInstaller }),
        };
        return ops.startSetup(context.actor, input);
      },
    }),
    defineTool({
      name: "hosting_job_get",
      title: "Check a hosting job",
      description:
        "Read one job started by a setup, push or restore apply: status (queued, running, observing, succeeded, failed, needs_verification), a redacted message, and optionally its progress events. Read-only; never contains secrets or confirmation IDs. needs_verification means the outcome is unknown: check the provider before acting again.",
      scope: "hq:read",
      inputSchema: objectSchema(
        {
          jobId: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Job id returned by an apply or setup tool.",
          },
          includeEvents: {
            type: "boolean",
            default: false,
            description: "Include the job's progress events.",
          },
          afterEventId: {
            type: "integer",
            minimum: 0,
            description: "Only events after this event id.",
          },
        },
        ["jobId"],
      ),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      run: async (args, context) => {
        const includeEvents = booleanArgument(args, "includeEvents", false);
        const afterEventId = optionalIntegerArgument(args, "afterEventId");
        const job = await ops.getJob(
          context.actor,
          stringArgument(args, "jobId"),
          {
            includeEvents,
            ...(afterEventId === undefined ? {} : { afterEventId }),
          },
        );
        if (job === undefined) {
          throw new CliError("not_found", "No such job.");
        }
        return job;
      },
    }),
    defineTool({
      name: "hosting_jobs_list",
      title: "List hosting jobs",
      description:
        "List recent setup, push and restore jobs, newest first. Jobs are shared team state: every authorized user sees all of them. Read-only; no secrets or confirmation IDs.",
      scope: "hq:read",
      inputSchema: objectSchema({
        kind: {
          type: "string",
          enum: JOB_KINDS,
          description: "Only jobs of this kind.",
        },
        profile: PROFILE_PROPERTY,
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      run: async (args, context) => {
        const kind = optionalStringArgument(args, "kind") as
          JobKindName | undefined;
        const profile = optionalStringArgument(args, "profile");
        const limit = optionalIntegerArgument(args, "limit");
        return ops.listJobs(context.actor, {
          ...(kind === undefined ? {} : { kind }),
          ...(profile === undefined ? {} : { profile }),
          ...(limit === undefined ? {} : { limit }),
        });
      },
    }),
  ];
}
