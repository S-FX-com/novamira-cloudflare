// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Hostinger helper: named by the run id, accounted for at every step
 * (`details.placed`, `details.temporary`), and removed by `cleanupSetupLeftovers`
 * which resolves only when the plugin inventory AND the plugins directory both
 * show it gone. Failure injection at every step of the simulated account.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CliError } from "../dist/errors.js";
import {
  cleanupHostingerSetup,
  inspectHostingerNovamira,
  setupHostingerNovamira,
} from "../dist/hosting/providers/hostinger-setup.js";
import {
  CleanupNotAutomaticError,
  SETUP_SLUG,
  placementOf,
  temporaryOf,
} from "../dist/hosting/setup-run.js";
import {
  OTHER_RUN_ID,
  RUN_ID,
  fakeHostinger,
  networkError,
  slugFor,
  unauthorized,
} from "./helpers/setup-leftovers-fixtures.mjs";

const sleep = async () => undefined;
const run = (account, extra = {}) =>
  setupHostingerNovamira(
    account.http,
    account.fetcher,
    account.setupRequest(extra),
    { sleep },
  );
const clean = (account, extra = {}) =>
  cleanupHostingerSetup(
    account.http,
    { envId: "123", runId: RUN_ID, kind: "hostinger-helper", ...extra },
    { sleep },
  );
const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
};

/* -------------------------------------------------------------------------- */
/* Naming                                                                      */
/* -------------------------------------------------------------------------- */

test("every artefact of a run is named by its run id, and the name is recomputable", async () => {
  const account = fakeHostinger({ on: () => undefined });
  // Stop the run in the middle of the helper upload, so the helper is left.
  const stopped = fakeHostinger({
    on: (step, info) => {
      if (step === "activate") throw networkError();
    },
  });
  await assert.rejects(run(stopped));
  const slug = slugFor(RUN_ID);
  assert.match(slug, SETUP_SLUG);
  assert.ok(stopped.state.dirs.has(slug) || stopped.state.dirs.size === 0);
  // Every transfer went to the run's directory and to nothing else.
  for (const transfer of stopped.transfers.filter((t) => t.method))
    assert.ok(
      new URL(transfer.url).pathname.includes(`/wp-content/plugins/${slug}/`),
      transfer.url,
    );
  const finished = await run(account);
  assert.equal(finished.raw.temporary["hostinger-helper"], "removed_verified");
  for (const transfer of account.transfers.filter((t) => t.method))
    assert.ok(new URL(transfer.url).pathname.includes(slug));
});

test("without a run id the adapter still generates its own name; a malformed run id is refused before anything is sent", async () => {
  const account = fakeHostinger();
  await run(account, { runId: undefined });
  const names = account.transfers
    .filter((transfer) => transfer.method)
    .map((transfer) => new URL(transfer.url).pathname.split("/").at(-2));
  assert.ok(names.length > 0);
  for (const name of names) assert.match(name, SETUP_SLUG);
  assert.notEqual(names[0], slugFor(RUN_ID));

  const refused = fakeHostinger();
  const error = await rejection(run(refused, { runId: "not a run id!" }));
  assert.equal(error.code, "usage_error");
  assert.equal(placementOf(error), false);
  assert.equal(refused.transfers.filter((t) => t.method).length, 0);
});

test("slugs are deterministic, injective in the run id, and UUID-shaped", () => {
  assert.equal(slugFor(RUN_ID), slugFor(RUN_ID));
  assert.notEqual(slugFor(RUN_ID), slugFor(OTHER_RUN_ID));
  assert.match(slugFor("a".repeat(8)), SETUP_SLUG);
  // A run id that already is a UUID is used as it is.
  assert.equal(
    slugFor("11111111-2222-4333-8444-555555555555"),
    "novamira-hq-setup-11111111-2222-4333-8444-555555555555",
  );
});

/* -------------------------------------------------------------------------- */
/* Placement flag and evidence                                                 */
/* -------------------------------------------------------------------------- */

