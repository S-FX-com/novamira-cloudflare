// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  RestoreCatalog,
  RestoreJob,
  RestoreReview,
  RestoreTarget,
} from "../services/restore.js";
import { cpanelFamily } from "../../hosting/types.js";
import { html, hrefAttr, attr, url, type Html } from "../html.js";
import * as ds from "../datastar.js";
import { post, signal, not, or } from "../expr.js";
import { renderBackupCreate } from "./backup-create.js";
import {
  isActiveStatus,
  renderEvents,
  renderNeedsVerification,
  streamInit,
  wantsStream,
} from "./job-progress.js";

export interface RestoreView {
  readonly create?: boolean;
  readonly target: RestoreTarget;
  readonly catalog?: RestoreCatalog;
  readonly review?: RestoreReview;
  readonly job?: RestoreJob;
  readonly jobs?: readonly RestoreJob[];
  readonly error?: string;
}
import {
  pageHeader,
  actionButton,
  panel,
  endpoint,
  field,
  actionBar,
  technicalDetails,
  operationStatus,
  confirmationCheckbox,
} from "./components.js";

/** What the restore page tells the operator, by job status. */
export function restoreSentence(job: RestoreJob): string {
  switch (job.status) {
    case "queued":
      return "Your restore is queued and starts within a few seconds. You can close this page: the job keeps running.";
    case "running":
      return "Sending the restore to your hosting provider. You can close this page: the job keeps running.";
    case "observing":
      return "The hosting provider accepted the restore. Accepted is not completed: Novamira HQ keeps checking until the provider reports it finished. You can close this page.";
    case "succeeded":
      return "Your backup has been restored.";
    case "failed":
      return "The restore did not complete. Check the site and your hosting account; no backup was created and nothing is retried automatically.";
    case "needs_verification":
      return "Novamira HQ could not confirm whether the restore completed. Check the site and your hosting account before trying again; the restore may still be running.";
  }
}

/** One word for the recent-jobs list. */
export function jobWord(status: RestoreJob["status"]): string {
  switch (status) {
    case "succeeded":
      return "Completed";
    case "failed":
      return "Failed";
    case "needs_verification":
      return "Not confirmed";
    default:
      return "In progress";
  }
}

/** What the backup page tells the operator, by job status. */
export function backupSentence(job: RestoreJob): string {
  switch (job.status) {
    case "queued":
      return "Your backup is queued and starts within a few seconds. You can close this page: the job keeps running.";
    case "running":
      return "Asking your hosting provider to create the backup. You can close this page: the job keeps running.";
    case "observing":
      return "The hosting provider accepted the backup. Accepted is not completed: Novamira HQ keeps checking until the provider reports it finished.";
    case "succeeded":
      return "Your backup is ready.";
    case "failed":
      return "The provider reported that the backup failed. Nothing was changed on the site.";
    case "needs_verification":
      return "Novamira HQ could not confirm whether the backup was created. Open the backup list and check before creating another one.";
  }
}

function jobTitle(job: RestoreJob): string {
  const create = job.review.operation === "create";
  switch (job.status) {
    case "succeeded":
      return create ? "Backup completed" : "Restore completed";
    case "failed":
      return create ? "Backup failed" : "Restore failed";
    case "needs_verification":
      return create ? "Backup not confirmed" : "Restore not confirmed";
    default:
      return create ? "Creating backup…" : "Restoring backup…";
  }
}

/**
 * A restore or a Create-backup job, whatever its status. Lives here (not in
 * `backup-create.ts`) because both kinds share the status vocabulary, the
 * progress stream and the operator's verdict.
 */
function renderJobPage(view: RestoreView, job: RestoreJob): Html {
  const create = job.review.operation === "create";
  const kind = create ? "backup-create" : "restore";
  // cPanel and WHM back up the whole account, not the site.
  const accountBackup = create && cpanelFamily(job.review.provider ?? "");
  const stream = wantsStream(job.status, job.operationId !== undefined)
    ? streamInit(
        "/_dashboard/backups/status",
        { job: job.review.id, operation: create ? "create" : "restore" },
        job.streamRev ?? 0,
      )
    : false;
  const links = create
    ? html`<a class="button secondary"${hrefAttr(url(accountBackup ? "/hosting-tools" : "/backup-restore", { profile: job.review.profile, site: job.review.site, env: job.review.env }))}>View backups</a><a${hrefAttr(url("/hosting-activity", { profile: job.review.profile }))}>View history</a>`
    : html`<a class="button secondary"${hrefAttr(url("/sites"))}>Back to Sites</a><a${hrefAttr(url("/hosting-activity", { profile: job.review.profile }))}>View history</a>`;
  const body = html`<div${stream}></div>${endpoint("Site", job.review.targetUrl)}${operationStatus(create ? backupSentence(job) : restoreSentence(job), isActiveStatus(job.status))}${
    job.status === "needs_verification"
      ? renderNeedsVerification({
          jobId: job.review.id,
          kind,
          summary: job.message,
          check: create
            ? "Open the backup list for this environment and check whether a new backup appeared before creating another one."
            : "Open the site and your hosting account's backup or restore activity for this environment: did the restore of this backup run? Check before trying again.",
          busy: "restoreForm.submitting",
          ...(job.operationId === undefined
            ? {}
            : { operationId: job.operationId }),
        })
      : false
  }${actionBar(links)}${technicalDetails(html`<p>Hosting account: ${job.review.profile}</p><p>Environment: ${job.review.env}</p>${create ? (accountBackup ? false : html`<p>Backup label: ${job.review.backupId}</p>`) : html`<p>Backup: ${job.review.backupId}</p>`}${job.startedBy === undefined ? false : html`<p>Started by: ${job.startedBy}</p>`}${job.events === undefined ? false : renderEvents(job.events)}`)}`;
  const recent = (view.jobs ?? []).filter(
    (item) => (item.review.operation === "create") === create,
  );
  return html`<section class="page flow-page">${pageHeader(jobTitle(job), { back: { label: "Back to Sites", href: url("/sites") } })}${view.error ? html`<p class="notice danger" role="alert">${view.error}</p>` : false}${panel(body)}${recent.length ? panel(html`${recent.map((item) => html`<p><a${hrefAttr(url(create ? "/backup-create" : "/backup-restore", { job: item.review.id }))}>${item.review.targetUrl.replace(/^https?:\/\//i, "")} · ${jobWord(item.status)}</a></p>`)}`, { title: create ? "Recent backups" : "Recent restores" }) : false}</section>`;
}

