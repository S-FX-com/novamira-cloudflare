// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CliError } from "../../errors.js";
import { asRecord } from "../../json.js";
import { compareSemverStrings, isSemver } from "../../semver.js";
import type {
  ActionRequest,
  NovamiraInspection,
  SetupCleanupInput,
} from "../client.js";
import { jsonBody, type HttpClient } from "../http-client.js";
import {
  downloadNovamiraArchive,
  providerTransfer,
} from "../novamira-archive.js";
import {
  CleanupNotAutomaticError,
  createPlacementTracker,
  SETUP_SLUG,
  setupSlug,
  stampSetupError,
  type PlacementTracker,
  type TemporaryEvidence,
} from "../setup-run.js";
import type { ActionResult } from "../types.js";
import { hostingerInstaller } from "./hostinger-installer.js";

export { NOVAMIRA_SOURCE as HOSTINGER_NOVAMIRA_SOURCE } from "../novamira-archive.js";
const MINIMUM_VERSION = "1.11.1";
type SetupRequest = Extract<ActionRequest, { kind: "setup-novamira" }>;

export async function hostingerPluginInventory(
  http: HttpClient,
  envId: string,
): Promise<unknown> {
  const all = rows(
    await http.json({
      path:
        http.baseUrl.replace(/\/$/, "") +
        "/api/hosting/v1/wordpress/installations",
    }),
  );
  const matches = all.filter(
    (entry) =>
      String(entry.id) === envId ||
      `${String(entry.username)}:${String(entry.domain)}` === envId ||
      entry.domain === envId,
  );
  const entry = matches[0];
  if (
    matches.length !== 1 ||
    typeof entry?.username !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(entry.username) ||
    !/^\d+$/.test(String(entry.id)) ||
    entry.is_valid !== true
  )
    fail("Hostinger WordPress target is missing or ambiguous.");
  return http.json({
    path:
      http.baseUrl.replace(/\/$/, "") +
      `/api/hosting/v1/accounts/${encodeURIComponent(entry.username)}/wordpress/${String(entry.id)}/plugins`,
  });
}

function fail(message: string): never {
  throw new CliError("provider_error", message);
}

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((row) => !asRecord(row)))
    fail("Hostinger returned an invalid inventory; setup stopped.");
  return value as Record<string, unknown>[];
}

function unwrap(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  const data = asRecord(record?.data);
  if (!record) fail("Hostinger returned an invalid setup response.");
  return data ?? record;
}

function items(value: unknown): Record<string, unknown>[] {
  const result = unwrap(value);
  const entries = rows(result.items);
  if (
    typeof result.total_items !== "number" ||
    result.total_items !== entries.length
  )
    fail(
      "Hostinger file listing is incomplete; setup stopped without overwriting files.",
    );
  return entries;
}

function transfer(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  return providerTransfer(fetcher, url, init, "Hostinger");
}

type Api = (
  path: string,
  body?: unknown,
  overrideSignal?: AbortSignal,
) => Promise<unknown>;

interface Located {
  readonly installation: Record<string, unknown>;
  readonly username: string;
  readonly domain: string;
  readonly id: string;
  readonly account: string;
  readonly pluginsPath: string;
}

function apiOf(http: HttpClient, signal: AbortSignal): Api {
  return (path, body, overrideSignal = signal) =>
    http.json({
      path: http.baseUrl.replace(/\/$/, "") + path,
      signal: overrideSignal,
      ...(body === undefined
        ? {}
        : { method: "POST", body: jsonBody(body), retry: { maxAttempts: 1 } }),
    });
}

/** The one verified WordPress installation an environment id names. */
async function locate(api: Api, envId: string): Promise<Located> {
  const all = rows(await api("/api/hosting/v1/wordpress/installations"));
  const matches = all.filter(
    (entry) =>
      String(entry.id) === envId ||
      `${String(entry.username)}:${String(entry.domain)}` === envId ||
      entry.domain === envId,
  );
  if (matches.length !== 1)
    fail(
      "Select one verified Hostinger WordPress installation; the target is missing or ambiguous.",
    );
  const installation = matches[0];
  if (!installation) fail("Hostinger installation is missing.");
  const username = installation.username,
    domain = installation.domain;
  const id = String(installation.id);
  if (
    typeof username !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(username) ||
    typeof domain !== "string" ||
    !/^[a-zA-Z0-9.-]+$/.test(domain) ||
    !/^\d+$/.test(id) ||
    installation.is_valid !== true
  )
    fail("Hostinger installation identity could not be verified.");
  const account = `/api/hosting/v1/accounts/${encodeURIComponent(username)}`;
  return {
    installation,
    username,
    domain,
    id,
    account,
    pluginsPath: `${account}/wordpress/${id}/plugins`,
  };
}

