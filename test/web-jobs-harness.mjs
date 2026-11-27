// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Fixtures for the web-jobs-*.test.mjs files and the ported web-setup,
 * web-restore and push-history tests. Not a test itself.
 *
 * The dashboard handlers are driven directly: a recording `SseStream`, a
 * synthesized `DashboardRequest`, and a `RouteContext` over the REAL durable
 * services and engine from `cloudflare-jobs-harness.mjs`. No HTTP server, no
 * file-backed store.
 */

import { renderHtml } from "../dist/web/html.js";
import { createPushExecutionService } from "../dist/web/services/push-execution.js";
import { createRestoreService } from "../dist/web/services/restore.js";
import { createSetupJobService } from "../dist/web/services/setup-jobs.js";
import {
  human,
  jobsWorld,
  makeProvider,
  ROUTE,
} from "./cloudflare-jobs-harness.mjs";

export const TOKEN = "d".repeat(64);
export { human, ROUTE, makeProvider };

/** A `SseStream` that records what the handler painted. */
export function recordingStream() {
  const stream = {
    patches: [],
    signals: [],
    closed: false,
    patchElements(markup, target) {
      stream.patches.push({
        selector: target.selectorId,
        mode: target.mode,
        html: renderHtml(markup),
      });
    },
    patchSignals(values) {
      stream.signals.push(values);
    },
    close() {
      stream.closed = true;
    },
    /** The last patch for a selector. */
    last(selector) {
      return [...stream.patches]
        .reverse()
        .find((patch) => patch.selector === selector);
    },
    all(selector) {
      return stream.patches.filter((patch) => patch.selector === selector);
    },
  };
  return stream;
}

export function dashboardRequest({
  method = "GET",
  path = "/",
  query = {},
  signals,
  signal = new AbortController().signal,
} = {}) {
  const search = new URLSearchParams(query);
  const text = signals === undefined ? "" : JSON.stringify(signals);
  return {
    method,
    path,
    query: search,
    headers: {},
    signal,
    body: async () => text,
  };
}

/**
 * The dashboard's view of config for the handlers: profile names and providers.
 */
export function configView(profiles = []) {
  return async () => ({ profiles, pushes: [], version: "test" });
}

/**
 * Everything a job handler needs. `now` advances 10 s per call, so a stream
 * reaches its 25 s budget after a couple of reads without waiting.
 */
export async function webWorld(options = {}) {
  const world = await jobsWorld(options);
  const stepping = options.stepMs ?? 10_000;
  let tick = world.now();
  const now = options.fixedNow ? () => world.now() : () => (tick += stepping);
  const diagnostics = [];
  const actor = options.actor ?? human("alice");
  const context = {
    actor,
    token: TOKEN,
    version: "test",
    now,
    setupPollMs: 1,
    environment: {},
    history: { list: async () => [] },
    providers: {},
    pushes: {},
    sites: { warm: () => undefined },
    onDiagnostic: (label, payload) => diagnostics.push({ label, payload }),
    loadConfigView: configView(
      options.profiles ?? [
        { name: "main", provider: "kinsta" },
        { name: "cpanel", provider: "cpanel" },
      ],
    ),
    setupJobs: createSetupJobService({ operations: world.ops }),
    pushExecution: createPushExecutionService({
      operations: world.ops,
      config: world.core.config,
    }),
    restore: createRestoreService({
      operations: world.ops,
      hosting: world.hosting,
    }),
  };
  return { ...world, context, diagnostics, actor, stepNow: now };
}

/** Run a handler to completion and return what it painted. */
export async function run(handler, requestOptions) {
  const response = await handler(dashboardRequest(requestOptions));
  if (response.kind !== "sse") return { response, stream: undefined };
  const stream = recordingStream();
  await response.run(stream);
  return { response, stream };
}

/** The first `@get` URL (path + query) inside a patch, if any. */
export function streamUrl(html) {
  const match = /@get\((?:&quot;|")([^"&]+?)(?:&quot;|")/.exec(html);
  return match === null
    ? undefined
    : match[1].replaceAll("&amp;", "&").replaceAll("\\u0026", "&");
}

export function splitUrl(url) {
  const [path, query = ""] = url.split("?");
  return { path, query: Object.fromEntries(new URLSearchParams(query)) };
}
