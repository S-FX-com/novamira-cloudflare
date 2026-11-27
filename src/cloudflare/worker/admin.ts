// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The administrator's kill switch (DESIGN section 3): offboarding a person from
 * the browser, with no `wrangler` access.
 *
 * | route | what |
 * |---|---|
 * | `GET /admin` | a server-rendered page with two small forms (an Entra object id each); no listing of people |
 * | `POST /admin/principals/revoke` | disable the principal, end their sessions, delete their pending confirmations, fail their queued jobs, stop their running jobs, revoke every OAuth grant |
 * | `POST /admin/principals/enable` | re-admit the principal (old sessions and grants stay dead) |
 *
 * **These routes are not anonymous.** They sit behind a valid dashboard session
 * whose `oid` is in `ADMIN_OIDS`, and a state-changing request must carry that
 * session's CSRF token. The order of the checks is the contract:
 *
 * 1. *Is the caller an administrator?* The Durable Object's own verdict on the
 *    session (`resolveAdminSession`: not just the cookie's MAC: revoked, idle,
 *    expired and disabled sessions all fail), and the `oid` against
 *    `config.adminOids`. If not, {@link handleAdmin} returns `null` and the
 *    caller treats the request like any other path of that session: the
 *    dashboard answers its ordinary 404 (or 405), so the route does not reveal
 *    itself. The same when `ADMIN_OIDS` is empty (the feature is off).
 * 2. *CSRF* (403): header `X-Novamira-Dashboard-Token`, or a `csrf` form field
 *    (a plain HTML form cannot set a header).
 * 3. *The object id's shape* (400): a GUID, nothing else.
 * 4. *Revoking yourself* (409): refused unless the form says `confirm_self=yes`.
 *
 * The target is always `config.tenantId:<oid>`: an administrator cannot name
 * another tenant's principal.
 *
 * **Revoke is retry-aware.** The Durable Object disables the principal FIRST
 * (`killPrincipal`, which also stops the principal's running jobs), then every
 * OAuth grant is revoked in the library and only then removed from the grant
 * index. A grant that could not be revoked stays in the index, the answer is
 * `502` with the failures, and the administrator runs the same revoke again.
 * Revoking an already revoked principal is safe (it is idempotent).
 *
 * Audit rows (`principal.disabled`, `principal.enabled`) are written by the
 * Durable Object with the administrator as `by`; this module also emits a
 * secret-free log event for every attempt, refusals included.
 */

import { actorKey, type Actor } from "../actor.js";
import type { AuthConfig } from "../auth/config.js";
import { CSRF_HEADER, csrfTokenFor, verifyCsrf } from "../auth/session.js";
import { SECURITY_HEADERS } from "../http/guards.js";
import { killPrincipalGrants } from "../mcp/kill.js";
import type { GrantAdmin } from "../mcp/types.js";
import type { GrantRpc, KillPrincipalReport } from "../workspace-port.js";
import { emit, errorName, type LogSink } from "./log.js";
import { jsonError } from "./responses.js";

export const ADMIN_PAGE_PATH = "/admin";
export const ADMIN_REVOKE_PATH = "/admin/principals/revoke";
export const ADMIN_ENABLE_PATH = "/admin/principals/enable";

/** The paths a browser form posts to: they need the `Origin: null` allowance of the guards. */
export const ADMIN_FORM_PATHS: readonly string[] = [
  ADMIN_REVOKE_PATH,
  ADMIN_ENABLE_PATH,
];

/** What the Durable Object says about the session behind a cookie. */
export type AdminSessionResult =
  | {
      readonly ok: true;
      readonly actor: {
        readonly tid: string;
        readonly oid: string;
        readonly upn?: string;
        readonly name?: string;
      };
    }
  | { readonly ok: false };

/** The one RPC the admin routes need beyond the grant RPC. */
export interface AdminSessionRpc {
  /** The identity behind a LIVE session (the full session verdict), or `{ ok: false }`. */
  resolveAdminSession(sid: string): Promise<AdminSessionResult>;
}

export interface AdminDependencies {
  readonly config: Pick<AuthConfig, "adminOids" | "tenantId" | "sessionKey">;
  readonly workspace: () => AdminSessionRpc &
    Pick<GrantRpc, "killPrincipal" | "removeGrant" | "enablePrincipal">;
  /** `getOAuthApi(options, env)`: the OAuth library's grant administration. */
  readonly oauth: () => GrantAdmin;
  readonly log?: LogSink;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_FORM_BYTES = 4096;
const TRUTHY = new Set(["yes", "true", "on", "1"]);

type AdminRoute = "page" | "revoke" | "enable";

function routeOf(method: string, pathname: string): AdminRoute | undefined {
  if (method === "GET" && pathname === ADMIN_PAGE_PATH) return "page";
  if (method === "POST" && pathname === ADMIN_REVOKE_PATH) return "revoke";
  if (method === "POST" && pathname === ADMIN_ENABLE_PATH) return "enable";
  return undefined;
}

/** Is this an admin path with an admin method (so the admin check applies)? */
export function isAdminRoute(method: string, pathname: string): boolean {
  return routeOf(method, pathname) !== undefined;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function htmlPage(status: number, heading: string, body: string): Response {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(heading)} - Novamira HQ</title>
    <link rel="stylesheet" href="/assets/app.css" />
  </head>
  <body>
    <main>
      <h1>${escapeHtml(heading)}</h1>
${body}
      <p><a href="${ADMIN_PAGE_PATH}">Back to administration</a> &middot; <a href="/">Back to Novamira HQ</a></p>
    </main>
  </body>
</html>
`,
    { status, headers },
  );
}

function wantsJson(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("application/json");
}

function adminPage(csrf: string): Response {
  const token = escapeHtml(csrf);
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Administration - Novamira HQ</title>
    <link rel="stylesheet" href="/assets/app.css" />
  </head>
  <body>
    <main>
      <h1>Administration</h1>
      <h2>Disable a person</h2>
      <p>Use this when someone leaves. It ends their sessions, removes their pending confirmations, stops their jobs and revokes every AI client they authorised. Find the Entra object ID in the Microsoft Entra admin center.</p>
      <form method="post" action="${ADMIN_REVOKE_PATH}">
        <p>
          <label>Entra object ID
            <input name="oid" required minlength="36" maxlength="36" pattern="[0-9A-Fa-f\\-]{36}" autocomplete="off" spellcheck="false" />
          </label>
        </p>
        <p>
          <label>
            <input type="checkbox" name="confirm_self" value="yes" />
            This is my own account. Disable it anyway.
          </label>
        </p>
        <input type="hidden" name="csrf" value="${token}" />
        <p><button type="submit">Disable access</button></p>
      </form>
      <h2>Enable a person again</h2>
      <p>Lets the person sign in again. Their earlier sessions and AI client authorisations stay revoked.</p>
      <form method="post" action="${ADMIN_ENABLE_PATH}">
        <p>
          <label>Entra object ID
            <input name="oid" required minlength="36" maxlength="36" pattern="[0-9A-Fa-f\\-]{36}" autocomplete="off" spellcheck="false" />
          </label>
        </p>
        <input type="hidden" name="csrf" value="${token}" />
        <p><button type="submit">Enable access</button></p>
      </form>
      <p><a href="/">Back to Novamira HQ</a></p>
    </main>
  </body>
</html>
`,
    { status: 200, headers },
  );
}

interface AdminForm {
  readonly oid: string;
  readonly confirmSelf: boolean;
  readonly csrf: string | null;
}

/** The form (urlencoded) or JSON body, bounded. `null` for anything else or an oversized body. */
async function readForm(request: Request): Promise<AdminForm | null> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  const urlencoded = type.startsWith("application/x-www-form-urlencoded");
  const json = type.startsWith("application/json");
  if ((!urlencoded && !json) || request.body === null) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_FORM_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  const text = chunks.join("") + decoder.decode();
  let fields: Record<string, string>;
  if (urlencoded) {
    fields = Object.fromEntries(new URLSearchParams(text));
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    fields = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") fields[key] = value;
      else if (typeof value === "boolean") fields[key] = String(value);
    }
  }
  return {
    oid: (fields.oid ?? "").trim().toLowerCase(),
    confirmSelf: TRUTHY.has((fields.confirm_self ?? "").trim().toLowerCase()),
    csrf: fields.csrf ?? null,
  };
}

