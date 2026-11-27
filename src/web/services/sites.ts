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
 * **What HQ does instead.** A value with six methods and no HTTP in sight. Node
 * is single-threaded, so Go's mutex becomes a plain `Map` — but a mutex is not
 * the only thing that was doing work there. Two simultaneous loads of the same
 * key (the toolbar's `data-init` racing an operator's Refresh) would have issued
 * two full rounds of provider calls, so an **in-flight promise map** collapses
 * them into one. That is the port of the lock, not of the locking.
 *
 * **What the cache holds.** The provider listing — the expensive part, one HTTP
 * round trip per profile — for {@link SITES_CACHE_TTL_MS}, which is Go's
 * `sitesCacheTTL`. HQ holds no WordPress connection state: a site's own
 * authorization belongs to the site CLI on each developer's machine, so there is
 * no second round to compute and nothing here talks to anything but the
 * hosting providers.
 *
 * **A group error is data, not an exception — for `__all__` only.** Go made the
 * same distinction (`server.go:1458-1481`): listing every profile must survive
 * one provider being down, so the failure becomes `group.error` and the other
 * groups still render; listing *one* named profile has nothing left to render,
 * so the error propagates and the handler turns it into a page-level notice.
 *
 * **Layering.** This module may import `src/config/` and `src/hosting/`, and
 * it imports no view and no handler.
 */

import type { HostingProfileEntry } from "../../config/profiles.js";
import type { ConfigStore } from "../../config/profiles.js";
import type { ProviderKind } from "../../config/schema.js";
import { asCliError } from "../../errors.js";
import type { HostingClientFactory } from "../../hosting/factory.js";
import type { HostingEnvironment, HostingSite } from "../../hosting/types.js";
import { ALL_PROFILES_SENTINEL } from "../signals.js";

/** Five minutes — Go's `sitesCacheTTL` (`server.go:49`), unchanged. */
export const SITES_CACHE_TTL_MS = 300_000;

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
  /** True when the provider listing came from the cache rather than the API. */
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

export interface SitesService {
  snapshot(profile: string, includeEnvs: boolean): SitesResult | undefined;
  /** List, from the cache when it is warm and `refresh` is false. */
  list(options: SitesListOptions): Promise<SitesResult>;
  /** The warm cache only — never triggers a provider call. */
  warm(profile: string, includeEnvs: boolean): SitesResult | undefined;
  /** Drop everything. Go's `clearSitesCacheLocked`, on any provider mutation. */
  invalidate(): void;
  /** Owned environment → name and domain, from the warm `__all__` inventory. */
  envResolver(): EnvResolver;
  /**
   * Find one site in the warm cache, trying `{profile, envs}` then
   * `{__all__, envs}` — Go's `deployNewViewFromRequest` order (`server.go:931`).
   */
  resolveSite(profile: string, siteId: string): ResolvedSite | undefined;
}

export interface SitesServiceOptions {
  readonly store: ConfigStore;
  readonly hosting: HostingClientFactory;
  readonly now: () => number;
  /** Overridable so a contract test can drive expiry without waiting. */
  readonly ttlMs?: number;
}

interface CacheEntry {
  readonly groups: readonly SiteGroup[];
  readonly storedAt: number;
  readonly expiresAt: number;
}

/**
 * `includeEnvs` and the profile name, joined by a NUL.
 *
 * A validated profile name can never contain a NUL, which makes the encoding
 * injective — `("a", true)` and
 * `("a\01", false)` cannot collide the way a `:` separator would allow.
 *
 * The separator is written `\u0000` rather than as a raw byte. A literal NUL
 * makes this whole file binary to `grep` and `rg`, which then skip it in
 * silence — a repository-wide search for `listSites` does not find the call
 * in `loadGroup` below.
 */
function cacheKey(profile: string, includeEnvs: boolean): string {
  return `${includeEnvs ? "1" : "0"}\u0000${profile}`;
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

export function createSitesService(options: SitesServiceOptions): SitesService {
  const ttlMs = options.ttlMs ?? SITES_CACHE_TTL_MS;
  const cache = new Map<string, CacheEntry>();
  const snapshots = new Map<string, SitesResult>();
  const inFlight = new Map<number, Map<string, Promise<CacheEntry>>>();
  let generation = 0;

  /** An entry that has not expired, deleting it when it has. Go's `cachedSites`. */
  const read = (key: string): CacheEntry | undefined => {
    const entry = cache.get(key);
    if (entry === undefined) return undefined;
    if (options.now() >= entry.expiresAt) {
      cache.delete(key);
      return undefined;
    }
    return entry;
  };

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

  /** Fill the cache, collapsing concurrent loads of one key into one round. */
  const fill = (
    key: string,
    profile: string,
    includeEnvs: boolean,
    startedGeneration: number,
  ): Promise<CacheEntry> => {
    const generationWork =
      inFlight.get(startedGeneration) ?? new Map<string, Promise<CacheEntry>>();
    inFlight.set(startedGeneration, generationWork);
    const pending = generationWork.get(key);
    if (pending !== undefined) return pending;
    const started = (async (): Promise<CacheEntry> => {
      const previous = snapshots.get(key);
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
      const entry: CacheEntry = {
        groups: loaded.groups,
        storedAt,
        expiresAt: refreshedAt + ttlMs,
      };
      if (startedGeneration === generation) cache.set(key, entry);
      return entry;
    })();
    const tracked = started.finally(() => {
      generationWork.delete(key);
      if (generationWork.size === 0) inFlight.delete(startedGeneration);
    });
    generationWork.set(key, tracked);
    return tracked;
  };

  const resultFrom = (
    profile: string,
    includeEnvs: boolean,
    entry: CacheEntry,
    cached: boolean,
  ): SitesResult => ({
    profile,
    includeEnvs,
    cached,
    storedAt: entry.storedAt,
    expiresAt: entry.expiresAt,
    groups: entry.groups,
  });

  /** The warm `__all__` inventory every push resolution reads. */
  const warmAll = (): CacheEntry | undefined =>
    read(cacheKey(ALL_PROFILES_SENTINEL, true));

  return {
    snapshot: (profile, includeEnvs) =>
      snapshots.get(cacheKey(profile, includeEnvs)),
    list: async (request) => {
      const key = cacheKey(request.profile, request.includeEnvs);
      for (;;) {
        const startedGeneration = generation;
        const warmEntry = request.refresh ? undefined : read(key);
        let entry: CacheEntry;
        try {
          entry =
            warmEntry ??
            (await fill(
              key,
              request.profile,
              request.includeEnvs,
              startedGeneration,
            ));
        } catch (error) {
          if (startedGeneration !== generation) continue;
          throw error;
        }
        if (startedGeneration !== generation) continue;
        const result = resultFrom(
          request.profile,
          request.includeEnvs,
          entry,
          warmEntry !== undefined,
        );
        snapshots.set(key, result);
        return result;
      }
    },

    warm: (profile, includeEnvs) => {
      const entry = read(cacheKey(profile, includeEnvs));
      return entry === undefined
        ? undefined
        : resultFrom(profile, includeEnvs, entry, true);
    },

    invalidate: () => {
      generation += 1;
      cache.clear();
      snapshots.clear();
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
      for (const key of [
        cacheKey(profile, true),
        cacheKey(ALL_PROFILES_SENTINEL, true),
      ]) {
        for (const group of read(key)?.groups ?? []) {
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
