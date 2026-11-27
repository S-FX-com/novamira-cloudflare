// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/* global fetch */

/**
 * End-to-end test of the REAL service layer inside a REAL Durable Object, under
 * `wrangler dev --local` (workerd). NOT part of `bun run check` (it needs workerd
 * and takes a few minutes):
 *
 *   bun install --frozen-lockfile --ignore-scripts
 *   node scripts/workerd-e2e.mjs [--keep] [--verbose]
 *
 * Nothing is deployed and no account resource is touched. The Entra side is
 * `test/helpers/mock-entra.mjs` on a loopback port; the hosting provider is
 * `test/helpers/fake-kinsta.mjs`, injected at the PLATFORM EDGE (`baseFetch`) by
 * a generated test entry (`scripts/lib/e2e-entry.mjs`), so the REAL egress guard,
 * HTTP client, Kinsta adapter, stores, job engine, dashboard application, OAuth
 * provider and MCP handler all run in workerd. The test entry subclasses the
 * production `Workspace` and adds `e2e*` RPC methods that exist nowhere in
 * `src/`. Its only other test-only things: the Entra rewrite, the public-origin
 * rewrite of the request URL, and an in-memory answer for ONE OAuth client
 * metadata document.
 *
 * Scenarios (each asserted and printed with what was observed):
 *
 *  1. sign in through the mock Entra; GET / and /sites render (first-run
 *     acknowledgement included);
 *  2. save a provider through the dashboard: the secret is stored encrypted
 *     (no table holds the plaintext) and is not echoed; the write is
 *     attributed to the signed-in user (`created_by`) although it happens inside
 *     an event stream;
 *  3. sites are listed through the fake provider API with the stored secret;
 *  4. push: plan sends nothing, apply queues ONE job and returns, the ALARM runs
 *     it with no request open, through the at-most-once guard, to `succeeded`;
 *     a second apply of the same confirmation fails and sends nothing;
 *  5. restore: plan, apply, alarm, observation, likewise;
 *  6. provider removal across two requests (reported as a known gap while the
 *     removal plan lives in a handler closure);
 *  7. MCP over a REAL OAuth authorization (consent page, mock Entra upstream,
 *     callback, token, `/mcp`): tools/list, a read tool and a scope-denied tool;
 *  8. the admin kill switch: revoking a person cuts their live dashboard
 *     session, their MCP token's next call, and cancels their running job;
 *  9. a Durable Object reset mid-job: the new instance interrupts the job
 *     (`needs_verification`, audited) and nothing is sent again;
 * 10. the OAuth response finalizer keeps every Set-Cookie in workerd;
 * 11. a Durable Object that cannot boot (a bad master key) answers 503;
 * 12. `wrangler deploy --dry-run` bundles cleanly; its size is reported and its
 *     output contains no node:fs / child_process / readline / os import and no
 *     desktop string.
 *
 * wrangler runs in its own process group, always killed in a `finally` and on
 * SIGINT/SIGTERM; the script verifies that nothing is left.
 */

import { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { URL, URLSearchParams, fileURLToPath } from "node:url";

import {
  CLIENT_ID,
  CLIENT_SECRET,
  DEFAULT_ACCOUNT,
  PUBLIC_ORIGIN,
  SESSION_SIGNING_KEY,
  TENANT_ID,
  createMockEntra,
  startMockEntraServer,
} from "../test/helpers/mock-entra.mjs";
import {
  browser,
  freePort,
  sleep,
  startWrangler,
  stopWrangler,
  until,
} from "./lib/workerd-harness.mjs";
import { parseJsonc } from "./preflight.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const KEEP = process.argv.includes("--keep");
const VERBOSE = process.argv.includes("--verbose");

const KINSTA_SECRET = "kinsta-fake-api-key-not-a-real-secret";
const OAUTH_CLIENT = "https://app.example.com/oauth/client.json";
const OAUTH_REDIRECT = "https://app.example.com/callback";
const ALICE = { ...DEFAULT_ACCOUNT };
const BOB = {
  oid: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
  upn: "bob@s-fx.com",
  name: "Bob Example",
  loginHint: "mock-login-hint-bob",
};
const MASTER_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 17 + 3) % 256),
).toString("base64");

/* -------------------------------------------------------------------------- */
/* Reporting                                                                   */
/* -------------------------------------------------------------------------- */

const results = [];

