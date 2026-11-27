// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The pieces the setup, push and restore pages share for a durable job: the
 * status vocabulary, the event list, the re-armed progress stream and the
 * operator's "I checked the provider" action.
 *
 * **Statuses are the job store's, not the old registries'.** A job is `queued`,
 * `running`, `observing`, `succeeded`, `failed` or `needs_verification`. The two
 * the old pages never had are the point:
 *
 * - `observing`: the provider accepted the request and HQ is waiting for it to
 *   finish. **Accepted is not completed**, and the page says so out loud.
 * - `needs_verification`: HQ cannot tell whether the provider applied the
 *   request (a crash, a timeout, a provider that returned nothing to track it
 *   by). Nothing was or will be re-sent. The page says what to look at in the
 *   hosting account and gives an operator one explicit, confirmed action to
 *   record what they found.
 *
 * **The progress stream is finite and re-armed.** A Durable Object request
 * cannot be held open for a job that may run for hours, so each stream ends
 * after at most {@link JOB_STREAM_MAX_MS}. Its last patch re-renders the stream's
 * host element with `rev` one higher. Datastar re-applies a `data-*` attribute
 * whose value changed (its mutation observer calls the plugin again), so a new
 * `data-init` URL starts the next stream, while an unchanged one would not. See
 * `handlers/job-stream.ts`.
 */

import type { JobKindName, JobStatusName } from "../../cloudflare/ops-port.js";
import * as ds from "../datastar.js";
import { confirmThen, getStream, post } from "../expr.js";
import { html, classAttr, url, type Attr, type Html } from "../html.js";
import type { SignalPath } from "../signals.js";
import { actionBar, actionButton } from "./components.js";
import { statusClass, type NoticeLevel } from "./types.js";

/** The longest one progress stream stays open. */
export const JOB_STREAM_MAX_MS = 25_000;

/** `queued`, `running` and `observing` are all "still going". */
export function isActiveStatus(status: JobStatusName): boolean {
  return status === "queued" || status === "running" || status === "observing";
}

/** The job will not change by itself any more (an operator may still settle `needs_verification`). */
export function isSettledStatus(status: JobStatusName): boolean {
  return status === "succeeded" || status === "failed";
}

/**
 * Whether the page should keep a progress stream open for this status. An
 * unconfirmed job is only worth watching when something can still settle it
 * (`pollable`: it has a provider operation the alarm keeps reading); one that
 * waits for an operator never changes by itself.
 */
export function wantsStream(status: JobStatusName, pollable = false): boolean {
  return (
    isActiveStatus(status) || (status === "needs_verification" && pollable)
  );
}

export const STATUS_LEVELS: Readonly<Record<JobStatusName, NoticeLevel>> = {
  queued: "warn",
  running: "warn",
  observing: "warn",
  succeeded: "ok",
  failed: "danger",
  needs_verification: "warn",
};

/** Short pill text. */
export const STATUS_PILL: Readonly<Record<JobStatusName, string>> = {
  queued: "queued",
  running: "running",
  observing: "waiting for provider",
  succeeded: "done",
  failed: "failed",
  needs_verification: "check needed",
};

/**
 * `data-init` for a progress stream. `rev` is part of the URL so that a re-armed
 * stream is a *different* attribute value; the server bumps it on every re-arm.
 */
export function streamInit(
  path: string,
  params: Readonly<Record<string, string | undefined>>,
  rev: number,
): Attr {
  return ds.init(
    getStream(url(path, { ...params, rev: String(rev) }), { include: [] }),
  );
}

/** `HH:MM:SS`, en-US (the dashboard's copy is English). */
function eventTime(millis: number): string {
  return new Date(millis).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

export interface ProgressEvent {
  readonly at: number;
  readonly level: "info" | "ok" | "warn" | "error";
  readonly message: string;
}

const EVENT_LEVELS: Readonly<Record<ProgressEvent["level"], NoticeLevel>> = {
  info: "neutral",
  ok: "ok",
  warn: "warn",
  error: "danger",
};

/** Newest first, like the setup page always did. */
export function renderEvents(
  events: readonly ProgressEvent[],
  emptyText = "Waiting for progress.",
): Html {
  return html`<ol class="events">${
    events.length === 0
      ? html`<li><time></time><span class="event-level">info</span><span>${emptyText}</span></li>`
      : [...events]
          .reverse()
          .map(
            (event) =>
              html`<li><time>${eventTime(event.at)}</time><span${classAttr(
                "event-level",
                statusClass(EVENT_LEVELS[event.level]),
              )}>${event.level}</span><span>${event.message}</span></li>`,
          )
  }</ol>`;
}

/** The route the operator's verdict is posted to. */
export const JOB_RESOLVE_PATH = "/_dashboard/jobs/resolve";

/**
 * The `needs_verification` block: what happened, what to look at, and the two
 * confirmed actions that record what the operator found. Nothing here re-sends
 * anything; it only settles the job's record (and releases the target a push
 * was holding).
 */
export function renderNeedsVerification(options: {
  readonly jobId: string;
  readonly kind: JobKindName;
  /** What HQ could not confirm, in one sentence. */
  readonly summary: string;
  /** What to open at the provider, in one sentence. */
  readonly check: string;
  /** Signal path for the buttons' busy state (a form that already exists on the page). */
  readonly busy: SignalPath;
  /** The provider operation, when one exists. */
  readonly operationId?: string;
}): Html {
  const verdict = (
    outcome: "succeeded" | "failed",
    label: string,
    question: string,
  ): Html =>
    actionButton({
      label,
      action: confirmThen(
        question,
        post(
          url(JOB_RESOLVE_PATH, {
            job: options.jobId,
            outcome,
            kind: options.kind,
          }),
          { include: [] },
        ),
      ),
      busy: options.busy,
      pending: "Recording…",
      tone: "secondary",
    });
  return html`<div class="notice warn" role="alert"><p><strong>Not confirmed.</strong> ${options.summary}</p><p>${options.check}</p><p class="field-help">Novamira HQ did not and will not send it again. After you have checked, record what you found.${
    options.operationId === undefined
      ? ""
      : ` Provider operation: ${options.operationId}.`
  }</p>${actionBar(html`${verdict("succeeded", "It completed", "Record that this completed at the hosting provider?")}${verdict("failed", "It did not happen", "Record that this did not happen at the hosting provider? You will be able to start it again.")}`)}</div>`;
}
