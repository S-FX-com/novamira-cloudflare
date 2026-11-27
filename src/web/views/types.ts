// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The view models every dashboard page is rendered from.
 *
 * **The rule this file exists to state.** The dashboard renders credential
 * *references* — `credentialSource(ref)` from `src/config/schema.ts`, which
 * spells them `env:NAME`, `file:PATH`, `stored:ID` — and never a secret value. A
 * provider secret travels exactly once, in the body of a local HTTP request,
 * straight to the credential store. It never appears in HTML, in a URL, in a
 * query string, in an SSE frame, in a log, or in an error. {@link ConfigView} is
 * built to make that structural: there is no field on it that could hold one.
 *
 * **What the Go did.** `configResponse` (types.go) carried `Providers`,
 * `Pushes`, `SiteProfiles` and `Token` in one struct that handlers passed
 * around, and `statusClass` (views.go:1563-1574) lower-cased an arbitrary
 * `string` level and matched it against four groups of words, defaulting to
 * `neutral`. A level nobody had thought of styled itself silently.
 *
 * **What HQ does instead.** `SiteProfiles` is gone with the rest of the
 * site-profile surface — HQ's schema has no site profiles, so there is nothing
 * to render, and HQ holds no site connection state either. {@link NoticeLevel}
 * is a four-member union and {@link statusClass} is an exhaustive lookup over
 * it, so an unmapped level is a compile error rather than a silent `neutral`.
 * The token is not on the view model at all: it reaches the page through
 * `defaultDashboardSignals`, and nothing else may read it.
 *
 * **`HostingProfileView.credentialAvailable` is a deliberate departure from
 * Go.** Go's `credentialAvailable` (`server.go:1654-1657`) called
 * `credential.Resolve()`, which for a `stored` reference probes the OS keychain
 * — on **every page render**, once per profile. An operator with twelve profiles
 * would pay twelve keychain round trips per navigation, and on Linux with a
 * locked keyring several of those block. HQ answers cheaply instead:
 *
 * - `env` → the named variable is present and non-empty in the server's injected
 *   `environment` record (no I/O at all);
 * - `file` → `true`; the path is checked when the credential is actually used;
 * - `stored` → `true`; the keychain is probed when the credential is used.
 *
 * The failure mode of a wrong `true` is that the connection cell says "Not
 * checked" instead of "No credential" — and the operator finds out from **Check
 * connection**, which is the button that exists for exactly that. The failure
 * mode of Go's version is a dashboard that stalls on navigation.
 *
 * **`PushView` carries three derived fields, and one imported type.** Go's
 * `pushSummary` (`types.go:20-32`) resolved each environment's display
 * name and domain against the warm sites inventory and asked whether the push's
 * provider could push at all; {@link pushView} does the same, taking the
 * resolver as a parameter rather than reaching for a cache. That is the one
 * place this module imports from `src/web/services/` — type-only, and in the
 * views → services direction. The reverse is forbidden: a service that imported
 * a view could not be exercised without one.
 */

import {
  credentialSource,
  isProviderKind,
  PROVIDER_KINDS,
  type CredentialRef,
  type SavedPush,
  type HostingProfile,
  type ProviderKind,
} from "../../config/schema.js";
import {
  ENVIRONMENT_PUSH_PROVIDERS,
  providerLabel,
} from "../../hosting/types.js";
// Type-only, and the direction is views → services: a service may never import
// a view. `EnvResolver` is declared where it is produced so that the resolver
// `services/sites.ts` builds and the one `pushView` consumes cannot drift.
import type { EnvResolver } from "../services/sites.js";

/* -------------------------------------------------------------------------- */
/* Pages and notices                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The routed pages. `push-new` and `novamira-setup` are pages in their
 * own right but highlight another nav link, see `navLink`. `/sites` is the one
 * inventory of hosting environments; there is no site-profile page.
 */
export type DashboardPage =
  | "about"
  | "history"
  | "providers"
  | "sites"
  | "how-to-use"
  | "pushes"
  | "push-new"
  | "novamira-setup";

export const DASHBOARD_PAGES: readonly DashboardPage[] = Object.freeze([
  "about",
  "history",
  "providers",
  "sites",
  "how-to-use",
  "pushes",
  "push-new",
  "novamira-setup",
] as const);

export type NoticeLevel = "ok" | "warn" | "danger" | "neutral";

export interface DashboardNotice {
  readonly level: NoticeLevel;
  readonly message: string;
}

/** No notice. An empty message is what suppresses the toast. */
export const EMPTY_NOTICE: DashboardNotice = Object.freeze({
  level: "neutral",
  message: "",
});

const STATUS_CLASSES: Readonly<Record<NoticeLevel, string>> = {
  ok: "ok",
  warn: "warn",
  danger: "danger",
  neutral: "neutral",
};

/** The CSS class for a notice level. Exhaustive; an unmapped level cannot exist. */
export function statusClass(level: NoticeLevel): string {
  return STATUS_CLASSES[level];
}

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