function check(name, condition, observed) {
  const ok = Boolean(condition);
  results.push({ name, ok, observed });
  const detail =
    observed === undefined
      ? ""
      : `  [${typeof observed === "string" ? observed : JSON.stringify(observed)}]`;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail}\n`);
  return ok;
}

/** A gap owned by another package: PASS when it works, KNOWN-GAP (not a failure) when not. */
function knownGap(name, condition, owner, observed) {
  const ok = Boolean(condition);
  results.push({ name, ok, gap: !ok, observed });
  process.stdout.write(
    `${ok ? "PASS" : "KNOWN-GAP"}  ${name}${ok ? "" : `  (blocked by ${owner})`}` +
      (observed === undefined ? "" : `  [${JSON.stringify(observed)}]`) +
      "\n",
  );
}

const note = (text) => process.stdout.write(`      ${text}\n`);

/* -------------------------------------------------------------------------- */
/* The scratch project                                                         */
/* -------------------------------------------------------------------------- */

function writeProject(dir, { entraUrl, masterKey = MASTER_KEY }) {
  const real = parseJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"));
  const publicDir = join(dir, "public");
  mkdirSync(join(publicDir, "assets"), { recursive: true });
  cpSync(join(ROOT, "src", "web", "static"), join(publicDir, "assets"), {
    recursive: true,
  });
  writeFileSync(
    join(publicDir, "assets", "third-party-notices.txt"),
    "e2e notices\n",
  );
  const entry = join(dir, "e2e-entry.mjs");
  writeFileSync(
    entry,
    readFileSync(join(ROOT, "scripts", "lib", "e2e-entry.mjs"), "utf8")
      .replaceAll("__SRC__", join(ROOT, "src"))
      .replaceAll("__TEST__", join(ROOT, "test")),
  );
  const config = {
    ...real,
    name: "novamira-hq-e2e",
    main: entry,
    assets: { ...real.assets, directory: publicDir },
    kv_namespaces: [{ binding: "OAUTH_KV", id: "e2e-oauth-kv" }],
    vars: {
      ...real.vars,
      PUBLIC_ORIGIN,
      ENTRA_TENANT_ID: TENANT_ID,
      ENTRA_CLIENT_ID: CLIENT_ID,
      ADMIN_OIDS: ALICE.oid,
      E2E_ENTRA_URL: entraUrl,
      E2E_KINSTA_SECRET: KINSTA_SECRET,
    },
  };
  delete config.$schema;
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(config, null, 2));
  writeFileSync(
    join(dir, ".dev.vars"),
    [
      `ENTRA_CLIENT_SECRET=${CLIENT_SECRET}`,
      `SESSION_SIGNING_KEY=${SESSION_SIGNING_KEY}`,
      `MASTER_KEY_V1=${masterKey}`,
      "",
    ].join("\n"),
  );
  return { real, config };
}

/* -------------------------------------------------------------------------- */
/* The run                                                                     */
/* -------------------------------------------------------------------------- */

async function startWorker(scratch, mock, { masterKey } = {}) {
  const mockServer = await startMockEntraServer(mock);
  writeProject(scratch, {
    entraUrl: mockServer.url,
    ...(masterKey ? { masterKey } : {}),
  });
  const port = await freePort();
  const inspectorPort = await freePort();
  const wrangler = startWrangler(ROOT, scratch, port, inspectorPort, {
    verbose: VERBOSE,
  });
  const base = `http://127.0.0.1:${String(port)}`;
  await until(
    "wrangler dev to answer",
    async () => {
      if (wrangler.exited)
        throw new Error(
          `wrangler exited early:\n${wrangler.lines.slice(-30).join("\n")}`,
        );
      const response = await fetch(`${base}/__e2e/ping`);
      return (await response.text()) === "pong";
    },
    { timeoutMs: 120_000, everyMs: 400 },
  );
  return { mockServer, wrangler, base };
}

