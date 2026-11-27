// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The cPanel temporary installer: named by the run id, accounted for at every
 * step, and removed by `cleanupSetupLeftovers` (installer first, a working
 * directory that may still be in use left alone, resolve only when a read
 * afterwards shows both gone). Failure injection at every step.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { CliError } from "../dist/errors.js";
import {
  CleanupNotAutomaticError,
  SETUP_SLUG,
  placementOf,
  temporaryOf,
} from "../dist/hosting/setup-run.js";
import { cpanelFixture } from "./helpers/cpanel-fixture.mjs";
import {
  OTHER_RUN_ID,
  RUN_ID,
  memoryAccount,
  slugFor,
} from "./helpers/setup-leftovers-fixtures.mjs";

const ENV = "domain:wp.example.test";
const WORKDIR = `public_html/wp-content/${slugFor()}`;
const INSTALLER = `public_html/wp-content/mu-plugins/${slugFor()}.php`;

function cpanel(account, extra = {}) {
  return cpanelFixture(account.routes, {
    transferFetch: account.site,
    ...extra,
  });
}
const setup = (client, extra = {}) =>
  client.action({
    kind: "setup-novamira",
    envId: ENV,
    allowTemporaryInstaller: true,
    runId: RUN_ID,
    ...extra,
  });
const clean = (client, extra = {}) =>
  client.cleanupSetupLeftovers({
    envId: ENV,
    runId: RUN_ID,
    kind: "cpanel-installer",
    ...extra,
  });
const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected a rejection");
};
const deletes = (calls) =>
  calls.filter((call) => call.url.pathname === "/execute/Fileman/delete_file");
const writes = (calls) =>
  calls.filter(
    (call) =>
      call.url.pathname !== "/execute/Fileman/list_files" &&
      call.url.pathname !== "/execute/Fileman/get_file_content" &&
      call.url.pathname !== "/execute/DomainInfo/domains_data" &&
      call.method !== "GET",
  );

/* -------------------------------------------------------------------------- */
/* Naming                                                                      */
/* -------------------------------------------------------------------------- */

test("the installer and its working directory are named by the run id", async () => {
  const account = memoryAccount();
  const { client } = cpanel(account);
  const result = await setup(client);
  assert.equal(result.raw.temporary["cpanel-installer"], "removed_verified");
  // Every path the run created or removed is the run's own slug.
  const slug = slugFor();
  assert.ok(account.deleted.length > 0);
  for (const path of account.deleted) assert.ok(path.includes(slug), path);
  assert.deepEqual(account.leftovers(), []);
});

test("without a run id the adapter generates its own UUID name; a malformed run id is refused before any upload", async () => {
  const account = memoryAccount();
  const { client, calls } = cpanel(account);
  await setup(client, { runId: undefined });
  const names = account.deleted
    .map((path) => /novamira-hq-setup-[0-9a-f-]{36}/.exec(path)?.[0])
    .filter(Boolean);
  assert.ok(names.length > 0);
  for (const name of names) assert.match(name, SETUP_SLUG);
  assert.ok(names.every((name) => name !== slugFor()));

  const refused = memoryAccount();
  const second = cpanel(refused);
  const error = await rejection(setup(second.client, { runId: "bad id!" }));
  assert.equal(error.code, "usage_error");
  assert.equal(placementOf(error), false);
  assert.equal(second.calls.filter((call) => call.method === "POST").length, 0);
  assert.ok(calls.length > 0);
});

/* -------------------------------------------------------------------------- */
/* Placement flag and evidence                                                 */
/* -------------------------------------------------------------------------- */

test("a rejected credential (401) before the first upload is placed:false and never placed", async () => {
  for (const [route, label] of [
    ["GET /execute/DomainInfo/domains_data", "discovery"],
    ["GET /execute/Fileman/list_files", "leftover scan"],
    ["GET /execute/Fileman/get_file_content", "htaccess read"],
  ]) {
    const account = memoryAccount();
    account.routes[route] = () => [401, "<html>denied</html>", "text/html"];
    const { client, calls } = cpanel(account);
    const error = await rejection(setup(client));
    assert.equal(error.code, "credential_invalid", label);
    assert.equal(placementOf(error), false, label);
    assert.equal(error.details.placed, false, label);
    assert.equal(temporaryOf(error)["cpanel-installer"], "never_placed", label);
    assert.equal(
      calls.filter((call) => call.url.pathname.endsWith("upload_files")).length,
      0,
      label,
    );
  }
});