test("a rejected credential (401) at any step BEFORE the first upload is placed:false, whatever the code", async () => {
  for (const step of [
    "installations",
    "php",
    "plugins",
    "files",
    "download",
    "upload-urls",
  ]) {
    const account = fakeHostinger({
      on: (at) => {
        if (at === step) throw unauthorized();
      },
    });
    const error = await rejection(run(account));
    assert.equal(error.code, "credential_invalid", step);
    assert.equal(placementOf(error), false, step);
    assert.equal(error.details.placed, false, step);
    assert.equal(temporaryOf(error)["hostinger-helper"], "never_placed", step);
    assert.equal(account.transfers.filter((t) => t.method).length, 0, step);
    assert.equal(account.requestsTo("/uninstall").length, 0, step);
  }
});

test("a network error or timeout before the first upload is also placed:false", async () => {
  for (const error of [
    networkError(),
    new CliError("timeout", "Hostinger did not answer in time."),
  ]) {
    const account = fakeHostinger({
      on: (at) => {
        if (at === "php") throw error;
      },
    });
    const thrown = await rejection(run(account));
    assert.equal(thrown.code, error.code);
    assert.equal(placementOf(thrown), false);
  }
});

test("an error at the first upload request is unknown (the file may exist); the run's own cleanup reads it gone", async () => {
  const account = fakeHostinger({
    on: (step) => {
      if (step === "tus-post") throw networkError();
    },
  });
  const error = await rejection(run(account));
  assert.equal(placementOf(error), "unknown");
  assert.equal(temporaryOf(error)["hostinger-helper"], "removed_verified");
  assert.equal(account.dirOf(), undefined);
});

test("an error once the helper is whole is placed:true and the helper (with the ZIP) is removed and read gone", async () => {
  let patches = 0;
  const account = fakeHostinger({
    on: (step) => {
      // The helper goes up first; the ZIP upload then fails.
      if (step === "tus-patch" && ++patches === 2) throw networkError();
    },
  });
  const error = await rejection(run(account));
  assert.equal(placementOf(error), true);
  assert.equal(temporaryOf(error)["hostinger-helper"], "removed_verified");
  assert.equal(account.dirOf(), undefined, "nothing of the run is left");
  assert.equal(account.requestsTo("/uninstall").length, 1);
});

test("the helper is uploaded before the ZIP, so no failure leaves a ZIP-only directory", async () => {
  const account = fakeHostinger();
  await run(account);
  const names = account.transfers
    .filter((transfer) => transfer.method === "POST")
    .map((transfer) => new URL(transfer.url).pathname.split("/").at(-1));
  assert.deepEqual(names, [`${slugFor()}.php`, "novamira.zip"]);
});

test("an error while the helper itself is still being written leaves a file no plugin list shows: unverified, with the path to check", async () => {
  const account = fakeHostinger({
    on: (step) => {
      if (step === "tus-patch") throw networkError();
    },
  });
  const error = await rejection(run(account));
  assert.equal(placementOf(error), true);
  assert.equal(temporaryOf(error)["hostinger-helper"], "unverified");
  assert.ok(account.dirOf(), "an empty helper file is still there");
  assert.match(
    error.details.warnings.join(" "),
    /not yet in Hostinger's plugin list/,
  );
  assert.equal(account.requestsTo("/uninstall").length, 0);
});

test("a 401 AFTER placement stays unknown-or-placed and never becomes a clean refusal", async () => {
  for (const step of ["activate", "files", "plugins"]) {
    let armed = false;
    const account = fakeHostinger({
      on: (at) => {
        if (at === "tus-patch") armed = true;
        if (armed && at === step) throw unauthorized();
      },
    });
    const error = await rejection(run(account));
    assert.notEqual(placementOf(error), false, step);
    assert.equal(error.code, "provider_error", step);
    // The run's own cleanup could read the site after a 401 on the activation
    // (the helper was uninstalled and read gone), but not after a 401 on the
    // very reads it needs.
    assert.equal(
      temporaryOf(error)["hostinger-helper"],
      step === "activate" ? "removed_verified" : "unverified",
      step,
    );
    assert.equal(error.details.cleanupRequired, step !== "activate", step);
  }
});

test("when the run's own cleanup cannot read the site the evidence is unverified and a warning says where to look", async () => {
  let broken = false;
  const account = fakeHostinger({
    on: (step) => {
      if (step === "activate") {
        broken = true;
        throw networkError();
      }
      if (broken && (step === "plugins" || step === "files"))
        throw unauthorized();
    },
  });
  const error = await rejection(run(account));
  assert.equal(placementOf(error), true);
  assert.equal(temporaryOf(error)["hostinger-helper"], "unverified");
  assert.ok(account.dirOf(), "the helper is still there");
  assert.match(
    error.details.warnings.join(" "),
    new RegExp(`wp-content/plugins/${slugFor(RUN_ID)}`),
  );
});