async function main() {
  const scratch = mkdtempSync(join(tmpdir(), "hq-e2e-"));
  const mock = await createMockEntra();
  let handles;
  let dryRunDir;
  const cleanup = async () => {
    const stopped = await stopWrangler(handles?.wrangler);
    await handles?.mockServer.close();
    if (!KEEP) {
      rmSync(scratch, { recursive: true, force: true });
      if (dryRunDir !== undefined)
        rmSync(dryRunDir, { recursive: true, force: true });
    }
    return stopped;
  };
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    note(`scratch directory: ${scratch}`);
    handles = await startWorker(scratch, mock);
    const { base, wrangler } = handles;
    check("wrangler dev --local started the generated e2e Worker", true, base);

    /* ---- helpers ---------------------------------------------------------- */
    const rpc = async (method, ...args) => {
      const response = await fetch(`${base}/__e2e/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, args }),
      });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(
          `rpc ${method} answered ${String(response.status)}: ${text.slice(0, 300)}`,
        );
      }
      if (response.status !== 200)
        throw new Error(`rpc ${method} failed: ${JSON.stringify(body)}`);
      return body.result;
    };
    const query = (sql, ...bindings) => rpc("e2eQuery", sql, bindings);
    const kinsta = () => rpc("e2eKinsta");
    const putCount = async () =>
      (await kinsta()).mutations.filter((line) => line.startsWith("PUT "))
        .length;
    const restoreCount = async () =>
      (await kinsta()).mutations.filter((line) =>
        /backups\/restore$/.test(line),
      ).length;

    const csrfOf = (b) =>
      createHmac("sha256", Buffer.from(SESSION_SIGNING_KEY, "base64"))
        .update(`csrf:${b.session?.split(".")[0] ?? ""}`)
        .digest("hex");

    const signIn = async (b, account) => {
      const login = await b.request("/auth/login?returnTo=%2F");
      const callback = new URL(
        mock.authorize(login.headers.get("location"), { account }),
      );
      return b.request(`${callback.pathname}${callback.search}`, {
        headers: { "sec-fetch-site": "cross-site" },
      });
    };

    /** A dashboard request as Datastar sends it. */
    const dash = async (b, path, signals) => {
      const response = await b.request(path, {
        kind: "xhr",
        method: signals === undefined ? "GET" : "POST",
        headers: {
          "datastar-request": "true",
          "x-novamira-dashboard-token": csrfOf(b),
          origin: PUBLIC_ORIGIN,
          ...(signals === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(signals === undefined ? {} : { body: JSON.stringify(signals) }),
      });
      return { status: response.status, text: await response.text(), response };
    };
    const confirmationIn = (text) =>
      /confirmation=([A-Za-z0-9_-]{43})/.exec(text)?.[1];

    /* ---- 1. sign in, pages render ----------------------------------------- */
    const alice = browser(base, PUBLIC_ORIGIN);
    const callback = await signIn(alice, ALICE);
    check(
      "1. sign in through the mock Entra: the callback installed a session",
      callback.status === 303 && Boolean(alice.session),
      callback.status,
    );
    const home = await alice.request("/");
    const homeText = await home.text();
    check(
      "1. GET / renders HTML (first-run acknowledgement) with the session's CSRF token in the page",
      home.status === 200 &&
        /text\/html/.test(home.headers.get("content-type") ?? "") &&
        homeText.includes(csrfOf(alice)),
      { status: home.status, bytes: homeText.length },
    );
    const ack = await dash(alice, "/_dashboard/app/acknowledge", {});
    check(
      "1. the first-run acknowledgement is accepted",
      ack.status === 200,
      ack.status,
    );
    const sitesPage = await alice.request("/sites");
    const sitesText = await sitesPage.text();
    check(
      "1. GET /sites renders after the acknowledgement",
      sitesPage.status === 200 && /Novamira HQ/.test(sitesText),
      sitesPage.status,
    );
    const stylesheet = await alice.request("/assets/app.css", { kind: "xhr" });
    check(
      "1. a gated asset is served to a signed-in user",
      stylesheet.status === 200,
      stylesheet.status,
    );
    await stylesheet.text();

    /* ---- 2. save a provider ------------------------------------------------ */
    const saved = await dash(alice, "/_dashboard/providers/save", {
      providerForm: {
        profile: "kinsta-main",
        provider: "kinsta",
        credentialValue: KINSTA_SECRET,
        companyId: "company-1",
      },
    });
    check(
      "2. save a provider through the dashboard (SSE) answers 200",
      saved.status === 200,
      saved.status,
    );
    check(
      "2. the response does not echo the secret",
      !saved.text.includes(KINSTA_SECRET),
    );
    const dump = await rpc("e2eDump");
    check(
      "2. the secret is stored encrypted: no table of the Durable Object holds the plaintext",
      typeof dump === "string" &&
        dump.length > 100 &&
        !dump.includes(KINSTA_SECRET),
      { dumpBytes: dump.length },
    );
    const credentialRows = await query("SELECT COUNT(*) AS n FROM credentials");
    check(
      "2. a credential row exists",
      credentialRows[0].n === 1,
      credentialRows,
    );
    const profileRows = await query(
      "SELECT name, provider, created_by FROM hosting_profiles",
    );
    check(
      "2. the profile write inside the event stream is attributed to the signed-in user (created_by)",
      profileRows.length === 1 &&
        profileRows[0].name === "kinsta-main" &&
        profileRows[0].created_by === ALICE.oid,
      profileRows,
    );

    /* ---- 3. sites through the fake provider ------------------------------- */
    const listed = await dash(
      alice,
      "/_dashboard/sites?profile=kinsta-main&refresh=1",
    );
    check(
      "3. sites are listed through the fake provider API (real guard, client and adapter)",
      listed.status === 200 && /Acme/.test(listed.text),
      listed.status,
    );
    const seen = await kinsta();
    check(
      "3. every provider request went to the fake with the stored secret as the bearer, and nothing else left",
      seen.requests.length >= 1 &&
        seen.requests.every(
          (r) => r.authorization === `Bearer ${KINSTA_SECRET}`,
        ) &&
        seen.unexpected.length === 0,
      { requests: seen.requests.length, unexpected: seen.unexpected },
    );

    /* ---- 4. push ----------------------------------------------------------- */
    const route = await dash(alice, "/_dashboard/pushes/save", {
      pushForm: {
        name: "acme-stg-to-live",
        hostingProfile: "kinsta-main",
        siteId: "site-1",
        siteLabel: "Acme",
        sourceEnvId: "env-stg",
        sourceEnvName: "Staging",
        targetEnvId: "env-live",
        targetEnvName: "Live",
        pushDb: true,
        pushFiles: true,
        searchReplace: false,
      },
    });
    check("4. a push route is saved", route.status === 200, route.status);
    const plan = await dash(
      alice,
      "/_dashboard/pushes/plan?push=acme-stg-to-live",
      {},
    );
    const confirmation = confirmationIn(plan.text);
    check(
      "4. push plan carries a one-use confirmation and sends nothing",
      Boolean(confirmation) && (await putCount()) === 0,
      { confirmation: Boolean(confirmation) },
    );
    const apply = await dash(
      alice,
      `/_dashboard/pushes/apply?confirmation=${confirmation}`,
      {},
    );
    check(
      "4. apply returns at once (the request is closed) and a job row is queued or already claimed",
      apply.status === 200,
      apply.status,
    );
    const jobStarted = await query(
      "SELECT id, kind, status, channel FROM jobs",
    );
    check(
      "4. exactly one push job row exists, started by the dashboard channel",
      jobStarted.length === 1 &&
        jobStarted[0].kind === "push" &&
        jobStarted[0].channel === "dashboard",
      jobStarted,
    );
    const pushJob = await until(
      "the alarm to run the push job (no request is open)",
      async () => {
        const [row] = await query(
          "SELECT status, operation_id FROM jobs WHERE kind = 'push'",
        );
        return row !== undefined &&
          ["observing", "succeeded", "failed", "needs_verification"].includes(
            row.status,
          )
          ? row
          : undefined;
      },
      { timeoutMs: 30_000, everyMs: 200 },
    );
    check(
      "4. the alarm ran the job through the at-most-once guard: the provider received EXACTLY ONE push",
      (await putCount()) === 1 && /^op-push-/.test(pushJob.operation_id ?? ""),
      pushJob,
    );
    await until(
      "the push to be observed to completion",
      async () =>
        (await query("SELECT status FROM jobs WHERE kind = 'push'"))[0]
          ?.status === "succeeded",
      { timeoutMs: 60_000, everyMs: 500 },
    );
    check("4. the job reached succeeded", true);
    const journal = await query("SELECT actor_oid, channel FROM history");
    check(
      "4. the journal attributes the alarm-run push to its starter (no request, actor from the job)",
      journal.length >= 1 &&
        journal.every(
          (row) => row.actor_oid === ALICE.oid && row.channel === "dashboard",
        ),
      journal,
    );
    const again = await dash(
      alice,
      `/_dashboard/pushes/apply?confirmation=${confirmation}`,
      {},
    );
    check(
      "4. a second apply of the same confirmation fails: no new job and no second push",
      again.status === 200 &&
        (await query("SELECT COUNT(*) AS n FROM jobs"))[0].n === 1 &&
        (await putCount()) === 1,
    );

    /* ---- 5. restore -------------------------------------------------------- */
    const target = "profile=kinsta-main&site=site-1&env=env-live";
    const restorePlan = await dash(
      alice,
      `/_dashboard/backups/plan?${target}`,
      {
        restoreForm: {
          backupId: "1111",
          notifiedUserId: "user-1",
          allContent: true,
        },
      },
    );
    const restoreId = confirmationIn(restorePlan.text);
    check(
      "5. restore plan verifies the backup in the target's catalog and issues a confirmation",
      Boolean(restoreId) && (await restoreCount()) === 0,
    );
    const restoreApply = await dash(
      alice,
      `/_dashboard/backups/apply?${target}&confirmation=${restoreId}`,
      {},
    );
    check("5. restore apply returns at once", restoreApply.status === 200);
    await until(
      "the restore job to succeed",
      async () =>
        (await query("SELECT status FROM jobs WHERE kind = 'restore'"))[0]
          ?.status === "succeeded",
      { timeoutMs: 60_000, everyMs: 500 },
    );
    check(
      "5. the alarm sent ONE restore and observed it to succeeded",
      (await restoreCount()) === 1,
    );
    const missing = await dash(alice, `/_dashboard/backups/plan?${target}`, {
      restoreForm: {
        backupId: "9999",
        notifiedUserId: "user-1",
        allContent: true,
      },
    });
    check(
      "5. a backup that is not in the target's catalog yields no confirmation",
      confirmationIn(missing.text) === undefined,
    );

    /* ---- 6. provider removal across two requests -------------------------- */
    const review = await dash(
      alice,
      "/_dashboard/providers/remove?profile=kinsta-main",
      {},
    );
    const removalId = /confirmation=([A-Za-z0-9_-]{8,64})/.exec(
      review.text,
    )?.[1];
    check(
      "6. removal review issues a confirmation and removes nothing",
      Boolean(removalId) &&
        (await query("SELECT COUNT(*) AS n FROM hosting_profiles"))[0].n === 1,
    );
    if (removalId !== undefined) {
      await dash(
        alice,
        `/_dashboard/providers/remove?profile=kinsta-main&confirmation=${removalId}`,
        {},
      );
    }
    knownGap(
      "6. removal confirmed in a SECOND request deletes the profile and its secret",
      (await query("SELECT COUNT(*) AS n FROM hosting_profiles"))[0].n === 0 &&
        (await query("SELECT COUNT(*) AS n FROM credentials"))[0].n === 0,
      "package A (the removal plan lives in a per-request handler closure in src/web/handlers/providers.ts)",
    );
    if (
      (await query("SELECT COUNT(*) AS n FROM hosting_profiles"))[0].n === 0
    ) {
      // Fixed upstream: re-create the account so the later scenarios still run.
      await dash(alice, "/_dashboard/providers/save", {
        providerForm: {
          profile: "kinsta-main",
          provider: "kinsta",
          credentialValue: KINSTA_SECRET,
          companyId: "company-1",
        },
      });
    }

    /* ---- 10. the OAuth finalizer in workerd ------------------------------- */
    const cookies = await (await fetch(`${base}/__e2e/cookies`)).json();
    check(
      "10. the OAuth response finalizer keeps every Set-Cookie and the response's own CSP, and adds the missing headers (in workerd)",
      cookies.cookies.length === 3 &&
        cookies.csp === "frame-ancestors 'none'" &&
        cookies.frame === "DENY",
      cookies,
    );

    /* ---- 7. MCP over a real OAuth authorization --------------------------- */
    const mcpFor = async (
      account,
      { scope = "hq:read", tick = ["hq:read"] } = {},
    ) => {
      const b = browser(base, PUBLIC_ORIGIN);
      const verifierBytes = Buffer.from(
        Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)),
      );
      const verifier = verifierBytes.toString("base64url");
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const authorizeQuery = new URLSearchParams({
        response_type: "code",
        client_id: OAUTH_CLIENT,
        redirect_uri: OAUTH_REDIRECT,
        state: "e2e-state",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${PUBLIC_ORIGIN}/mcp`,
        scope,
      });
      const consent = await b.request(`/authorize?${authorizeQuery}`);
      const consentHtml = await consent.text();
      const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1];
      const form = new URLSearchParams({
        handle: handle ?? "",
        decision: "approve",
      });
      for (const s of tick) form.append("scope", s);
      const submitted = await b.request("/authorize", {
        method: "POST",
        kind: "xhr",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: PUBLIC_ORIGIN,
        },
        body: form.toString(),
      });
      await submitted.text();
      const upstream = submitted.headers.get("location") ?? "";
      const callbackUrl = new URL(mock.authorize(upstream, { account }));
      const done = await b.request(
        `${callbackUrl.pathname}${callbackUrl.search}`,
        {
          headers: { "sec-fetch-site": "cross-site" },
        },
      );
      await done.text();
      const redirect = new URL(
        done.headers.get("location") ?? "https://invalid.example/",
      );
      const code = redirect.searchParams.get("code");
      const tokenResponse = await b.request("/oauth/token", {
        method: "POST",
        kind: "xhr",
        cookies: false,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code ?? "",
          redirect_uri: OAUTH_REDIRECT,
          client_id: OAUTH_CLIENT,
          code_verifier: verifier,
          resource: `${PUBLIC_ORIGIN}/mcp`,
        }).toString(),
      });
      const token = JSON.parse(await tokenResponse.text());
      return {
        consent,
        consentHtml,
        submitted,
        upstream,
        code,
        token,
        tokenStatus: tokenResponse.status,
        browser: b,
      };
    };
    const callMcp = async (accessToken, method, params = {}) => {
      const response = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.name === "string"
            ? { "mcp-name": params.name }
            : {}),
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      const text = await response.text();
      return { status: response.status, text, headers: response.headers };
    };

    const flow = await mcpFor(ALICE);
    check(
      "7. the consent page is served by the real OAuth composition in workerd, with its own CSP (frame-ancestors) and Referrer-Policy: same-origin",
      flow.consent.status === 200 &&
        (flow.consent.headers.get("content-security-policy") ?? "").includes(
          "frame-ancestors 'none'",
        ) &&
        flow.consent.headers.get("referrer-policy") === "same-origin",
      {
        status: flow.consent.status,
        csp: flow.consent.headers.get("content-security-policy"),
      },
    );
    check(
      "7. consent -> Entra upstream -> callback produced an authorization code, and /oauth/token a bearer token (KV, crypto and the Entra exchange all in workerd)",
      Boolean(flow.code) &&
        flow.tokenStatus === 200 &&
        Boolean(flow.token.access_token),
      { code: Boolean(flow.code), status: flow.tokenStatus },
    );
    check(
      "7. POST /authorize's 302 kept every Set-Cookie (consent clear, upstream binding, sealed cookie)",
      flow.submitted.headers.getSetCookie().length >= 2,
      flow.submitted.headers.getSetCookie().map((c) => c.split("=")[0]),
    );
    const tools = await callMcp(flow.token.access_token, "tools/list");
    const toolNames =
      JSON.parse(tools.text).result?.tools?.map((t) => t.name) ?? [];
    check(
      "7. tools/list with the bearer token reaches the MCP handler in the Durable Object",
      tools.status === 200 && toolNames.includes("hosting_sites_list"),
      { status: tools.status, tools: toolNames.length },
    );
    const sites = await callMcp(flow.token.access_token, "tools/call", {
      name: "hosting_sites_list",
      arguments: { profile: "kinsta-main" },
    });
    check(
      "7. a read tool runs through the real guard and adapter against the fake provider",
      sites.status === 200 && /Acme/.test(sites.text),
      sites.status,
    );
    const putsBefore = await putCount();
    const denied = await callMcp(flow.token.access_token, "tools/call", {
      name: "hosting_environment_push_plan",
      arguments: { route: "acme-stg-to-live" },
    });
    check(
      "7. a tool whose scope the grant lacks is 403 insufficient_scope before anything happens",
      denied.status === 403 &&
        /insufficient_scope/.test(
          denied.headers.get("www-authenticate") ?? "",
        ) &&
        (await putCount()) === putsBefore,
      denied.status,
    );
    const anonymousMcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    check(
      "7. /mcp without a bearer token is 401 with a Bearer challenge",
      anonymousMcp.status === 401 &&
        /^Bearer/.test(anonymousMcp.headers.get("www-authenticate") ?? ""),
      anonymousMcp.status,
    );
    await anonymousMcp.text();
    const auditRead = await query(
      "SELECT kind FROM audit WHERE kind = 'mcp.tool_call'",
    );
    check(
      "7. the denied call is audited in the Durable Object",
      auditRead.length >= 1,
      auditRead.length,
    );

    /* ---- 8. the admin kill switch ----------------------------------------- */
    const bob = browser(base, PUBLIC_ORIGIN);
    await signIn(bob, BOB);
    await dash(bob, "/_dashboard/app/acknowledge", {});
    const bobMcp = await mcpFor(BOB, {
      scope: "hq:read hq:push",
      tick: ["hq:read", "hq:push"],
    });
    check(
      "8. a second person signed in and authorised an AI client",
      Boolean(bob.session) && Boolean(bobMcp.token.access_token),
    );
    check(
      "8. before the kill: Bob's dashboard and MCP token work",
      (await dash(bob, "/_dashboard/sites?profile=kinsta-main")).status ===
        200 &&
        (await callMcp(bobMcp.token.access_token, "tools/list")).status === 200,
    );
    // Bob starts a push; AFTER the plan (which reads the provider too) hold the
    // provider read so the job is RUNNING and has not sent anything yet.
    const bobPlan = await dash(
      bob,
      "/_dashboard/pushes/plan?push=acme-stg-to-live",
      {},
    );
    const bobConfirmation = confirmationIn(bobPlan.text);
    check(
      "8. Bob planned a push (a confirmation bound to him)",
      Boolean(bobConfirmation),
    );
    await rpc("e2eHold", "^GET /sites/site-1/environments$");
    await dash(
      bob,
      `/_dashboard/pushes/apply?confirmation=${bobConfirmation}`,
      {},
    );
    await until(
      "Bob's job to be running with the provider read held",
      async () =>
        (await rpc("e2eHoldReached")) &&
        (
          await query(
            "SELECT status FROM jobs WHERE actor_key LIKE ? AND kind = 'push' ORDER BY created_at DESC LIMIT 1",
            `%${BOB.oid}`,
          )
        )[0]?.status === "running",
      { timeoutMs: 30_000, everyMs: 200 },
    );
    const putsBeforeKill = await putCount();

    const adminPage = await alice.request("/admin");
    const adminHtml = await adminPage.text();
    check(
      "8. GET /admin (administrator) is a server-rendered page with the session's CSRF token",
      adminPage.status === 200 &&
        adminHtml.includes(csrfOf(alice)) &&
        !adminHtml.includes(BOB.oid),
      adminPage.status,
    );
    const bobAdmin = await bob.request("/admin", { kind: "xhr" });
    const bobUnknown = await bob.request("/admin-nothing", { kind: "xhr" });
    const [adminAnswer, unknownAnswer] = [
      { status: bobAdmin.status, body: await bobAdmin.text() },
      { status: bobUnknown.status, body: await bobUnknown.text() },
    ];
    check(
      "8. a non-administrator gets exactly the answer of an unknown path",
      adminAnswer.status === unknownAnswer.status &&
        adminAnswer.body === unknownAnswer.body,
      { admin: adminAnswer.status, unknown: unknownAnswer.status },
    );
    const noCsrf = await alice.request("/admin/principals/revoke", {
      method: "POST",
      kind: "xhr",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        "sec-fetch-mode": "navigate",
        accept: "application/json",
      },
      body: new URLSearchParams({ oid: BOB.oid }).toString(),
    });
    check(
      "8. revoke without the CSRF token is 403 and disables nobody",
      noCsrf.status === 403 &&
        (
          await query(
            "SELECT COUNT(*) AS n FROM principals WHERE disabled_at IS NOT NULL",
          )
        )[0].n === 0,
      noCsrf.status,
    );
    const revoke = await alice.request("/admin/principals/revoke", {
      method: "POST",
      kind: "xhr",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        // What a real browser form post sends under Referrer-Policy: no-referrer.
        origin: "null",
        "sec-fetch-mode": "navigate",
        accept: "application/json",
      },
      body: new URLSearchParams({
        oid: BOB.oid,
        csrf: csrfOf(alice),
      }).toString(),
    });
    const report = JSON.parse(await revoke.text());
    check(
      "8. admin revoke (a browser-style form post with Origin: null) succeeds and reports what it cut",
      revoke.status === 200 &&
        report.ok === true &&
        report.sessionsRevoked >= 1 &&
        report.grantsFound >= 1 &&
        report.runningJobsCancelled >= 1,
      report,
    );
    const afterDash = await dash(bob, "/_dashboard/sites?profile=kinsta-main");
    check(
      "8. Bob's live dashboard session is cut",
      afterDash.status === 401 || afterDash.status === 403,
      afterDash.status,
    );
    const afterMcp = await callMcp(bobMcp.token.access_token, "tools/list");
    check(
      "8. Bob's MCP token is dead on its very next call",
      afterMcp.status === 401,
      afterMcp.status,
    );
    await rpc("e2eReleaseAll");
    const cancelled = await until(
      "Bob's running job to settle after the cancel",
      async () => {
        const [row] = await query(
          "SELECT status FROM jobs WHERE actor_key LIKE ? AND kind = 'push' ORDER BY created_at DESC LIMIT 1",
          `%${BOB.oid}`,
        );
        return row !== undefined && row.status !== "running" ? row : undefined;
      },
      { timeoutMs: 30_000, everyMs: 200 },
    );
    check(
      "8. Bob's running job was cancelled before it sent anything",
      cancelled.status === "failed" && (await putCount()) === putsBeforeKill,
      { status: cancelled.status },
    );
    const killAudit = await query(
      "SELECT actor_key, kind, subject FROM audit WHERE kind IN ('principal.disabled', 'principal.jobs_cancelled') ORDER BY id",
    );
    check(
      "8. the kill is audited with the administrator as actor",
      killAudit.some(
        (row) =>
          row.kind === "principal.disabled" &&
          row.subject === `${TENANT_ID}:${BOB.oid}` &&
          row.actor_key === `${TENANT_ID}:${ALICE.oid}`,
      ),
      killAudit,
    );
    const aliceStill = await dash(
      alice,
      "/_dashboard/sites?profile=kinsta-main",
    );
    check(
      "8. the administrator's own session is untouched",
      aliceStill.status === 200,
    );

    /* ---- 9. a Durable Object reset mid-job -------------------------------- */
    const instanceBefore = await rpc("e2eInstanceId");
    const resetPlan = await dash(
      alice,
      "/_dashboard/pushes/plan?push=acme-stg-to-live",
      {},
    );
    const resetConfirmation = confirmationIn(resetPlan.text);
    await rpc("e2eHold", "^GET /sites/site-1/environments$");
    const putsBeforeReset = await putCount();
    await dash(
      alice,
      `/_dashboard/pushes/apply?confirmation=${resetConfirmation}`,
      {},
    );
    await until(
      "the job to be running with its read held",
      async () =>
        (await rpc("e2eHoldReached")) &&
        (
          await query(
            "SELECT status FROM jobs WHERE actor_key LIKE ? AND kind = 'push' ORDER BY created_at DESC LIMIT 1",
            `%${ALICE.oid}`,
          )
        )[0]?.status === "running",
      { timeoutMs: 30_000, everyMs: 200 },
    );
    let aborted = "no";
    try {
      await rpc("e2eAbort");
      aborted = "resolved";
    } catch (error) {
      aborted = `rejected (${String(error.message).slice(0, 60)})`;
    }
    note(`ctx.abort() answered: ${aborted}`);
    // The next request boots a NEW instance, which interrupts the orphan.
    const instanceAfter = await until(
      "a fresh Durable Object instance",
      async () => {
        try {
          return await rpc("e2eInstanceId");
        } catch {
          return undefined;
        }
      },
      { timeoutMs: 30_000, everyMs: 300 },
    );
    check(
      "9. ctx.abort() produced a fresh Durable Object instance (the in-memory state was lost)",
      instanceAfter !== instanceBefore,
      { before: instanceBefore, after: instanceAfter },
    );
    const interrupted = await until(
      "the new instance to interrupt the orphaned job",
      async () => {
        const [row] = await query(
          "SELECT status FROM jobs WHERE actor_key LIKE ? AND kind = 'push' ORDER BY created_at DESC LIMIT 1",
          `%${ALICE.oid}`,
        );
        return row?.status === "needs_verification" ? row : undefined;
      },
      { timeoutMs: 30_000, everyMs: 300 },
    );
    check(
      "9. the new instance interrupted the orphaned job: needs_verification, never replayed",
      interrupted.status === "needs_verification",
      interrupted,
    );
    const interruptRows = await query(
      "SELECT COUNT(*) AS n FROM audit WHERE kind = 'job.interrupted'",
    );
    check(
      "9. the interruption is audited (job.interrupted)",
      interruptRows[0].n >= 1,
      interruptRows,
    );
    // Release the held read of the DEAD instance: if its continuation still runs, the guard
    // must refuse to send because the job is no longer `running`.
    await rpc("e2eReleaseAll");
    await sleep(2500);
    check(
      "9. nothing was sent after the reset, from the old or the new instance (at-most-once)",
      (await putCount()) === putsBeforeReset,
      { before: putsBeforeReset, after: await putCount() },
    );

    const far = await rpc("e2eFarAlarm");
    check(
      "the runtime (wrangler dev) accepts an alarm 400 days out: the audit retention wake (production limit not verifiable here)",
      far.accepted === true,
      far,
    );

    /* ---- logs, errors, secrets -------------------------------------------- */
    const workerLogs = JSON.stringify(
      await (await fetch(`${base}/__e2e/logs`)).json(),
    );
    const doLogs = JSON.stringify(await rpc("e2eLogs"));
    for (const [label, text] of [
      ["Worker", workerLogs],
      ["Durable Object", doLogs],
    ]) {
      check(
        `${label} log events never contain a secret, the session key, a bearer token or a cookie`,
        !text.includes(CLIENT_SECRET) &&
          !text.includes(SESSION_SIGNING_KEY) &&
          !text.includes(KINSTA_SECRET) &&
          !text.includes(flow.token.access_token) &&
          !text.includes(alice.session ?? "never"),
        text.length,
      );
    }
    const workerEnv = await (await fetch(`${base}/__e2e/worker-env`)).json();
    check(
      "process.env is empty in the Worker while env bindings work",
      workerEnv.processEnvKeys.length === 0 &&
        workerEnv.secretType === "string",
      workerEnv,
    );
    const errors = wrangler.lines.filter(
      (line) =>
        /\b(ERROR|Uncaught|TypeError|Illegal invocation|No such module)\b/.test(
          line,
        ) &&
        !/Durable Object reset|e2e: simulated eviction|simulated eviction/.test(
          line,
        ),
    );
    check(
      "wrangler's output has no ERROR / Uncaught / TypeError / Illegal invocation (the e2e's own reset excepted)",
      errors.length === 0,
      errors.slice(0, 4),
    );
  } finally {
    const stopped = await cleanup();
    check("the wrangler process group is gone", stopped.gone, stopped);
  }

  /* ---- 11. a Durable Object that cannot boot ------------------------------ */
  const scratch2 = mkdtempSync(join(tmpdir(), "hq-e2e-boot-"));
  const mock2 = await createMockEntra();
  let second;
  try {
    second = await startWorker(scratch2, mock2, { masterKey: "not-base64-!!" });
    const probe = await (
      await fetch(`${second.base}/__e2e/forge?sid=${"A".repeat(43)}`)
    ).json();
    check(
      "11. a Durable Object that cannot boot (bad master key) answers 503 service_unavailable, not a reset loop",
      probe.status === 503 && /service_unavailable/.test(probe.body),
      probe,
    );
    check(
      "11. the failure is not echoed (no key material in the answer)",
      !probe.body.includes("not-base64"),
    );
  } finally {
    const stopped = await stopWrangler(second?.wrangler);
    await second?.mockServer.close();
    if (!KEEP) rmSync(scratch2, { recursive: true, force: true });
    check(
      "11. the second wrangler process group is gone",
      stopped.gone,
      stopped,
    );
  }

  /* ---- 12. wrangler deploy --dry-run ------------------------------------- */
  dryRun();
}