test("refusals and unsupported sites before the first upload are placed:false", async () => {
  const noConsent = await rejection(
    cpanel(memoryAccount()).client.action({
      kind: "setup-novamira",
      envId: ENV,
      runId: RUN_ID,
    }),
  );
  assert.equal(noConsent.code, "confirmation_required");
  assert.equal(placementOf(noConsent), false);

  const noPermalinks = memoryAccount({
    files: { "public_html/.htaccess": "# nothing" },
  });
  const error = await rejection(setup(cpanel(noPermalinks).client));
  assert.equal(error.code, "provider_unsupported");
  assert.equal(placementOf(error), false);
  assert.deepEqual(noPermalinks.leftovers(), []);
});

test("an error at the very first upload counts as sent: the file may exist even if the answer is lost", async () => {
  const account = memoryAccount({
    on: (step, info) => {
      if (step === "upload" && info.name === ".htaccess")
        throw new Error("socket hang up");
    },
  });
  const { client } = cpanel(account);
  const error = await rejection(setup(client));
  assert.notEqual(placementOf(error), false);
  assert.equal(error.code, "network_error");
});

test("errors at each later step are placed:true; with a read-back the evidence is removed_verified", async () => {
  const steps = [
    [
      "index.php upload",
      (step, info) => step === "upload" && info.name === "index.php",
    ],
    [
      "ZIP upload",
      (step, info) => step === "upload" && info.name === "novamira.zip",
    ],
    [
      "installer upload",
      (step, info) => step === "upload" && info.name.endsWith(".php.part"),
    ],
    ["rename", (step) => step === "rename"],
  ];
  for (const [label, matches] of steps) {
    let armed = true;
    const account = memoryAccount({
      on: (step, info) => {
        if (armed && matches(step, info)) {
          armed = false;
          throw new Error("socket hang up");
        }
      },
    });
    const { client } = cpanel(account);
    const error = await rejection(setup(client));
    assert.equal(placementOf(error), true, label);
    assert.equal(
      temporaryOf(error)["cpanel-installer"],
      "removed_verified",
      label,
    );
    assert.deepEqual(account.leftovers(), [], label);
  }
});

test("an installer that reports its own failure is a known failure: provider_error, placed, cleaned and verified", async () => {
  const account = memoryAccount({ installer: "fail:zip" });
  const { client } = cpanel(account);
  const error = await rejection(setup(client));
  assert.equal(error.code, "provider_error");
  assert.match(error.message, /ZIP support/);
  assert.equal(placementOf(error), true);
  assert.equal(temporaryOf(error)["cpanel-installer"], "removed_verified");
  assert.deepEqual(account.leftovers(), []);
});

test("a 401 after the installer was placed stays placed and is never a clean refusal", async () => {
  const account = memoryAccount();
  const original = account.routes["POST /execute/Fileman/rename_file"];
  account.routes["POST /execute/Fileman/rename_file"] = () => [
    401,
    "<html>denied</html>",
    "text/html",
  ];
  const { client } = cpanel(account);
  const error = await rejection(setup(client));
  assert.equal(error.code, "credential_invalid");
  assert.equal(placementOf(error), true);
  assert.ok(original);
});

test("when a removal fails the evidence is unverified and the warnings name only the paths still on the site", async () => {
  const account = memoryAccount({
    installer: "silent",
    deleteFails: /novamira-hq-setup/,
  });
  const { client } = cpanel(account, {
    sleep: async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
  });
  const error = await rejection(setup(client));
  assert.equal(placementOf(error), true);
  assert.equal(temporaryOf(error)["cpanel-installer"], "unverified");
  // The installer (placed by the rename) and the working directory remain, and
  // those two paths are what the warnings name.
  assert.ok(account.files.has(INSTALLER));
  assert.ok(account.leftovers().some((path) => path.startsWith(WORKDIR)));
  assert.equal(error.details.warnings.length, 2);
  assert.ok(error.message.includes(INSTALLER));
  assert.ok(error.message.includes(WORKDIR));
});

