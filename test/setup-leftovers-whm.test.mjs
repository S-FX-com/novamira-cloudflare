// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The WHM-created temporary cPanel session. WHM can neither label, list nor end
 * a session without its own cookie, which HQ never keeps; so the adapter
 * READS, after its logout, whether the cookie still opens a session and reports
 * that as evidence (`removed_verified` / `unverified` / `never_placed`), and
 * `cleanupSetupLeftovers` for a session is an explicit operator path. The
 * installer it uploads through the session is cleaned up automatically.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  CleanupNotAutomaticError,
  placementOf,
  temporaryOf,
} from "../dist/hosting/setup-run.js";
import { whmFail, whmFixture } from "./helpers/whm-fixture.mjs";
import {
  COOKIE,
  RUN_ID,
  slugFor,
  whmServer,
} from "./helpers/setup-leftovers-fixtures.mjs";

const ENV = "wptest:wp.example.test";

function whm(server) {
  return whmFixture(server.routes, { transferFetch: server.account.site });
}
const setup = (client, extra = {}) =>
  client.action({
    kind: "setup-novamira",
    envId: ENV,
    allowTemporaryInstaller: true,
    runId: RUN_ID,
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
const everything = (value) =>
  JSON.stringify(value, (key, item) =>
    item instanceof Error
      ? { message: item.message, details: item.details }
      : item,
  );
const noSecrets = (value, label) => {
  const text = everything(value);
  for (const secret of [COOKIE, "SESSIONSECRET", "cpsess123"])
    assert.ok(!text.includes(secret), `${label} leaked ${secret}`);
};

/* -------------------------------------------------------------------------- */
/* Evidence about the session                                                  */
/* -------------------------------------------------------------------------- */

test("a logged-out session that opens nothing afterwards is removed_verified; the installer too", async () => {
  const server = whmServer();
  const { client } = whm(server);
  const result = await setup(client);
  assert.deepEqual(result.raw.temporary, {
    "cpanel-installer": "removed_verified",
    "whm-session": "removed_verified",
  });
  assert.deepEqual(result.raw.warnings, []);
  assert.equal(server.session.probes, 1, "one read after the logout");
  assert.equal(server.session.cookie, undefined);
  noSecrets(result, "result");
});

test("a session that still opens after the logout is NOT reported closed: a warning and unverified evidence", async () => {
  const server = whmServer(
    {},
    {
      logout: () => {
        throw new Error("socket hang up");
      },
    },
  );
  const { client } = whm(server);
  const result = await setup(client);
  assert.equal(result.raw.temporary["whm-session"], "unverified");
  assert.equal(result.raw.temporary["cpanel-installer"], "removed_verified");
  assert.equal(result.raw.warnings.length, 1);
  assert.match(result.raw.warnings[0], /could not be confirmed closed/);
  noSecrets(result, "result");
});

test("what the read after the logout may prove: a login page, a refusal or a redirect do; a 404, a 5xx, a JSON answer or a lost answer do not", async () => {
  const cases = [
    [
      "401",
      () => [401, "<html>Access denied</html>", "text/html"],
      "removed_verified",
    ],
    [
      "403",
      () => [403, "<html>Forbidden</html>", "text/html"],
      "removed_verified",
    ],
    [
      "login page",
      () => [200, "<html>Login</html>", "text/html"],
      "removed_verified",
    ],
    [
      "redirect",
      () => [307, "", "text/html", [["location", "/login/"]]],
      "removed_verified",
    ],
    ["404", () => [404, { error: "nope" }], "unverified"],
    ["503", () => [503, { error: "busy" }], "unverified"],
    [
      "session still open",
      () => [200, { status: 1, data: { home: "/home/wptest" } }],
      "unverified",
    ],
    [
      "lost answer",
      () => {
        throw new Error("socket hang up");
      },
      "unverified",
    ],
  ];
  for (const [label, probe, expected] of cases) {
    const server = whmServer({}, { probe });
    const result = await setup(whm(server).client);
    assert.equal(result.raw.temporary["whm-session"], expected, label);
    assert.equal(
      result.raw.warnings.length,
      expected === "unverified" ? 1 : 0,
      label,
    );
  }
});

test("a login that yields no cookie leaves a session that may exist: unverified, and the cookie-less session cannot be found again", async () => {
  const server = whmServer(
    {},
    { login: () => [307, "", "text/html", [["location", "/x"]]] },
  );
  const { client } = whm(server);
  const error = await rejection(setup(client));
  assert.equal(placementOf(error), "unknown");
  assert.equal(temporaryOf(error)["whm-session"], "unverified");
  assert.equal(server.session.probes, 0, "no cookie, nothing to read with");
  noSecrets(error, "error");
});

test("WHM refusing to create a session (no privilege) means no session exists: never_placed", async () => {
  const server = whmServer(
    {},
    {
      createSession: () =>
        whmFail(
          "create_user_session",
          "Permission denied: create-user-session",
        ),
    },
  );
  const error = await rejection(setup(whm(server).client));
  assert.equal(temporaryOf(error)["whm-session"], "never_placed");
  assert.equal(server.account.leftovers().length, 0);
});

test("without the installer (WP Toolkit path) no session is ever opened: never_placed", async () => {
  const server = whmServer();
  // Without consent, the installer path is refused before anything is sent.
  const { client, calls } = whm(server);
  const error = await rejection(
    client.action({ kind: "setup-novamira", envId: ENV, runId: RUN_ID }),
  );
  assert.equal(error.code, "confirmation_required");
  assert.equal(placementOf(error), false);
  assert.equal(temporaryOf(error)["whm-session"], "never_placed");
  assert.ok(
    calls.every((call) => !call.url.pathname.includes("create_user_session")),
  );
});

test("errors before the setup begins (the account lookup, a rejected token) are placed:false", async () => {
  const server = whmServer();
  server.routes[`GET https://whm.example.test:2087/json-api/listaccts`] =
    () => [401, "denied", "text/plain"];
  const error = await rejection(setup(whm(server).client));
  assert.equal(error.code, "credential_invalid");
  assert.equal(placementOf(error), false);
  assert.equal(temporaryOf(error)["whm-session"], "never_placed");
});

test("an upload the session refuses fails the setup, still logs out, and the evidence says what was verified", async () => {
  const server = whmServer();
  server.routes[
    "POST https://whm.example.test:2083/cpsess123/execute/Fileman/upload_files"
  ] = () => [401, "<html>Denied</html>", "text/html"];
  const error = await rejection(setup(whm(server).client));
  // The first upload was refused: no file is known to have landed, but one was sent.
  assert.equal(placementOf(error), "unknown");
  assert.equal(temporaryOf(error)["whm-session"], "removed_verified");
  assert.equal(server.session.logouts, 1);
  noSecrets(error, "error");
});

/* -------------------------------------------------------------------------- */
/* cleanupSetupLeftovers                                                       */
/* -------------------------------------------------------------------------- */

test("cleanup of a session is an explicit operator path: nothing is sent, nothing is believed", async () => {
  const server = whmServer();
  const { client, calls } = whm(server);
  const error = await rejection(
    client.cleanupSetupLeftovers({
      envId: ENV,
      runId: RUN_ID,
      kind: "whm-session",
    }),
  );
  assert.ok(error instanceof CleanupNotAutomaticError);
  assert.equal(error.retryAfterMs, 24 * 60 * 60_000);
  assert.match(error.message, /cannot list or end/);
  assert.match(error.message, /15 minutes/);
  assert.equal(calls.length, 0);
  noSecrets(error, "error");
});

test("cleanup of the installer a WHM run uploaded goes through the account API and is verified by a read", async () => {
  const server = whmServer();
  server.account.seed(RUN_ID, { "novamira.zip": "zip" });
  const { client } = whm(server);
  await client.cleanupSetupLeftovers({
    envId: ENV,
    runId: RUN_ID,
    kind: "cpanel-installer",
  });
  assert.deepEqual(server.account.leftovers(), []);
  // Nothing about a session was needed.
  assert.equal(server.session.logins, 0);
  // Idempotent: nothing there resolves.
  await client.cleanupSetupLeftovers({
    envId: ENV,
    runId: RUN_ID,
    kind: "cpanel-installer",
  });
});

test("cleanup through WHM leaves a live run's working directory alone and rejects", async () => {
  const server = whmServer();
  server.account.seed(RUN_ID, { lock: "" });
  const { client } = whm(server);
  const error = await rejection(
    client.cleanupSetupLeftovers({
      envId: ENV,
      runId: RUN_ID,
      kind: "cpanel-installer",
    }),
  );
  assert.equal(error.code, "conflict");
  assert.ok(
    server.account
      .leftovers()
      .some((path) => path.startsWith(`public_html/wp-content/${slugFor()}`)),
  );
});

test("inspect through WHM is read-only and reports the site address", async () => {
  const server = whmServer();
  const { client, calls } = whm(server);
  const inspection = await client.inspectNovamira({ envId: ENV });
  assert.equal(inspection.plugin, "absent");
  assert.equal(inspection.siteUrl, "https://wp.example.test/");
  assert.ok(
    calls
      .filter((call) => call.url.pathname.endsWith("uapi_cpanel"))
      .every((call) => call.method === "GET" || call.body !== undefined),
  );
  assert.equal(server.session.logins, 0);
});
