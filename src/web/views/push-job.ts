// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PushJob } from "../services/push-execution.js";
import * as ds from "../datastar.js";
import { getStream } from "../expr.js";
import { html, hrefAttr, url, type Html } from "../html.js";

import {
  pageHeader,
  panel,
  endpoint,
  operationStatus,
  technicalDetails,
  actionBar,
  actionButton,
} from "./components.js";
import {
  isActiveStatus,
  renderEvents,
  renderNeedsVerification,
  streamInit,
  wantsStream,
} from "./job-progress.js";

const LABELS: Record<PushJob["status"], string> = {
  queued: "Push queued",
  running: "Push in progress",
  observing: "Push accepted, waiting for the provider",
  succeeded: "Push completed",
  failed: "Push failed",
  needs_verification: "Check previous push",
};

function elapsed(job: PushJob): Html {
  if (job.status === "needs_verification")
    return html`<span>Started <span${ds.checkedAt(job.startedAt)}>${new Date(job.startedAt).toLocaleDateString("en-GB")}</span> · outcome unconfirmed</span>`;
  const active = isActiveStatus(job.status);
  const label = active
    ? "In progress for"
    : job.finishedAt === null
      ? "Started"
      : "Observed duration";
  const seconds = Math.max(
    0,
    Math.floor(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000),
  );
  return html`<span>${label} <span${ds.jobStartedAt(job.startedAt)}${ds.jobFinishedAt(job.finishedAt)}>${Math.floor(seconds / 60)} min ${seconds % 60} s</span>${job.finishedAt === null && !active ? " ago · status to verify" : false}</span>`;
}

/** What the operator is told while a push is not finished. "Accepted is not completed." */
function progressNote(job: PushJob): Html | false {
  switch (job.status) {
    case "queued":
      return html`<p class="field-help">The push is queued and starts within a few seconds. You can close this page: the job keeps running and its result is saved.</p>`;
    case "running":
      return html`<p class="field-help">Novamira HQ is sending the push to the hosting provider. You can close this page: the job keeps running.</p>`;
    case "observing":
      return html`<p class="field-help"><strong>Accepted is not completed.</strong> The hosting provider accepted this push and Novamira HQ keeps checking until the provider reports it finished. You can close this page: the check continues and its result is saved.</p>`;
    default:
      return false;
  }
}

export function renderPushJob(job: PushJob): Html {
  const plan = job.confirmation;
  const active = isActiveStatus(job.status);
  const unverified = job.status === "needs_verification";
  const actions = actionBar(
    html`${active || unverified ? actionButton({ label: "Check result", action: getStream(url("/_dashboard/pushes/status", { job: plan.id, refresh: "1" }), { include: [] }), busy: "pushForm.submitting", pending: "Checking…" }) : false}<a class="button secondary"${hrefAttr(url("/hosting-activity"))}>View history</a>`,
  );
  const body = panel(
    html`${operationStatus(job.message, active)}<p>${elapsed(job)}</p>${endpoint("Copy from", plan.sourceUrl)}${endpoint("Destination", plan.targetUrl, true)}<p>Content: ${plan.scope}</p>${progressNote(job)}${unverified ? renderNeedsVerification({ jobId: plan.id, kind: "push", summary: job.message, check: `Open ${plan.profile === "" ? "your hosting provider" : "the hosting account"} and check the activity of ${plan.targetUrl.replace(/^https?:\/\//i, "")}: did the push from ${plan.sourceUrl.replace(/^https?:\/\//i, "")} run? Until it is settled, no other push to this destination can start.`, busy: "pushForm.submitting", ...(job.operationId === undefined ? {} : { operationId: job.operationId }) }) : false}${actions}${technicalDetails(html`<p>Source: ${plan.source}</p><p>Destination: ${plan.target}</p><p>Started: ${new Date(job.startedAt).toISOString()}</p>${job.startedBy === undefined ? false : html`<p>Started by: ${job.startedBy}</p>`}${job.operationId ? html`<p>Operation: ${job.operationId}</p>` : false}${job.events === undefined ? false : renderEvents(job.events)}`)}`,
  );
  return html`<section class="page flow-page"${wantsStream(job.status, job.operationId !== undefined) ? streamInit("/_dashboard/pushes/status", { job: plan.id }, job.streamRev ?? 0) : false}>${pageHeader(LABELS[job.status], { back: { label: "All pushes", href: url("/push") } })}${body}</section>`;
}

export function renderPushJobs(jobs: readonly PushJob[]): Html | false {
  if (jobs.length === 0) return false;
  return panel(
    html`${jobs.map((job) => {
      const known = ![
        job.confirmation.sourceUrl,
        job.confirmation.targetUrl,
      ].some((value) => value.includes("(name unavailable)"));
      const date =
        new Date(job.startedAt).toISOString().replace("T", " ").slice(0, 16) +
        " UTC";
      return html`<article class="push-job-link"><strong>${known ? `${job.confirmation.sourceUrl.replace(/^https?:\/\//i, "")} → ${job.confirmation.targetUrl.replace(/^https?:\/\//i, "")}` : `Push · ${date}`}</strong><small>${known ? `${date} · ` : ""}${job.confirmation.profile}</small><span>${job.status === "needs_verification" ? "Outcome not verified" : LABELS[job.status]}</span><a class="text-link"${hrefAttr(url("/push", { job: job.confirmation.id }))}>${job.status === "needs_verification" ? "Check result" : "View push"}</a></article>`;
    })}`,
    {
      title: "Push history",
      description: "Previous pushes, with the site details saved at the time.",
    },
  );
}