test("a delete that is refused but a read that shows the file gone is believed (the read decides)", async () => {
  const account = memoryAccount({ installer: "silent" });
  // Every delete answers an error, yet the files do go away.
  const deleteRoute = account.routes["GET /execute/Fileman/delete_file"];
  account.routes["GET /execute/Fileman/delete_file"] = async (url) => {
    await deleteRoute(url);
    return [200, { status: 0, errors: ["Permission denied"], data: null }];
  };
  const { client } = cpanel(account, {
    sleep: async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
  });
  const error = await rejection(setup(client));
  assert.equal(temporaryOf(error)["cpanel-installer"], "removed_verified");
  assert.equal(error.details?.warnings, undefined);
});

/* -------------------------------------------------------------------------- */
/* cleanupSetupLeftovers                                                       */
/* -------------------------------------------------------------------------- */

test("cleanup: nothing there resolves and changes nothing", async () => {
  const account = memoryAccount();
  const { client, calls } = cpanel(account);
  await clean(client);
  assert.equal(writes(calls).length, 0);
  assert.equal(deletes(calls).length, 0);
});

test("cleanup: the installer goes first, then the working directory, then a read shows both gone", async () => {
  const account = memoryAccount();
  account.seed(RUN_ID, { "novamira.zip": "zip" });
  const { client } = cpanel(account);
  await clean(client);
  assert.deepEqual(account.deleted, [INSTALLER, WORKDIR]);
  assert.deepEqual(account.leftovers(), []);
});

test("cleanup: the partial installer is removed too", async () => {
  const account = memoryAccount();
  const slug = account.seed();
  account.files.delete(INSTALLER);
  account.files.set(`${INSTALLER}.part`, "<?php");
  const { client } = cpanel(account);
  await clean(client);
  assert.deepEqual(account.leftovers(), []);
  assert.ok(slug);
});

test("cleanup: it removes exactly this run's names and nothing else", async () => {
  const account = memoryAccount({
    files: {
      "public_html/wp-content/mu-plugins/other.php": "<?php",
      "public_html/wp-content/mu-plugins/novamira-hq-setup-notes.php": "<?php",
      "public_html/wp-content/novamira-hq-setup-notes/keep.txt": "x",
      [`public_html/wp-content/novamira-hq-setup-${"1".repeat(8)}-1111-4111-8111-${"1".repeat(12)}/status.json`]:
        "{}",
    },
  });
  account.seed(RUN_ID);
  account.seed(OTHER_RUN_ID);
  const { client } = cpanel(account);
  await clean(client);
  assert.deepEqual(account.leftovers(RUN_ID), []);
  assert.ok(account.leftovers(OTHER_RUN_ID).length > 0, "another run's files");
  for (const kept of [
    "public_html/wp-content/mu-plugins/other.php",
    "public_html/wp-content/mu-plugins/novamira-hq-setup-notes.php",
    "public_html/wp-content/novamira-hq-setup-notes/keep.txt",
  ])
    assert.ok(account.files.has(kept), kept);
});

test("cleanup: a working directory whose run took its lock and has not reported is left alone and the attempt rejects", async () => {
  const account = memoryAccount();
  account.seed(RUN_ID, { lock: "" });
  const { client, calls } = cpanel(account);
  const error = await rejection(clean(client));
  assert.equal(error.code, "conflict");
  assert.ok(!(error instanceof CleanupNotAutomaticError), "an ordinary retry");
  // The installer (no new run can start) is gone; the directory is not touched.
  assert.ok(!account.files.has(INSTALLER));
  assert.ok(account.leftovers().some((path) => path.includes("/lock")));
  assert.ok(
    deletes(calls).every(
      (call) => !call.url.searchParams.get("path").endsWith(slugFor()),
    ),
  );
});

test("cleanup: the same directory is removed once its lifetime is over, or once it has reported", async () => {
  const old = memoryAccount({ mtime: Math.floor(Date.now() / 1000) - 3600 });
  old.seed(RUN_ID, { lock: "" });
  await clean(cpanel(old).client);
  assert.deepEqual(old.leftovers(), []);

  const finished = memoryAccount();
  finished.seed(RUN_ID, { lock: "", "status.json": '{"ok":true}' });
  await clean(cpanel(finished).client);
  assert.deepEqual(finished.leftovers(), []);

  const extracting = memoryAccount();
  extracting.seed(RUN_ID);
  extracting.files.set(`${WORKDIR}/payload/novamira/novamira.php`, "<?php");
  const error = await rejection(clean(cpanel(extracting).client));
  assert.equal(
    error.code,
    "conflict",
    "a payload in progress is also a live run",
  );
});

