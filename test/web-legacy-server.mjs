// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A socket-free stand-in for the deleted `createDashboardServer`, for the
 * contract suites of the packages that own the providers, setup, push and
 * restore services (`web-providers-*`, `web-setup-*`, `web-pushes-*`). Not a
 * test file (`node --test test/*.test.mjs` does not pick it up).
 *
 * It is the composition block that used to live in `src/web/server.ts`, moved
 * here: it builds those four services with their CURRENT constructors, from the
 * same dependency record the old server took (`store`, `hosting`,
 * `credentials`, `environment`, `fetch`, `now`, `randomToken`, ...), and drives
 * the new `createDashboardApp` through `dispatch`. A suite migrates by changing
 * one import line:
 *
 *   - import { createDashboardServer } from "../dist/web/index.js";
 *   + import { createDashboardServer } from "./web-legacy-server.mjs";
 *
 * What it deliberately does not do: bind a socket (`listen`), guard `Host`,
 * `Origin` or `Sec-Fetch-Site` (the Worker's job now), serve assets, or run the
 * push monitor. When a package constructs its own services against the ports,
 * its suite should build the app with `createDashboardApp` directly and this
 * file goes away.
 */

import { createDashboardApp } from "../dist/web/app.js";
import { createProviderService } from "../dist/web/services/providers.js";
import { createPushExecutionService } from "../dist/web/services/push-execution.js";
import { createRestoreService } from "../dist/web/services/restore.js";
import { createSetupJobService } from "../dist/web/services/setup-jobs.js";
import { createSitesService } from "../dist/web/services/sites.js";
import {
  SOURCE_URL,
  TOKEN,
  actor,
  inventoryStore,
} from "./web-app-support.mjs";

export function createDashboardServer(dependencies) {
  const token = dependencies.randomToken?.() ?? TOKEN;
  const inventory = inventoryStore(dependencies.now);
  const sites = createSitesService({
    store: dependencies.store,
    hosting: dependencies.hosting,
    inventory,
    now: dependencies.now,
  });
  const providers = createProviderService({
    store: dependencies.store,
    hosting: dependencies.hosting,
    credentials: dependencies.credentials,
    onMutated: () => {
      sites.invalidate();
    },
  });
  const pushExecution = createPushExecutionService(
    dependencies.store,
    dependencies.hosting,
    dependencies.now,
    dependencies.history,
    (profile, envId, siteId) => {
      const value = sites.envResolver()({
        profile,
        envId,
        siteId,
        storedName: "",
      });
      return (
        value.domain ||
        (value.name && value.name !== envId ? value.name : undefined)
      );
    },
  );
  const restore = createRestoreService(
    dependencies.store,
    dependencies.hosting,
  );
  const setupJobs = createSetupJobService({
    hosting: dependencies.hosting,
    environment: dependencies.environment,
    fetch: dependencies.fetch,
    now: dependencies.now,
  });
  const acknowledged = dependencies.appAcknowledgement ?? {
    accepted: async () => true,
    accept: async () => undefined,
  };
  const app = createDashboardApp({
    config: dependencies.store,
    history: dependencies.history,
    hosting: dependencies.hosting,
    inventory,
    acknowledgements: { forUser: () => acknowledged },
    version: dependencies.version,
    sourceUrl: SOURCE_URL,
    now: dependencies.now,
    providers,
    setupJobs,
    pushExecution,
    restore,
    sites,
    ...(dependencies.setupPollMs === undefined
      ? {}
      : { setupPollMs: dependencies.setupPollMs }),
    ...(dependencies.onDiagnostic === undefined
      ? {}
      : { onDiagnostic: dependencies.onDiagnostic }),
    ...(dependencies.extraRoutes === undefined
      ? {}
      : { extraRoutes: dependencies.extraRoutes }),
  });
  const context = () => ({
    actor: actor(),
    csrfToken: token,
    signal: new AbortController().signal,
  });
  let shutdown;
  return {
    token,
    app,
    dispatch: (incoming) => app.dispatch(incoming, context()),
    close: () => {
      shutdown ??= Promise.all([
        setupJobs.shutdown(),
        pushExecution.shutdown(),
        restore.shutdown(),
      ]).then(() => undefined);
      return shutdown;
    },
  };
}