export interface HostingProfileView {
  readonly name: string;
  readonly provider: string;
  /** `env:NAME` / `file:PATH` / `stored:ID`. Never a secret value. */
  readonly credential: string;
  readonly companyId: string | null;
  readonly apiBaseUrl: string | null;
  /**
   * Whether a credential is *plausibly* readable, by the cheap rule documented
   * in this file's header. It is never the credential, and never proof.
   */
  readonly credentialAvailable: boolean;
  /**
   * When this profile last validated successfully, in unix milliseconds, or
   * `null` when it never has in this process.
   *
   * Go's comment at `views.go:425-428` is the reason this is a success-only
   * stamp and must stay one: a timestamp is recorded *only after a check
   * succeeds*, so the row can infer "connected" from a stamp being present. The
   * failure path renders an age without recording it, so the cell shows how
   * stale the failure is without ever claiming a success.
   */
  readonly lastCheckedMillis: number | null;
}

/**
 * The eleven `SavedPush` fields plus the three Go's `pushSummary`
 * (`types.go:20-32`) derived; nothing here is sensitive.
 *
 * `sourceEnvName` and `targetEnvName` are **resolved**, not stored: the warm
 * sites inventory's display name wins, the name saved on the push is the
 * fallback, and the raw environment id is the last resort. That is Go's
 * `pushSummaries` `resolve` closure (`server.go:1553-1562`), and it is why
 * a push saved before a rename still shows the environment's current name.
 */
export interface PushView {
  readonly name: string;
  readonly hostingProfile: string;
  readonly siteId: string;
  readonly siteLabel: string;
  readonly sourceEnvId: string;
  readonly sourceEnvName: string;
  readonly sourceEnvDomain: string;
  readonly targetEnvId: string;
  readonly targetEnvName: string;
  readonly targetEnvDomain: string;
  readonly pushDb: boolean;
  readonly pushFiles: boolean;
  readonly searchReplace: boolean;
  /** Whether this push's hosting profile can push environments at all. */
  readonly supported: boolean;
}

export interface ConfigView {
  readonly profiles: readonly HostingProfileView[];
  readonly pushes: readonly PushView[];
  /** HQ's own version, rendered in the sidebar pill. */
  readonly version: string;
}

/**
 * A provider's human label, tolerating a value this build does not know.
 *
 * `HostingProfileView.provider` is a `string`, not a `ProviderKind`: it came out
 * of a config file that may have been written by a newer HQ. Go's
 * `providerLabel` had the same tolerance by accident — a map miss returned the
 * zero value and the caller fell back to the raw string — so this states it.
 */
export function providerLabelFor(provider: string): string {
  return (PROVIDER_KINDS as readonly string[]).includes(provider)
    ? providerLabel(provider as ProviderKind)
    : provider;
}

export interface HostingProfileViewContext {
  /** The server's injected environment record; nothing here reads `process.env`. */
  readonly environment: NodeJS.ProcessEnv;
  /** From `services/providers.ts`'s in-memory map; `null` when never checked. */
  readonly lastCheckedMillis: number | null;
}

/**
 * The cheap `credentialAvailable` rule. See this file's header for why it is not
 * `credential.Resolve()`.
 */
function credentialAvailable(
  credential: CredentialRef,
  environment: NodeJS.ProcessEnv,
): boolean {
  switch (credential.type) {
    case "env":
      return (environment[credential.name] ?? "") !== "";
    case "file":
    case "stored":
      return true;
  }
}

export function hostingProfileView(
  name: string,
  profile: HostingProfile,
  context: HostingProfileViewContext,
): HostingProfileView {
  return {
    name,
    provider: profile.provider,
    credential: credentialSource(profile.credential),
    companyId: profile.companyId ?? null,
    apiBaseUrl: profile.apiBaseUrl ?? null,
    credentialAvailable: credentialAvailable(
      profile.credential,
      context.environment,
    ),
    lastCheckedMillis: context.lastCheckedMillis,
  };
}

/**
 * Whether a provider can push one environment onto another.
 *
 * The argument is a `string` for the same reason {@link providerLabelFor}'s is:
 * it came out of a config file a newer HQ may have written. An unknown provider
 * is not push-capable, which is the safe answer — the Push button stays
 * disabled rather than promising something no client implements.
 */
export function environmentPushSupported(provider: string): boolean {
  return isProviderKind(provider) && ENVIRONMENT_PUSH_PROVIDERS.has(provider);
}

export interface PushViewContext {
  /** From `services/sites.ts`; resolves an environment id against the warm cache. */
  readonly resolve: EnvResolver;
  /** From {@link environmentPushSupported} over the saved push's hosting profile. */
  readonly supported: boolean;
}

export function pushView(push: SavedPush, context: PushViewContext): PushView {
  const source = context.resolve({
    profile: push.hostingProfile,
    siteId: push.siteId,
    envId: push.sourceEnvId,
    storedName: push.sourceEnvName,
  });
  const target = context.resolve({
    profile: push.hostingProfile,
    siteId: push.siteId,
    envId: push.targetEnvId,
    storedName: push.targetEnvName,
  });
  return {
    name: push.name,
    hostingProfile: push.hostingProfile,
    siteId: push.siteId,
    siteLabel: push.siteLabel,
    sourceEnvId: push.sourceEnvId,
    sourceEnvName: source.name,
    sourceEnvDomain: source.domain || (push.sourceEnvDomain ?? ""),
    targetEnvId: push.targetEnvId,
    targetEnvName: target.name,
    targetEnvDomain: target.domain || (push.targetEnvDomain ?? ""),
    pushDb: push.pushDb,
    pushFiles: push.pushFiles,
    searchReplace: push.searchReplace,
    supported: context.supported,
  };
}
