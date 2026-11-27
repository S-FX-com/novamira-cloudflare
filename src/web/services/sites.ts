// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The site inventory the dashboard renders: the provider listing, its
 * five-minute cache, and the two cache readers the push pages need.
 *
 * **What the Go did.** `*Server` carried `sitesCache map[sitesCacheKey]
 * sitesCacheEntry` behind the same `sync.Mutex` that guarded the config file
 * (`server.go:49`), `listSiteGroups` walked the profiles (`:1436-1481`),
 * `pushSummaries` reached into the warm `__all__` entry to resolve
 * environment names and domains (`:1534-1588`), and `deployNewViewFromRequest`
 * did the same to find one site (`:920-957`). Every one of those was a method on
 * the HTTP server, so none could be exercised without one.
 *
 * **What HQ does instead.** A value with six methods and no HTTP in sight, over
 * an injected {@link InventoryPort}. The hosted dashboard cannot keep a `Map`: a
 * Durable Object is evicted after seconds of idleness and a deploy replaces it,
 * and the rule that **push pages never trigger a provider call** would silently
 * turn every page cold each time that happened. So the cache, the "last good"
 * snapshot that stands in when a provider errors, and the epoch that
 * {@link SitesService.invalidate} bumps are all rows (`InventoryCache` in the
 * Workspace Durable Object), and this module is stateless apart from one
 * in-flight map.
 *
 * That map is the port of the lock, not of the locking: two simultaneous loads of
 * the same key (the toolbar's `data-init` racing an operator's Refresh) would have
 * issued two full rounds of provider calls, so concurrent fills are collapsed into
 * one. It is an optimisation over one isolate and holds no truth.
 *
 * **What the cache holds.** The provider listing — the expensive part, one HTTP
 * round trip per profile — for {@link SITES_CACHE_TTL_MS}, which is Go's
 * `sitesCacheTTL`. HQ holds no WordPress connection state: a site's own
 * authorization belongs to the site CLI on each developer's machine, so there is
 * no second round to compute and nothing here talks to anything but the
 * hosting providers.
 *
 * **Epochs.** A fill reads the inventory's epoch before it calls any provider and
 * hands it back with the result. A provider edit in between bumps the epoch, the
 * store refuses the write (`stale_epoch`), and the fill runs again: a listing that
 * started before a credential change must not poison the cache the change just
 * emptied. After {@link MAX_FILL_ATTEMPTS} refusals the freshest listing is
 * returned uncached rather than looping.
 *
 * **Synchronous reads.** `snapshot`, `warm`, `envResolver` and `resolveSite` stay
 * synchronous: the inventory is Durable Object SQLite, which is, and the push
 * pages, the saved-push validator and the push execution service call them
 * without awaiting.
 *
 * **A group error is data, not an exception — for `__all__` only.** Go made the
 * same distinction (`server.go:1458-1481`): listing every profile must survive
 * one provider being down, so the failure becomes `group.error` and the other
 * groups still render; listing *one* named profile has nothing left to render,
 * so the error propagates and the handler turns it into a page-level notice.
 *
 * **Layering.** This module may import `src/config/`, `src/storage/` and
 * `src/hosting/`, and it imports no view, no handler and nothing under
 * `src/cloudflare/do/`.
 */

import { isProviderKind, type ProviderKind } from "../../config/schema.js";
import { asCliError } from "../../errors.js";
import type { HostingClientFactory } from "../../hosting/factory.js";
import type { HostingEnvironment, HostingSite } from "../../hosting/types.js";
import type { ConfigReader, HostingProfileEntry } from "../../storage/ports.js";
import { ALL_PROFILES_SENTINEL } from "../signals.js";

/** Five minutes — Go's `sitesCacheTTL` (`server.go:49`), unchanged. */
export const SITES_CACHE_TTL_MS = 300_000;

/** How many times a listing is re-run because a provider edit invalidated it mid-flight. */
const MAX_FILL_ATTEMPTS = 3;