test("cleanup: a delete that is refused rejects and keeps the obligation", async () => {
  const account = memoryAccount({ deleteFails: /novamira-hq-setup/ });
  account.seed();
  const { client } = cpanel(account);
  const error = await rejection(clean(client));
  assert.equal(error.code, "provider_error");
  assert.match(error.message, new RegExp(slugFor()));
  assert.ok(account.leftovers().length > 0);
});

test("cleanup: a read that fails rejects (nothing is believed gone)", async () => {
  for (const step of ["list_files", "delete_file"]) {
    const account = memoryAccount({
      on: (at) => {
        if (at === step) throw new Error("socket hang up");
      },
    });
    account.seed();
    const { client } = cpanel(account);
    const error = await rejection(clean(client));
    assert.ok(error instanceof CliError, step);
    assert.ok(account.leftovers().length > 0, step);
  }
  // A 401 on the verifying read, after the removals: still a rejection.
  const account = memoryAccount();
  account.seed();
  let scans = 0;
  const list = account.routes["GET /execute/Fileman/list_files"];
  account.routes["GET /execute/Fileman/list_files"] = (url, init) =>
    ++scans > 4 ? [401, "<html></html>", "text/html"] : list(url, init);
  const error = await rejection(clean(cpanel(account).client));
  assert.equal(error.code, "credential_invalid");
});

test("cleanup: fails once, succeeds on the next attempt; an answer lost after the delete is verified by a read, not repeated", async () => {
  const account = memoryAccount();
  account.seed();
  let failures = 1;
  account.routes["GET /execute/Fileman/delete_file"] = (
    (original) => async (url, init) => {
      if (failures-- > 0) throw new Error("socket hang up");
      return original(url, init);
    }
  )(account.routes["GET /execute/Fileman/delete_file"]);
  const first = cpanel(account);
  await assert.rejects(clean(first.client));
  assert.ok(account.leftovers().length > 0);
  await clean(first.client);
  assert.deepEqual(account.leftovers(), []);

  // The provider applies the delete and the answer is lost: the read after the
  // removal is what decides, so the attempt resolves, with nothing repeated.
  const lost = memoryAccount();
  lost.seed();
  const real = lost.routes["GET /execute/Fileman/delete_file"];
  let armed = true;
  lost.routes["GET /execute/Fileman/delete_file"] = async (url, init) => {
    const answer = await real(url, init);
    if (armed) {
      armed = false;
      throw new Error("connection reset");
    }
    return answer;
  };
  const second = cpanel(lost);
  await clean(second.client);
  assert.deepEqual(lost.leftovers(), []);
  const sent = deletes(second.calls).length;
  await clean(second.client);
  assert.equal(
    deletes(second.calls).length,
    sent,
    "a second attempt reads, finds nothing, and sends nothing",
  );
});

test("cleanup: only HQ's own kind and a well-formed run id are accepted", async () => {
  const account = memoryAccount();
  account.seed();
  const { client, calls } = cpanel(account);
  for (const input of [
    { kind: "hostinger-helper" },
    { kind: "site" },
    { runId: "../../wp-config" },
    { runId: "" },
  ]) {
    const error = await rejection(clean(client, input));
    assert.ok(error instanceof CliError, JSON.stringify(input));
  }
  assert.equal(deletes(calls).length, 0);
  assert.ok(account.leftovers().length > 0, "nothing was removed");
});

test("inspect: absent, or installed with its version and the site address (activation is not readable here)", async () => {
  const none = memoryAccount();
  const { client } = cpanel(none);
  const absent = await client.inspectNovamira({ envId: ENV });
  assert.equal(absent.plugin, "absent");
  assert.equal(absent.siteUrl, "https://wp.example.test/");

  const there = memoryAccount({
    files: {
      "public_html/wp-content/plugins/novamira/novamira.php":
        "<?php\n/*\n * Version: 1.12.8\n */\n",
    },
  });
  const found = await cpanel(there).client.inspectNovamira({ envId: ENV });
  assert.equal(found.plugin, "installed");
  assert.equal(found.version, "1.12.8");
});
