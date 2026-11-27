// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RestoreView } from "./restore.js";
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

/**
 * The Create backup page *before* a job exists: loading the plan, reviewing it,
 * or the error. Once the confirmation is applied the page is a job page, and
 * `renderRestore` hands it to `renderJobPage` (`views/restore.ts`), which shares
 * the status vocabulary, the progress stream and the operator's verdict with
 * restore jobs. Nothing here renders a job.
 */
export function renderBackupCreate(view: RestoreView): Html {
  const { review } = view;
  const target = review;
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
  const body = html`${target ? html`${endpoint("Site", target.targetUrl)}<p class="field-help">${target.profile}</p>` : false}${review ? html`${accountBackup ? html`<p>The backup contains the whole cPanel account and counts against its disk quota.</p>` : html`<p>A copy of this site’s files and database will be saved with your hosting account. Your site will not be overwritten.</p>`}${target?.provider === "instawp" ? html`<p class="field-help">Saved as an InstaWP Site Version.</p>` : false}${actionBar(submit(accountBackup ? "Create cPanel account backup" : "Create backup", "/_dashboard/backups/apply", { confirmation: review.id, operation: "create" }))}` : view.target.profile ? html`<div${!view.error ? ds.init(post(url("/_dashboard/backups/create-plan", { ...view.target }), { include: [] })) : false}>${view.error ? submit("Try again", "/_dashboard/backups/create-plan", { ...view.target }) : operationStatus("Loading site details…", true)}</div>` : html`<p>Select Create backup from a site’s menu in Sites.</p>`}${target ? technicalDetails(html`<p>Environment: ${target.env}</p>${accountBackup ? false : html`<p>Backup label: ${target.backupId}</p>`}<p>The backup stays with your hosting account, not in Novamira HQ.</p>`) : false}`;
  const recent =
    view.jobs?.filter((item) => item.review.operation === "create") ?? [];
  return html`<section class="page flow-page">${pageHeader("Create backup", { back: { label: "Back to Sites", href: url("/sites") } })}${view.error ? html`<p class="notice danger" role="alert">${view.error}</p>` : false}${panel(body)}${recent.length ? panel(html`${recent.map((item) => html`<p><a${hrefAttr(url("/backup-create", { job: item.review.id }))}>${item.review.targetUrl.replace(/^https?:\/\//i, "")} · ${item.status === "succeeded" ? "Completed" : item.status === "running" ? "In progress" : "Not confirmed"}</a></p>`)}`, { title: "Recent backups" }) : false}</section>`;
}
