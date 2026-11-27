// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RestoreView } from "./restore.js";
import { jobWord } from "./restore.js";
import type { RestoreJob } from "../services/restore.js";
import { html, hrefAttr, url, type Html } from "../html.js";
import * as ds from "../datastar.js";
import { post } from "../expr.js";
import { cpanelFamily } from "../../hosting/types.js";

import {
  pageHeader,
  actionButton,
  panel,
  actionBar,
  operationStatus,
  technicalDetails,
  endpoint,
} from "./components.js";
import {
  isActiveStatus,
  renderEvents,
  renderNeedsVerification,
  streamInit,
  wantsStream,
} from "./job-progress.js";

/** What the backup page tells the operator, by job status. */
function backupSentence(job: RestoreJob): string {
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

export function renderBackupCreate(view: RestoreView): Html {
  const { job, review } = view;
  const target = job?.review ?? review;
  const running = job !== undefined && isActiveStatus(job.status);
  // cPanel and WHM back up the whole account, not the site.
  const accountBackup = cpanelFamily(target?.provider ?? "");
  const submit = (
    label: string,
    endpoint: string,
    params: Record<string, string>,
  ) =>
    actionButton({
      label,
      action: post(url(endpoint, params), { include: [] }),
      busy: "restoreForm.submitting",
      pending: "Please wait…",
    });
  const title = job
    ? running
      ? "Creating backup…"
      : job.status === "succeeded"
        ? "Backup completed"
        : job.status === "failed"
          ? "Backup failed"
          : "Backup not confirmed"
    : "Create backup";
  const body = html`${target ? html`${endpoint("Site", target.targetUrl)}<p class="field-help">${target.profile}</p>` : false}${job ? html`${operationStatus(backupSentence(job), running)}${job.status === "needs_verification" ? renderNeedsVerification({ jobId: job.review.id, kind: "backup-create", summary: job.message, check: "Open the backup list for this environment and check whether a new backup appeared before creating another one.", busy: "restoreForm.submitting", ...(job.operationId === undefined ? {} : { operationId: job.operationId }) }) : false}${actionBar(html`<a class="button secondary"${hrefAttr(url(accountBackup ? "/hosting-tools" : "/backup-restore", { profile: job.review.profile, site: job.review.site, env: job.review.env }))}>View backups</a><a${hrefAttr(url("/hosting-activity", { profile: job.review.profile }))}>View history</a>`)}` : review ? html`${accountBackup ? html`<p>The backup contains the whole cPanel account and counts against its disk quota.</p>` : html`<p>A copy of this site’s files and database will be saved with your hosting account. Your site will not be overwritten.</p>`}${target?.provider === "instawp" ? html`<p class="field-help">Saved as an InstaWP Site Version.</p>` : false}${actionBar(submit(accountBackup ? "Create cPanel account backup" : "Create backup", "/_dashboard/backups/apply", { confirmation: review.id, operation: "create" }))}` : view.target.profile ? html`<div${!view.error ? ds.init(post(url("/_dashboard/backups/create-plan", { ...view.target }), { include: [] })) : false}>${view.error ? submit("Try again", "/_dashboard/backups/create-plan", { ...view.target }) : operationStatus("Loading site details…", true)}</div>` : html`<p>Select Create backup from a site’s menu in Sites.</p>`}${target ? technicalDetails(html`<p>Environment: ${target.env}</p>${accountBackup ? false : html`<p>Backup label: ${target.backupId}</p>`}<p>The backup stays with your hosting account, not in Novamira HQ.</p>${job?.events === undefined ? false : renderEvents(job.events)}`) : false}`;
  const recent =
    view.jobs?.filter((item) => item.review.operation === "create") ?? [];
  return html`<section class="page flow-page"${job !== undefined && wantsStream(job.status, job.operationId !== undefined) ? streamInit("/_dashboard/backups/status", { job: job.review.id, operation: "create" }, job.streamRev ?? 0) : false}>${pageHeader(title, { back: { label: "Back to Sites", href: url("/sites") } })}${view.error ? html`<p class="notice danger" role="alert">${view.error}</p>` : false}${panel(body)}${recent.length ? panel(html`${recent.map((item) => html`<p><a${hrefAttr(url("/backup-create", { job: item.review.id }))}>${item.review.targetUrl.replace(/^https?:\/\//i, "")} · ${jobWord(item.status)}</a></p>`)}`, { title: "Recent backups" }) : false}</section>`;
}