/** One hosting profile's sites, or the reason they could not be listed. */
export interface SiteGroup {
  readonly profile: string;
  readonly provider: ProviderKind;
  readonly sites: readonly HostingSite[];
  /** A message, never a `CliError`: `details` must not reach a rendered page. */
  readonly error?: string;
  /** True when `sites` is the last successful listing after this provider failed. */
  readonly stale?: boolean;
}

export interface SitesResult {
  /** The cache key's profile: a profile name, or `__all__`. */
  readonly profile: string;
  readonly includeEnvs: boolean;
  /** True when the provider listing came from storage rather than the API. */
  readonly cached: boolean;
  /** Unix milliseconds the listing was stored; feeds `#sites-status`. */
  readonly storedAt: number | null;
  readonly expiresAt: number | null;
  readonly groups: readonly SiteGroup[];
}

/** Go's `envDisplay` (`server.go:1534-1552`). */
export interface EnvDisplay {
  readonly name: string;
  readonly domain: string;
}

/**
 * Go's `resolve` closure inside `pushSummaries`: the warm inventory's name
 * and domain for an environment's full ownership tuple, falling back to the
 * name stored on the push and then to the raw id.
 */
export interface EnvResolution {
  readonly profile: string;
  readonly siteId: string;
  readonly envId: string;
  readonly storedName: string;
}

export type EnvResolver = (resolution: EnvResolution) => EnvDisplay;

/** One site found in the warm cache, for the new-push page. */
export interface ResolvedSite {
  readonly label: string;
  readonly envs: readonly HostingEnvironment[];
}

export interface SitesListOptions {
  readonly profile: string;
  readonly includeEnvs: boolean;
  readonly refresh: boolean;
}

/** What changed, when the caller knows. Omitted means "something about the providers". */
export interface InventoryChange {
  /** The hosting profile that was saved or removed. */
  readonly profile?: string;
}

export interface SitesService {
  /** The last successful listing, however old: what the page paints before it refreshes. */
  snapshot(profile: string, includeEnvs: boolean): SitesResult | undefined;
  /** List, from the cache when it is warm and `refresh` is false. */
  list(options: SitesListOptions): Promise<SitesResult>;
  /** The warm cache only — never triggers a provider call. */
  warm(profile: string, includeEnvs: boolean): SitesResult | undefined;
  /**
   * Any provider mutation: bump the epoch and drop the cached listings. Go's
   * `clearSitesCacheLocked`, on any provider mutation.
   *
   * The `__all__` snapshot goes too (it would otherwise keep showing a removed
   * account's sites), and so does the named profile's own when the caller says
   * which one changed. A single-profile snapshot of a profile the caller does not
   * name survives, and is only ever read through `cached=1` on the Sites route,
   * which filters to the profiles that still exist.
   */
  invalidate(change?: InventoryChange): void;
  /** Owned environment → name and domain, from the warm `__all__` inventory. */
  envResolver(): EnvResolver;
  /**
   * Find one site in the warm cache, trying `{profile, envs}` then
   * `{__all__, envs}` — Go's `deployNewViewFromRequest` order (`server.go:931`).
   */
  resolveSite(profile: string, siteId: string): ResolvedSite | undefined;
}

/**
 * What the sites service needs from the durable inventory. The runtime
 * `InventoryCache` satisfies it structurally; nothing under `src/web/` imports
 * the Durable Object stores.
 */
export interface InventoryRecord {
  readonly payload: unknown;
  readonly storedAt: number;
  /** `null` for a snapshot. */
  readonly expiresAt: number | null;
  readonly epoch: number;
}