test("a successful setup reports removed_verified; an already-active install places nothing", async () => {
  const account = fakeHostinger();
  const done = await run(account);
  assert.deepEqual(done.raw.warnings, []);
  assert.deepEqual(done.raw.temporary, {
    "hostinger-helper": "removed_verified",
  });
  assert.equal(account.dirOf(), undefined);

  const preserved = fakeHostinger({
    existing: { version: "1.12.4", status: "active" },
  });
  const kept = await run(preserved, { enableAiAbilities: false });
  assert.deepEqual(kept.raw.temporary, { "hostinger-helper": "never_placed" });
  assert.equal(preserved.transfers.filter((t) => t.method).length, 0);
});

test("a helper that cannot be deactivated is reported as unverified, not as removed", async () => {
  const account = fakeHostinger({ stuck: true });
  const done = await run(account).catch((error) => error);
  // The run itself succeeded (Novamira is active) but the helper is still on.
  assert.ok(!(done instanceof Error));
  assert.deepEqual(done.raw.temporary, { "hostinger-helper": "unverified" });
  assert.equal(done.raw.warnings.length, 1);
  assert.match(done.raw.warnings[0], /still active/);
});

/* -------------------------------------------------------------------------- */
/* cleanupSetupLeftovers                                                       */
/* -------------------------------------------------------------------------- */

test("cleanup: nothing there resolves and sends no request that changes anything", async () => {
  const account = fakeHostinger({
    existing: { version: "1.12.4", status: "active" },
  });
  await clean(account);
  assert.ok(account.calls.every((call) => call.method === "GET"));
});

test("cleanup: an active helper is deactivated, uninstalled and verified gone; novamira is untouched", async () => {
  const slug = slugFor();
  const account = fakeHostinger({
    existing: { version: "1.12.4", status: "active" },
    dirs: { [slug]: { [`${slug}.php`]: 10, "novamira.zip": 5 } },
    plugins: { [slug]: { version: "1.0.0", status: "active" } },
  });
  await clean(account);
  assert.equal(account.state.deactivations, 1);
  assert.equal(account.state.uninstalls, 1);
  assert.equal(account.dirOf(), undefined);
  assert.equal(account.state.plugins.get("novamira").status, "active");
  for (const call of account.calls.filter((c) => c.method === "POST"))
    assert.ok(
      JSON.stringify(call.body).includes(slug) &&
        !JSON.stringify(call.body).includes('"novamira"'),
      "only the generated slug is ever named in a write",
    );
});

test("cleanup: it never touches another run's helper", async () => {
  const mine = slugFor(RUN_ID);
  const theirs = slugFor(OTHER_RUN_ID);
  const account = fakeHostinger({
    dirs: {
      [mine]: { [`${mine}.php`]: 1 },
      [theirs]: { [`${theirs}.php`]: 1 },
    },
  });
  await clean(account);
  assert.equal(account.state.dirs.has(mine), false);
  assert.equal(account.state.dirs.has(theirs), true, "another run's directory");
});

test("cleanup: an uninstall that does not take effect rejects; the obligation is kept", async () => {
  const slug = slugFor();
  const account = fakeHostinger({
    dirs: { [slug]: { [`${slug}.php`]: 1 } },
    plugins: { [slug]: { version: "1.0.0", status: "inactive" } },
    on: (step) => {
      if (step === "uninstall") return "ignored";
    },
  });
  // The simulator's uninstall removes it; make it a no-op to model a stuck one.
  account.http.json = ((original) => async (request) => {
    if (request.path.endsWith("/plugins/uninstall")) {
      account.calls.push({
        path: new URL(request.path).pathname,
        method: "POST",
        body: request.body?.value,
      });
      return {};
    }
    return original(request);
  })(account.http.json);
  const error = await rejection(clean(account));
  assert.equal(error.code, "provider_error");
  assert.ok(account.dirOf(), "still there, and still believed there");
});