export function renderRestore(view: RestoreView): Html {
  if (view.job) return renderJobPage(view, view.job);
  if (view.create || view.review?.operation === "create")
    return renderBackupCreate(view);
  const submit = (
    label: string,
    endpoint: string,
    params: Record<string, string>,
    form = false,
  ) =>
    actionButton({
      label,
      action: post(url(endpoint, params), {
        include: form ? ["restoreForm"] : [],
      }),
      busy: "restoreForm.submitting",
      pending: "Please wait…",
      ...(form
        ? {
            disabled: or(
              not(signal("restoreForm.allContent")),
              not(signal("restoreForm.backupId")),
              ...(view.catalog?.provider === "kinsta"
                ? [not(signal("restoreForm.notifiedUserId"))]
                : []),
            ),
          }
        : {}),
    });
  let body: Html;
  const { review, catalog } = view;
  if (review) {
    body = html`${endpoint("Site to restore", review.targetUrl, true)}<p>Backup: ${review.backupId}</p><p class="notice warn">All files and the database on this site will be overwritten. No new backup will be created by HQ.</p>${actionBar(submit("Confirm and restore", "/_dashboard/backups/apply", { confirmation: review.id }))}${technicalDetails(html`<p>Hosting account: ${review.profile}</p><p>Environment: ${review.env}</p><p>Confirmation expires: ${new Date(review.expiresAt).toISOString()}</p>`)}`;
  } else if (catalog) {
    body = html`${endpoint("Site", catalog.targetUrl)}${catalog.backups.length ? html`${field("Backup to restore", html`<select id="restore-backup"${ds.bind("restoreForm.backupId")}><option value="">Select a backup</option>${catalog.backups.map((backup) => html`<option${attr("value", backup.id)}>${backup.label}</option>`)}</select>`)}${catalog.provider === "kinsta" ? field("Kinsta user ID to notify", html`<input id="restore-user" type="text"${ds.bind("restoreForm.notifiedUserId")}>`, "Kinsta requires the ID of the user who will receive the restore notification.") : false}${confirmationCheckbox("I understand that all files and the database on this destination will be overwritten.", "restoreForm.allContent")}<p>Creating a backup is a separate action. HQ does not create one before restoring.</p>${actionBar(submit("Continue", "/_dashboard/backups/plan", { ...catalog.target }, true))}` : operationStatus("No backups are available to restore for this site.")}${technicalDetails(html`<p>Hosting account: ${catalog.target.profile}</p><p>Environment: ${catalog.target.env}</p>`)}`;
  } else {
    body = html`${view.target.profile ? html`<div${!view.error ? ds.init(post(url("/_dashboard/backups/catalog", { ...view.target }), { include: [] })) : false}>${view.error ? submit("Try again", "/_dashboard/backups/catalog", { ...view.target }) : operationStatus("Loading available backups…", true)}</div>` : html`<p>Select Restore backup from a site’s menu in Sites.</p>`}`;
  }
  const title = review ? "Confirm restore" : "Restore backup";
  const recent =
    view.jobs?.filter((item) => item.review.operation !== "create") ?? [];
  return html`<section class="page flow-page">${pageHeader(title, { back: { label: "Back to Sites", href: url("/sites") } })}${view.error ? html`<p class="notice danger" role="alert">${view.error}</p>` : false}${panel(body)}${recent.length ? panel(html`${recent.map((item) => html`<p><a${hrefAttr(url("/backup-restore", { job: item.review.id }))}>${item.review.targetUrl.replace(/^https?:\/\//i, "")} · ${jobWord(item.status)}</a></p>`)}`, { title: "Recent restores" }) : false}</section>`;
}