function refusal(
  request: Request,
  status: number,
  code: string,
  message: string,
): Response {
  if (wantsJson(request)) return jsonError(status, code, message);
  return htmlPage(
    status,
    "Request not completed",
    `      <p>${escapeHtml(message)}</p>`,
  );
}

function reportBody(
  action: "revoked" | "enabled",
  target: string,
  report: KillPrincipalReport | undefined,
  failures: readonly { readonly grantId: string; readonly errorName: string }[],
): Record<string, unknown> {
  return {
    ok: failures.length === 0,
    action,
    principal: target,
    ...(report === undefined
      ? {}
      : {
          sessionsRevoked: report.sessionsRevoked,
          confirmationsDeleted: report.confirmationsDeleted,
          queuedJobsFailed: report.queuedJobsFailed,
          runningJobsCancelled: report.runningJobsCancelled ?? 0,
          grantsFound: report.grantIds.length,
        }),
    failures: failures.map((failure) => ({
      grantId: failure.grantId,
      errorName: failure.errorName,
    })),
  };
}

/**
 * Serve an admin route for the holder of session `sid`, or return `null` when
 * the request is not one the caller may know exists (not an admin route, the
 * feature is off, the session is not live, or the person is not an
 * administrator): the caller then continues exactly as for any other path.
 */