function filesOf(api: Api, at: Located) {
  return (directory: string, overrideSignal?: AbortSignal) =>
    api(
      `${at.account}/domains/${encodeURIComponent(at.domain)}/files?directory=${encodeURIComponent(directory)}&max_depth=1`,
      undefined,
      overrideSignal,
    );
}

/* -------------------------------------------------------------------------- */
/* Removing the helper (shared by the run's own cleanup and the ledger's)      */
/* -------------------------------------------------------------------------- */

const CLEANUP_POLLS = 10;

/** Waiting between reads; tests replace it so they never really wait. */
export interface HostingerSetupOptions {
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const realSleep: NonNullable<HostingerSetupOptions["sleep"]> = (ms, signal) =>
  delay(ms, undefined, signal === undefined ? undefined : { signal });

type Removal =
  | { readonly absent: true }
  | {
      readonly absent: false;
      readonly reason: string;
      readonly manual: boolean;
    };

/**
 * What Hostinger shows of one generated helper: its row in the plugin
 * inventory, and whether its directory is in `wp-content/plugins`. Both reads
 * must agree on "gone" before anything is called verified.
 */
async function helperState(
  api: Api,
  at: Located,
  slug: string,
  signal: AbortSignal | undefined,
): Promise<{
  readonly listed: Record<string, unknown> | undefined;
  readonly directory: boolean;
}> {
  const current = rows(await api(at.pluginsPath, undefined, signal));
  const directory = items(
    await filesOf(api, at)("wp-content/plugins", signal),
  ).some((entry) => entry.name === slug);
  return {
    listed: current.find((entry) => entry.name === slug),
    directory,
  };
}

/**
 * Take this run's generated helper (and only it) off the site, then read again.
 * Read first: a helper that is not there is simply verified absent, so a retry
 * after an ambiguous attempt never repeats a removal blindly. Removal uses the
 * calls setup itself already makes (deactivate, uninstall of the generated
 * slug); the `novamira` plugin and every other directory are untouchable.
 */
async function removeHelper(
  api: Api,
  at: Located,
  slug: string,
  signal: AbortSignal | undefined,
  /** The run sent an activation whose answer may have been lost or queued. */
  activationAttempted = false,
  sleep = realSleep,
): Promise<Removal> {
  if (!SETUP_SLUG.test(slug)) fail("The temporary helper name is invalid.");
  const directoryName = `wp-content/plugins/${slug}`;
  let state = await helperState(api, at, slug, signal);
  if (state.listed === undefined && !state.directory) return { absent: true };
  if (state.listed?.status === "active" || activationAttempted) {
    // Hostinger can queue an activation: after one was attempted the helper is
    // deactivated even when the inventory still reads inactive.
    await api(`${at.pluginsPath}/deactivate`, { plugin: slug }, signal);
    state = await helperState(api, at, slug, signal);
    if (state.listed?.status === "active")
      return {
        absent: false,
        manual: false,
        reason: `Temporary setup plugin is still active. Check ${directoryName} before retrying.`,
      };
  }
  if (state.listed !== undefined) {
    // Provider deactivation may skip PHP hooks. Remove only this run's
    // generated helper, never the Novamira plugin or any other directory.
    await api(`${at.pluginsPath}/uninstall`, { plugins: [slug] }, signal);
  } else if (state.directory) {
    // A directory Hostinger does not list as a plugin. With the helper file in
    // it the listing may only be lagging; without it (only the ZIP landed)
    // nothing HQ may call removes it.
    const inside = items(await filesOf(api, at)(directoryName, signal));
    if (inside.some((entry) => entry.name === `${slug}.php`))
      return {
        absent: false,
        manual: false,
        reason: `The temporary setup plugin is in ${directoryName} but not yet in Hostinger's plugin list.`,
      };
    return {
      absent: false,
      manual: true,
      reason: `Remove the temporary setup directory ${directoryName} from the hosting file manager; Hostinger shows no plugin HQ could remove it through.`,
    };
  }
  for (let attempt = 0; attempt < CLEANUP_POLLS; attempt++) {
    state = await helperState(api, at, slug, signal);
    if (state.listed === undefined && !state.directory) return { absent: true };
    await sleep(1000, signal);
  }
  return {
    absent: false,
    manual: false,
    reason: `Remove the inactive temporary setup directory ${directoryName} from the hosting file manager.`,
  };
}

/**
 * `ProviderClient.cleanupSetupLeftovers` for Hostinger: resolves only when the
 * run's helper is verified absent from the plugin inventory AND the plugins
 * directory (or never was there). Everything else rejects.
 */
export async function cleanupHostingerSetup(
  http: HttpClient,
  input: SetupCleanupInput,
  options: HostingerSetupOptions = {},
): Promise<void> {
  if (input.kind !== "hostinger-helper")
    throw new CliError(
      "usage_error",
      `Hostinger has no temporary "${input.kind}" to clean up.`,
    );
  const slug = setupSlug(input.runId, randomUUID);
  const signal = AbortSignal.any([
    ...(input.signal === undefined ? [] : [input.signal]),
    AbortSignal.timeout(120_000),
  ]);
  const api = apiOf(http, signal);
  const at = await locate(api, input.envId);
  const removal = await removeHelper(
    api,
    at,
    slug,
    signal,
    false,
    options.sleep,
  );
  if (removal.absent) return;
  if (removal.manual) throw new CleanupNotAutomaticError(removal.reason);
  throw new CliError("provider_error", removal.reason);
}

/**
 * `ProviderClient.inspectNovamira` for Hostinger, read-only: the plugin
 * inventory says whether `novamira` is installed and active; a directory the
 * inventory does not list counts as installed with activation unknown.
 */
export async function inspectHostingerNovamira(
  http: HttpClient,
  input: { readonly envId: string; readonly signal?: AbortSignal },
): Promise<NovamiraInspection> {
  const signal = AbortSignal.any([
    ...(input.signal === undefined ? [] : [input.signal]),
    AbortSignal.timeout(60_000),
  ]);
  const api = apiOf(http, signal);
  const at = await locate(api, input.envId);
  const plugin = rows(await api(at.pluginsPath)).find(
    (entry) => entry.name === "novamira",
  );
  const siteUrl =
    typeof at.installation.url === "string"
      ? { siteUrl: at.installation.url }
      : {};
  if (plugin !== undefined) {
    const version =
      typeof plugin.version === "string" && isSemver(plugin.version)
        ? { version: plugin.version }
        : {};
    if (plugin.status === "active")
      return { plugin: "active", ...version, ...siteUrl };
    if (plugin.status === "inactive")
      return { plugin: "inactive", ...version, ...siteUrl };
    return { plugin: "installed", ...version, ...siteUrl };
  }
  const directory = items(await filesOf(api, at)("wp-content/plugins")).some(
    (entry) => entry.name === "novamira",
  );
  return { plugin: directory ? "installed" : "absent", ...siteUrl };
}

/* -------------------------------------------------------------------------- */
/* Setup                                                                       */
/* -------------------------------------------------------------------------- */

interface Evidence {
  helper: TemporaryEvidence;
}

/**
 * No generic upload or PHP execution surface: only the fixed Novamira setup.
 *
 * Every error leaves through one exit that stamps `details.placed` (see
 * `setup-run.ts`) and the adapter's own verdict on the helper in
 * `details.temporary`: whether it was removed and read gone.
 */
export async function setupHostingerNovamira(
  http: HttpClient,
  fetcher: typeof fetch,
  request: SetupRequest,
  options: HostingerSetupOptions = {},
): Promise<ActionResult> {
  const tracker = createPlacementTracker();
  const evidence: Evidence = { helper: "never_placed" };
  try {
    const done = await runHostingerSetup(
      http,
      fetcher,
      request,
      tracker,
      evidence,
      options.sleep ?? realSleep,
    );
    return {
      ...done,
      raw: {
        ...asRecord(done.raw),
        temporary: { "hostinger-helper": evidence.helper },
      },
    };
  } catch (error) {
    throw stampSetupError(error, tracker.state, {
      "hostinger-helper": evidence.helper,
    });
  }
}

async function runHostingerSetup(
  http: HttpClient,
  fetcher: typeof fetch,
  request: SetupRequest,
  tracker: PlacementTracker,
  evidence: Evidence,
  sleep: NonNullable<HostingerSetupOptions["sleep"]>,
): Promise<ActionResult> {
  const signal = request.signal
    ? AbortSignal.any([request.signal, AbortSignal.timeout(300_000)])
    : AbortSignal.timeout(300_000);
  const api = apiOf(http, signal);
  const at = await locate(api, request.envId);
  const { installation, username, domain, account, pluginsPath } = at;
  let site: URL;
  try {
    site = new URL(String(installation.url));
  } catch {
    fail("Hostinger did not provide a valid site URL.");
  }
  if (
    site.protocol !== "https:" ||
    site.hostname !== domain ||
    site.port ||
    site.username ||
    site.password ||
    site.search ||
    site.hash ||
    site.pathname !== "/"
  )
    throw new CliError(
      "provider_unsupported",
      "Hostinger setup currently requires a root-domain HTTPS WordPress installation.",
    );
  const files = filesOf(api, at);
  const php = unwrap(
    await api(`${account}/websites/${encodeURIComponent(domain)}/php/details`),
  );
  const phpVersion = php.php_version_full ?? php.php_version;
  if (
    typeof phpVersion !== "string" ||
    !/^\d+\.\d+(?:\.\d+)?$/.test(phpVersion) ||
    Number(phpVersion.split(".")[0]) < 8
  )
    throw new CliError(
      "server_unsupported",
      "Hostinger setup requires a verified PHP version of at least 8.0.",
    );
  const catalog = rows(await api(pluginsPath));
  const existing = catalog.find((plugin) => plugin.name === "novamira");
  if (
    existing &&
    (typeof existing.version !== "string" ||
      !isSemver(existing.version) ||
      compareSemverStrings(existing.version, MINIMUM_VERSION) < 0 ||
      !["active", "inactive"].includes(String(existing.status)))
  )
    throw new CliError(
      "server_unsupported",
      "Update or verify the existing Novamira installation before setup; no changes were made.",
    );
  const before = items(await files("wp-content/plugins"));
  if (!existing && before.some((entry) => entry.name === "novamira"))
    fail(
      "A Novamira directory already exists but is not in the plugin inventory. Resolve it manually; setup will not overwrite it.",
    );
  const enableAi = request.enableAiAbilities ?? !existing;
  // Preserved, already-active installs need no helper and no writes.
  if (existing?.status === "active" && !enableAi)
    return result(site.href, String(existing.version), null, []);
  const archive = existing
    ? undefined
    : await downloadNovamiraArchive(fetcher, signal, "Hostinger");
  // One name for every artefact of this run: the job's id when it has one, so
  // a later cleanup finds the helper by that id alone.
  const slug = setupSlug(request.runId, randomUUID);
  const remoteDirectory = `wp-content/plugins/${slug}`;
  const digest = archive
    ? createHash("sha256").update(archive).digest("hex")
    : null;
  const helper = Buffer.from(
    hostingerInstaller({
      domain,
      digest,
      enableAi,
      minimumVersion: MINIMUM_VERSION,
      expires: Math.floor(Date.now() / 1000) + 600,
    }),
  );
  const upload = unwrap(
    await api("/api/hosting/v1/files/upload-urls", { username, domain }),
  );
  let base: URL;
  try {
    base = new URL(String(upload.url));
  } catch {
    fail("Hostinger returned an invalid upload origin.");
  }
  if (
    base.protocol !== "https:" ||
    !/^srv\d+-files\.hstgr\.io$/.test(base.hostname) ||
    base.port ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    fail("Hostinger returned an untrusted upload origin.");
  if (
    typeof upload.auth_key !== "string" ||
    typeof upload.rest_auth_key !== "string" ||
    !upload.auth_key ||
    !upload.rest_auth_key ||
    /[\r\n]/.test(upload.auth_key + upload.rest_auth_key)
  )
    fail("Hostinger upload authorization is invalid.");
  const headers = {
    "X-Auth": upload.auth_key,
    "X-Auth-Rest": upload.rest_auth_key,
    "Tus-Resumable": "1.0.0",
  };
  async function put(name: string, bytes: Uint8Array): Promise<void> {
    const url = `${base.href.replace(/\/$/, "")}/${remoteDirectory}/${name}?override=false`;
    // From here a file may exist on the site even if the answer is lost.
    tracker.sending();
    const created = await transfer(fetcher, url, {
      method: "POST",
      signal,
      headers: {
        ...headers,
        "Upload-Length": String(bytes.length),
        "Upload-Offset": "0",
      },
    });
    await created.body?.cancel();
    if (created.status !== 201)
      fail("Hostinger did not create the setup upload.");
    tracker.landed();
    // TUS PATCH goes to the SAME URL, not the untrusted Location header.
    const written = await transfer(fetcher, url, {
      method: "PATCH",
      signal,
      headers: {
        ...headers,
        "Upload-Offset": "0",
        "Content-Type": "application/offset+octet-stream",
      },
      body: new Uint8Array(bytes),
    });
    await written.body?.cancel();
    if (
      written.status !== 204 ||
      Number(written.headers.get("Upload-Offset")) !== bytes.length
    )
      fail("Hostinger setup upload is incomplete.");
  }
  const warnings: string[] = [];
  let completed = false;
  let version = existing ? String(existing.version) : "";
  let failure: { readonly error: unknown } | undefined;
  let activationAttempted = false;
  try {
    // The helper goes up FIRST: once its plugin file is whole, WordPress lists
    // it and the provider's own uninstall removes the whole directory, ZIP
    // included. A directory holding only the ZIP could not be removed by any
    // call HQ may make, so that state is never the one a failure leaves.
    await put(`${slug}.php`, helper);
    if (archive) await put("novamira.zip", archive);
    const uploaded = items(await files(remoteDirectory));
    if (
      !uploaded.some(
        (entry) =>
          entry.name === `${slug}.php` && entry.size_bytes === helper.length,
      ) ||
      (archive &&
        !uploaded.some(
          (entry) =>
            entry.name === "novamira.zip" &&
            entry.size_bytes === archive.length,
        ))
    )
      fail("Hostinger setup files failed size verification.");
    activationAttempted = true;
    await api(`${pluginsPath}/activate`, { plugin: slug });
    // Hostinger can queue activation; require the receipt AND Novamira active.
    for (let attempt = 0; attempt < 15; attempt++) {
      const current = rows(await api(pluginsPath));
      const receipt = current.find((entry) => entry.name === slug);
      const plugin = current.find((entry) => entry.name === "novamira");
      if (
        receipt?.status === "active" &&
        receipt.version === "1.0.0" &&
        plugin?.status === "active" &&
        typeof plugin.version === "string" &&
        isSemver(plugin.version) &&
        compareSemverStrings(plugin.version, MINIMUM_VERSION) >= 0
      ) {
        version = plugin.version;
        completed = true;
        break;
      }
      await sleep(1000, signal);
    }
    if (!completed)
      fail(
        "Hostinger accepted setup but completion could not be verified. Check the site before retrying.",
      );
  } catch (error) {
    failure = { error };
  }

  // Whatever happened above, once anything may have been uploaded: remove this
  // run's helper and read it gone, on a fresh deadline so a cancelled request
  // still cleans up. Failing to verify it is a warning (and `unverified`), not
  // a thrown error: the ledger keeps the obligation and cleans up later.
  if (tracker.state !== false) {
    try {
      const cleanupSignal = AbortSignal.timeout(30_000);
      const removal = await removeHelper(
        api,
        at,
        slug,
        cleanupSignal,
        activationAttempted,
        sleep,
      );
      if (removal.absent) evidence.helper = "removed_verified";
      else {
        evidence.helper = "unverified";
        warnings.push(removal.reason);
      }
    } catch {
      evidence.helper = "unverified";
      warnings.push(
        `Temporary setup cleanup could not be verified. Check ${remoteDirectory} in the hosting file manager.`,
      );
    }
  }
  if (failure !== undefined)
    throw new CliError(
      "provider_error",
      `Hostinger Novamira setup did not complete. The plugin or AI settings may have changed; verify the site and temporary directory ${remoteDirectory} before retrying.`,
      {
        details: {
          temporaryDirectory: remoteDirectory,
          cleanupRequired: evidence.helper !== "removed_verified",
          reason:
            failure.error instanceof CliError
              ? failure.error.message
              : "Transfer or operation interrupted.",
          ...(warnings.length === 0 ? {} : { warnings }),
        },
      },
    );
  return result(site.href, version, enableAi ? true : null, warnings);
}

function result(
  siteUrl: string,
  version: string,
  aiEnabled: true | null,
  warnings: readonly string[],
): ActionResult {
  return {
    provider: "hostinger",
    action: "novamira.setup",
    status: 200,
    raw: { siteUrl, version, aiEnabled, warnings },
  };
}