export interface InventoryPort {
  /** The current generation. A fill reads it before it starts and hands it back to `put`. */
  epoch(): number;
  /** A fresh listing, or `undefined` when absent, expired or from an older epoch. */
  get(
    profile: string,
    includeEnvs: boolean,
    now?: number,
  ): InventoryRecord | undefined;
  /** The last successful listing, however old. */
  snapshot(profile: string, includeEnvs: boolean): InventoryRecord | undefined;
  /** Store iff `epoch` is still current. */
  put(
    profile: string,
    includeEnvs: boolean,
    payload: unknown,
    epoch: number,
    ttlMs?: number,
  ): "stored" | "stale_epoch" | "too_large";
  /** Bump the generation and drop every cached listing; snapshots stay. */
  invalidate(): number;
  /** Drop a profile's rows (cache and snapshot) and bump the generation. */
  forget(profile: string): number;
}

export interface SitesServiceOptions {
  readonly store: ConfigReader;
  readonly hosting: HostingClientFactory;
  readonly inventory: InventoryPort;
  readonly now: () => number;
  /** Overridable so a contract test can drive expiry without waiting. */
  readonly ttlMs?: number;
}

/** What is stored in a payload: the groups, and the page-level timestamp. */
interface StoredListing {
  readonly groups: readonly SiteGroup[];
  readonly storedAt: number;
}

interface Listing extends StoredListing {
  readonly expiresAt: number | null;
}

/** One finished fill: what it listed, and whether the store accepted it. */
interface Filled {
  readonly listing: Listing;
  readonly outcome: "stored" | "stale_epoch" | "too_large";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSiteGroup(value: unknown): value is SiteGroup {
  return (
    isRecord(value) &&
    typeof value.profile === "string" &&
    typeof value.provider === "string" &&
    isProviderKind(value.provider) &&
    Array.isArray(value.sites) &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.stale === undefined || typeof value.stale === "boolean")
  );
}

/**
 * Read a payload back. The inventory is written by this module only, but it is
 * storage: a row from an older build, or a corrupted one, must read as "nothing
 * cached" rather than throw into a page render.
 */
function parseListing(
  record: InventoryRecord | undefined,
): Listing | undefined {
  if (record === undefined) return undefined;
  const payload = record.payload;
  if (!isRecord(payload) || !Array.isArray(payload.groups)) return undefined;
  const groups = payload.groups as readonly unknown[];
  if (!groups.every(isSiteGroup)) return undefined;
  const storedAt =
    typeof payload.storedAt === "number" ? payload.storedAt : record.storedAt;
  return { groups, storedAt, expiresAt: record.expiresAt };
}

/** Go's `title` fallback chain, used for both sites and environments. */
export function displayLabel(
  displayName: string,
  name: string,
  id: string,
): string {
  if (displayName !== "") return displayName;
  if (name !== "") return name;
  return id;
}

/**
 * The groups of `result` that still correspond to a configured profile of the
 * same provider.
 *
 * The inventory is a cache of provider answers, and a profile can be removed or
 * re-pointed after it was written. Anything rendered from a snapshot passes
 * through here with the profiles that exist *now*, so a removed account's sites
 * never reappear on the Sites page.
 */
export function restrictToProfiles(
  result: SitesResult | undefined,
  profiles: ReadonlyMap<string, string>,
): SitesResult | undefined {
  if (result === undefined) return undefined;
  const groups = result.groups.filter(
    (group) => profiles.get(group.profile) === group.provider,
  );
  return groups.length === result.groups.length
    ? result
    : { ...result, groups };
}

function cacheKey(profile: string, includeEnvs: boolean): string {
  // A validated profile name can never contain a NUL, which makes the encoding
  // injective. Written `\u0000` rather than as a raw byte: a literal NUL makes
  // the whole file binary to `grep`, which then skips it in silence.
  return `${includeEnvs ? "1" : "0"}\u0000${profile}`;
}