export async function handleAdmin(
  request: Request,
  pathname: string,
  sid: string,
  deps: AdminDependencies,
): Promise<Response | null> {
  const route = routeOf(request.method, pathname);
  if (route === undefined || deps.config.adminOids.length === 0) return null;
  const workspace = deps.workspace();
  const session = await workspace.resolveAdminSession(sid);
  if (!session.ok || !deps.config.adminOids.includes(session.actor.oid)) {
    return null;
  }
  const admin: Actor = {
    oid: session.actor.oid,
    tid: session.actor.tid,
    channel: "dashboard",
    ...(session.actor.upn === undefined ? {} : { upn: session.actor.upn }),
    ...(session.actor.name === undefined ? {} : { name: session.actor.name }),
  };

  if (route === "page") {
    return adminPage(await csrfTokenFor(sid, deps.config.sessionKey));
  }

  const form = await readForm(request);
  const presented = request.headers.get(CSRF_HEADER) ?? form?.csrf ?? null;
  if (!(await verifyCsrf(presented, sid, deps.config.sessionKey))) {
    emit(deps.log, {
      event: "admin.refused",
      action: route,
      reason: "csrf_invalid",
    });
    return refusal(
      request,
      403,
      "csrf_invalid",
      "The request could not be verified. Reload the administration page and try again.",
    );
  }
  const oid = form?.oid ?? "";
  if (!GUID.test(oid)) {
    emit(deps.log, {
      event: "admin.refused",
      action: route,
      reason: "invalid_oid",
    });
    return refusal(
      request,
      400,
      "invalid_oid",
      "Enter the person's Entra object ID: 36 characters in the form 00000000-0000-0000-0000-000000000000.",
    );
  }
  const principalKey = actorKey({ tid: deps.config.tenantId, oid });

  if (route === "enable") {
    await workspace.enablePrincipal({ principalKey, by: admin });
    emit(deps.log, { event: "admin.enabled", principal: principalKey });
    const body = reportBody("enabled", principalKey, undefined, []);
    return wantsJson(request)
      ? Response.json(body)
      : htmlPage(
          200,
          "Access enabled",
          `      <p>${escapeHtml(oid)} can sign in again. Their earlier sessions and AI client authorisations remain revoked.</p>`,
        );
  }

  if (oid === admin.oid && form?.confirmSelf !== true) {
    emit(deps.log, {
      event: "admin.refused",
      action: "revoke",
      reason: "self_not_confirmed",
    });
    return refusal(
      request,
      409,
      "self_revoke_not_confirmed",
      'That is your own account. Disabling it ends your session and you will not be able to sign in again until another administrator enables you. Tick "This is my own account" and submit again if you really mean it.',
    );
  }

  // The OAuth library is reached lazily, per call: if it cannot be composed
  // the principal is STILL disabled first (inside `killPrincipalGrants`) and the
  // failure is reported as a failed revocation to retry, never as "nothing done".
  const oauth: GrantAdmin = {
    revokeGrant: (grantId, userId) => deps.oauth().revokeGrant(grantId, userId),
    listUserGrants: (userId, listOptions) =>
      deps.oauth().listUserGrants(userId, listOptions),
  };
  let result;
  try {
    result = await killPrincipalGrants(
      { grants: workspace, oauth },
      principalKey,
      { by: admin, reason: "administrator" },
    );
  } catch (error) {
    emit(deps.log, {
      event: "admin.failed",
      action: "revoke",
      errorName: errorName(error),
    });
    return refusal(
      request,
      502,
      "revoke_failed",
      "The revocation did not complete. Run it again; revoking is safe to repeat.",
    );
  }
  emit(deps.log, {
    event: "admin.revoked",
    principal: principalKey,
    grants: result.revoked.length,
    failures: result.failures.length,
  });
  const body = reportBody(
    "revoked",
    principalKey,
    result.report,
    result.failures,
  );
  if (result.failures.length > 0) {
    // The principal is already disabled; some grants could not be revoked.
    return wantsJson(request)
      ? Response.json(body, { status: 502 })
      : htmlPage(
          502,
          "Access disabled, but some authorisations remain",
          `      <p>${escapeHtml(oid)} is disabled and cannot sign in or use any AI client, but ${String(result.failures.length)} authorisation(s) could not be revoked in the OAuth store. Run the same revocation again.</p>`,
        );
  }
  return wantsJson(request)
    ? Response.json(body)
    : htmlPage(
        200,
        "Access disabled",
        `      <p>${escapeHtml(oid)} is disabled. Sessions ended: ${String(result.report.sessionsRevoked)}. Pending confirmations removed: ${String(result.report.confirmationsDeleted)}. Queued jobs stopped: ${String(result.report.queuedJobsFailed)}. Running jobs told to stop: ${String(result.report.runningJobsCancelled ?? 0)}. AI client authorisations revoked: ${String(result.revoked.length)}.</p>`,
      );
}