function dryRun() {
  const outdir = mkdtempSync(join(tmpdir(), "hq-e2e-dry-"));
  try {
    // The assets directory is generated: build it exactly as `bun run deploy` does.
    for (const script of ["legal-notices.mjs", "copy-static.mjs"]) {
      const built = spawnSync(
        process.execPath,
        [join(ROOT, "scripts", script)],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      if (built.status !== 0)
        throw new Error(`${script} failed: ${built.stderr}`);
    }
    const run = spawnSync(
      join(ROOT, "node_modules", ".bin", "wrangler"),
      ["deploy", "--dry-run", "--outdir", outdir],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          WRANGLER_SEND_METRICS: "false",
          NO_COLOR: "1",
          CI: "1",
        },
        timeout: 240_000,
      },
    );
    const output = `${run.stdout}\n${run.stderr}`;
    const size = /Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/.exec(
      output,
    );
    check(
      "12. wrangler deploy --dry-run bundles the production entry with zero errors",
      run.status === 0 && size !== null && !/\bERROR\b/.test(output),
      size === null
        ? output.slice(-400)
        : { totalKiB: size[1], gzipKiB: size[2] },
    );
    if (size !== null)
      note(`bundle size: ${size[1]} KiB (gzip ${size[2]} KiB)`);
    const bundle = readFileSync(join(outdir, "worker.js"), "utf8");
    const imports = new Set(
      [...bundle.matchAll(/from\s*"((?:node:)?[a-z_/:]+)"/g)].map((m) => m[1]),
    );
    note(`bundle imports: ${[...imports].sort().join(", ")}`);
    const forbidden = [
      "fs",
      "fs/promises",
      "child_process",
      "readline",
      "os",
      "net",
      "http",
      "https",
      "tls",
      "worker_threads",
      "vm",
    ];
    const bad = [...imports].filter((name) =>
      forbidden.includes(name.replace(/^node:/, "")),
    );
    check(
      "12. the bundle imports no node:fs / child_process / readline / os (or network, vm, worker_threads) module",
      imports.size > 0 && bad.length === 0,
      bad,
    );
    const desktop = [
      "ai.novamira.hq",
      "NOVAMIRA_HQ_HOME",
      "NOVAMIRA_HQ_SITE_CLI",
      "native/macos",
      "Developer ID",
      "@novamira/cli",
      "keychain",
    ].filter((word) => bundle.toLowerCase().includes(word.toLowerCase()));
    check(
      "12. the bundle contains no desktop strings",
      desktop.length === 0,
      desktop,
    );
    check(
      "12. the bundle's only cloudflare: import is the platform's (cloudflare:workers)",
      [...bundle.matchAll(/from\s*"(cloudflare:[a-z]+)"/g)].every(
        (m) => m[1] === "cloudflare:workers",
      ),
    );
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  check(
    "the e2e run completed without an exception",
    false,
    String(error?.stack ?? error),
  );
}

const failed = results.filter((result) => !result.ok && !result.gap);
const gaps = results.filter((result) => result.gap);
process.stdout.write(
  `\n${String(results.length - failed.length - gaps.length)} passed, ${String(failed.length)} failed, ${String(gaps.length)} known gap(s)\n`,
);
for (const gap of gaps) process.stdout.write(`  known gap: ${gap.name}\n`);
process.exit(failed.length === 0 ? 0 : 1);