test("cleanup: a directory holding only the ZIP cannot be removed by HQ and says so (operator path)", async () => {
  const slug = slugFor();
  const account = fakeHostinger({ dirs: { [slug]: { "novamira.zip": 7 } } });
  const error = await rejection(clean(account));
  assert.ok(error instanceof CleanupNotAutomaticError);
  assert.equal(error.retryAfterMs, 24 * 60 * 60_000);
  assert.match(error.message, new RegExp(`wp-content/plugins/${slug}`));
  assert.equal(account.requestsTo("/uninstall").length, 0);
});

test("cleanup: a helper the plugin list does not show yet is retried, never called gone", async () => {
  const slug = slugFor();
  const account = fakeHostinger({
    unlisted: true,
    dirs: { [slug]: { [`${slug}.php`]: 1 } },
  });
  const error = await rejection(clean(account));
  assert.ok(!(error instanceof CleanupNotAutomaticError), "an ordinary retry");
  assert.equal(account.requestsTo("/uninstall").length, 0);
  assert.ok(account.dirOf());
});

test("cleanup: a read that fails at any point rejects and removes nothing", async () => {
  const slug = slugFor();
  for (const step of ["installations", "plugins", "files"]) {
    const account = fakeHostinger({
      dirs: { [slug]: { [`${slug}.php`]: 1 } },
      on: (at) => {
        if (at === step) throw unauthorized();
      },
    });
    const error = await rejection(clean(account));
    assert.equal(error.code, "credential_invalid", step);
    assert.equal(account.requestsTo("/uninstall").length, 0, step);
    assert.equal(account.requestsTo("/deactivate").length, 0, step);
    assert.ok(account.dirOf(), step);
  }
});

test("cleanup: fails once, succeeds on the next attempt", async () => {
  const slug = slugFor();
  let failures = 1;
  const account = fakeHostinger({
    dirs: { [slug]: { [`${slug}.php`]: 1 } },
    on: (step) => {
      if (step === "uninstall" && failures-- > 0) throw networkError();
    },
  });
  await assert.rejects(clean(account), /could not be reached/);
  assert.ok(account.dirOf());
  await clean(account);
  assert.equal(account.dirOf(), undefined);
});

test("cleanup: an uninstall whose answer was lost is not sent again; the next attempt starts with a read", async () => {
  const slug = slugFor();
  let first = true;
  const account = fakeHostinger({
    dirs: { [slug]: { [`${slug}.php`]: 1 } },
    on: (step, info) => {
      if (step === "uninstall" && first) {
        first = false;
        // The provider applied it, then the connection died.
        info.state.dirs.delete(slug);
        throw networkError();
      }
    },
  });
  await assert.rejects(clean(account));
  assert.equal(account.requestsTo("/uninstall").length, 1);
  await clean(account);
  assert.equal(
    account.requestsTo("/uninstall").length,
    1,
    "verified by a read, not re-sent",
  );
});

test("cleanup: only HQ's own kind and a well-formed run id are accepted; an aborted signal rejects", async () => {
  const account = fakeHostinger();
  for (const input of [
    { kind: "cpanel-installer" },
    { kind: "site" },
    { kind: "hostinger-helper", runId: "../../etc" },
    { kind: "hostinger-helper", runId: "" },
  ]) {
    const error = await rejection(clean(account, input));
    assert.ok(error instanceof CliError, JSON.stringify(input));
  }
  assert.equal(account.calls.length, 0, "refused before any request");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(clean(account, { signal: controller.signal }));
});

/* -------------------------------------------------------------------------- */
/* inspectNovamira                                                             */
/* -------------------------------------------------------------------------- */

test("inspect: active, inactive, installed-but-unlisted and absent, read-only, with the site address", async () => {
  const cases = [
    [{ existing: { version: "1.12.4", status: "active" } }, "active"],
    [{ existing: { version: "1.12.4", status: "inactive" } }, "inactive"],
    // A directory the plugin list does not show: installed, activation unknown.
    [{ dirs: { novamira: { "readme.txt": 1 } } }, "installed"],
    [{}, "absent"],
  ];
  for (const [options, expected] of cases) {
    const account = fakeHostinger(options);
    const inspection = await inspectHostingerNovamira(account.http, {
      envId: "123",
    });
    assert.equal(inspection.plugin, expected);
    assert.equal(inspection.siteUrl, "https://example.com/");
    assert.ok(account.calls.every((call) => call.method === "GET"));
  }
});