export function createSitesService(options: SitesServiceOptions): SitesService {
  const { inventory } = options;
  const ttlMs = options.ttlMs ?? SITES_CACHE_TTL_MS;
  const inFlight = new Map<string, Promise<Filled>>();

  const resultFrom = (
    profile: string,
    includeEnvs: boolean,
    listing: Listing,
    cached: boolean,
  ): SitesResult => ({
    profile,
    includeEnvs,
    cached,
    storedAt: listing.storedAt,
    expiresAt: listing.expiresAt,
    groups: listing.groups,
  });

  const readWarm = (
    profile: string,
    includeEnvs: boolean,
  ): Listing | undefined =>
    parseListing(inventory.get(profile, includeEnvs, options.now()));

  const readSnapshot = (
    profile: string,
    includeEnvs: boolean,
  ): Listing | undefined =>
    parseListing(inventory.snapshot(profile, includeEnvs));

  const loadGroup = async (
    entry: HostingProfileEntry,
    includeEnvs: boolean,
  ): Promise<SiteGroup> => {
    const client = await options.hosting.clientFromEntry(entry);
    const sites = await client.listSites({ includeEnvironments: includeEnvs });
    return { profile: entry.name, provider: entry.profile.provider, sites };
  };

  const loadGroups = async (
    profile: string,
    includeEnvs: boolean,
    previousGroups: readonly SiteGroup[],
  ): Promise<{
    readonly groups: readonly SiteGroup[];
    readonly usedSnapshot: boolean;
  }> => {
    if (profile === ALL_PROFILES_SENTINEL) {
      // Sequential, as Go's loop was: a dashboard that fans out across twelve
      // provider APIs at once is how an operator finds their rate limit.
      const groups: SiteGroup[] = [];
      const previousByProfile = new Map(
        previousGroups.map((group) => [group.profile, group]),
      );
      let usedSnapshot = false;
      for (const entry of await options.store.listHostingProfiles()) {
        try {
          groups.push(await loadGroup(entry, includeEnvs));
        } catch (error) {
          const previous = previousByProfile.get(entry.name);
          if (previous?.provider === entry.profile.provider) {
            usedSnapshot = true;
            groups.push({
              profile: entry.name,
              provider: entry.profile.provider,
              sites: previous.sites,
              error: asCliError(error).message,
              stale: true,
            });
          } else {
            groups.push({
              profile: entry.name,
              provider: entry.profile.provider,
              sites: [],
              error: asCliError(error).message,
            });
          }
        }
      }
      return { groups, usedSnapshot };
    }
    // One named profile: a failure has nothing left to render, so it propagates
    // and becomes the page-level notice (Go, `server.go:1458-1460`).
    const entry = await options.store.requireHostingProfile(profile);
    return {
      groups: [await loadGroup(entry, includeEnvs)],
      usedSnapshot: false,
    };
  };

  /** Run the provider calls and store the outcome, collapsing concurrent fills of one key. */
  const fill = (
    key: string,
    profile: string,
    includeEnvs: boolean,
    epoch: number,
  ): Promise<Filled> => {
    const flight = `${String(epoch)}\u0000${key}`;
    const pending = inFlight.get(flight);
    if (pending !== undefined) return pending;
    const started = (async (): Promise<Filled> => {
      const previous = readSnapshot(profile, includeEnvs);
      const loaded = await loadGroups(
        profile,
        includeEnvs,
        previous?.groups ?? [],
      );
      const refreshedAt = options.now();
      // The page-level timestamp is deliberately conservative: if even one
      // provider used its last-known listing, the inventory as a whole is no
      // newer than the snapshot that supplied it. Healthy providers still get
      // their fresh groups and the failed provider is retried on manual refresh.
      const storedAt = loaded.usedSnapshot
        ? (previous?.storedAt ?? refreshedAt)
        : refreshedAt;
      const stored: StoredListing = { groups: loaded.groups, storedAt };
      const outcome = inventory.put(profile, includeEnvs, stored, epoch, ttlMs);
      return {
        listing: { ...stored, expiresAt: refreshedAt + ttlMs },
        outcome,
      };
    })();
    const tracked = started.finally(() => {
      inFlight.delete(flight);
    });
    inFlight.set(flight, tracked);
    return tracked;
  };

  /** The warm `__all__` inventory every push resolution reads. */
  const warmAll = (): Listing | undefined =>
    readWarm(ALL_PROFILES_SENTINEL, true);

  return {
    snapshot: (profile, includeEnvs) => {
      const listing = readSnapshot(profile, includeEnvs);
      return listing === undefined
        ? undefined
        : resultFrom(profile, includeEnvs, listing, true);
    },

    list: async (request) => {
      const key = cacheKey(request.profile, request.includeEnvs);
      for (let attempt = 1; ; attempt += 1) {
        const epoch = inventory.epoch();
        const warmListing = request.refresh
          ? undefined
          : readWarm(request.profile, request.includeEnvs);
        if (warmListing !== undefined) {
          return resultFrom(
            request.profile,
            request.includeEnvs,
            warmListing,
            true,
          );
        }
        let filled: Filled;
        try {
          filled = await fill(key, request.profile, request.includeEnvs, epoch);
        } catch (error) {
          // A provider edit during the call invalidated what this listing
          // would have been built on; run it again before reporting a failure
          // that may be about credentials that no longer exist.
          if (inventory.epoch() !== epoch && attempt < MAX_FILL_ATTEMPTS)
            continue;
          throw error;
        }
        if (filled.outcome === "stale_epoch" && attempt < MAX_FILL_ATTEMPTS)
          continue;
        return resultFrom(
          request.profile,
          request.includeEnvs,
          filled.listing,
          false,
        );
      }
    },

    warm: (profile, includeEnvs) => {
      const listing = readWarm(profile, includeEnvs);
      return listing === undefined
        ? undefined
        : resultFrom(profile, includeEnvs, listing, true);
    },

    invalidate: (change) => {
      inventory.forget(ALL_PROFILES_SENTINEL);
      if (change?.profile !== undefined) inventory.forget(change.profile);
      inventory.invalidate();
    },

    envResolver: () => {
      const known = new Map<string, Map<string, Map<string, EnvDisplay>>>();
      const pleskInstallations = new Map<string, Map<string, EnvDisplay>>();
      for (const group of warmAll()?.groups ?? []) {
        for (const site of group.sites) {
          for (const env of site.environments ?? []) {
            const bySite =
              known.get(group.profile) ??
              new Map<string, Map<string, EnvDisplay>>();
            known.set(group.profile, bySite);
            const byEnv = bySite.get(site.id) ?? new Map<string, EnvDisplay>();
            bySite.set(site.id, byEnv);
            const display = {
              name: displayLabel(env.displayName, env.name, env.id),
              domain: env.primaryDomain ?? "",
            };
            byEnv.set(env.id, display);
            if (group.provider === "plesk" && env.id.startsWith("wp:")) {
              const byInstallation =
                pleskInstallations.get(group.profile) ??
                new Map<string, EnvDisplay>();
              pleskInstallations.set(group.profile, byInstallation);
              byInstallation.set(env.id, display);
            }
          }
        }
      }
      return ({ profile, siteId, envId, storedName }) => {
        const found =
          known.get(profile)?.get(siteId)?.get(envId) ??
          pleskInstallations.get(profile)?.get(envId);
        if (found !== undefined) return found;
        if (storedName !== "") return { name: storedName, domain: "" };
        return { name: envId, domain: "" };
      };
    },

    resolveSite: (profile, siteId) => {
      if (profile === "" || siteId === "") return undefined;
      for (const scope of [profile, ALL_PROFILES_SENTINEL]) {
        for (const group of readWarm(scope, true)?.groups ?? []) {
          if (group.profile !== profile) continue;
          for (const site of group.sites) {
            if (site.id !== siteId) continue;
            return {
              label: displayLabel(site.displayName, site.name, site.id),
              envs: site.environments ?? [],
            };
          }
        }
      }
      return undefined;
    },
  };
}
