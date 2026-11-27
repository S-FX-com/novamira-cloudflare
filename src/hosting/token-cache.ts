// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Short-lived provider tokens (Pantheon session, Pressable and Rocket.net access
 * tokens, xCloud team id) cached **in memory, per isolate**.
 *
 * Provider clients are rebuilt for every request, so a per-client token costs one
 * extra subrequest per request. This cache lets a rebuilt client reuse the
 * token its predecessor obtained, under three rules:
 *
 * 1. **Keyed by credential.** Every entry is keyed by provider, profile, API
 *    base URL, identity and a digest of the secret
 *    ({@link SecretValue.fingerprint}). A changed secret, identity or base URL
 *    is a different key, so a token can never be reused for another credential.
 * 2. **Dropped on rotation.** The first scope created for a profile with a new
 *    key deletes everything cached under that profile's previous key, so a
 *    token obtained with a rotated-out secret is not merely unreachable but
 *    gone.
 * 3. **Never persisted.** This module imports no storage, serialises to a size
 *    only, and is never handed to the Durable Object's SQL stores. A recycled
 *    isolate simply re-exchanges.
 *
 * Failures are not cached, concurrent loads share one in-flight promise, and no
 * entry outlives `maxTtlMs` however long the provider says the token lives.
 */

export interface TokenLoad<T> {
  readonly value: T;
  /** Epoch milliseconds after which the value must be exchanged again. */
  readonly expiresAt: number;
}

export interface TokenScopeIdentity {
  readonly provider: string;
  readonly profile: string;
  readonly baseUrl: string;
  /** The non-secret half of a two-part credential (client id, username). */
  readonly identity?: string | undefined;
  /** `SecretValue.fingerprint()`. */
  readonly fingerprint: string;
}

/** One credential's slice of the cache. */
export interface TokenScope {
  /** The cached value for `kind`, or `load()`'s, stored when it succeeds. */
  getOrLoad<T>(kind: string, load: () => Promise<TokenLoad<T>>): Promise<T>;
  /** Forget `kind`, or everything this credential cached. */
  invalidate(kind?: string): void;
}

export interface ProviderTokenCacheOptions {
  readonly now?: () => number;
  /** Hard cap on how long any entry lives. Default 55 minutes. */
  readonly maxTtlMs?: number;
  /** Entries kept across all profiles. Default 128. */
  readonly maxEntries?: number;
}

export const DEFAULT_TOKEN_MAX_TTL_MS = 55 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 128;

interface Entry {
  readonly value: unknown;
  readonly expiresAt: number;
}

interface Flight {
  promise: Promise<unknown>;
}

/** Joined with a character no part can contain. */
const SEPARATOR = "\u0000";

export class ProviderTokenCache {
  readonly #now: () => number;
  readonly #maxTtlMs: number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, Entry>();
  readonly #inFlight = new Map<string, Flight>();
  /** `provider\0profile` -> the credential key last seen for it. */
  readonly #current = new Map<string, string>();

  constructor(options: ProviderTokenCacheOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#maxTtlMs = options.maxTtlMs ?? DEFAULT_TOKEN_MAX_TTL_MS;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  /** How many tokens are cached. Nothing else about the cache is observable. */
  get size(): number {
    return this.#entries.size;
  }

  toJSON(): { readonly size: number } {
    return { size: this.size };
  }

  /** The scope for one credential; rotating the credential evicts the old one. */
  scope(identity: TokenScopeIdentity): TokenScope {
    const profileKey = [identity.provider, identity.profile].join(SEPARATOR);
    const credentialKey = [
      profileKey,
      identity.baseUrl,
      identity.identity ?? "",
      identity.fingerprint,
    ].join(SEPARATOR);

    const previous = this.#current.get(profileKey);
    if (previous !== undefined && previous !== credentialKey)
      this.#evict(previous);
    this.#current.set(profileKey, credentialKey);

    return {
      getOrLoad: <T>(kind: string, load: () => Promise<TokenLoad<T>>) =>
        this.#getOrLoad(credentialKey, kind, load),
      invalidate: (kind) => {
        if (kind === undefined) this.#evict(credentialKey);
        else this.#entries.delete(`${credentialKey}${SEPARATOR}${kind}`);
      },
    };
  }

  /** Forget every token cached for a profile (all of its credentials). */
  forgetProfile(provider: string, profile: string): void {
    const profileKey = [provider, profile].join(SEPARATOR);
    const current = this.#current.get(profileKey);
    if (current !== undefined) this.#evict(current);
    this.#current.delete(profileKey);
  }

  clear(): void {
    this.#entries.clear();
    this.#inFlight.clear();
    this.#current.clear();
  }

  #evict(credentialKey: string): void {
    const prefix = `${credentialKey}${SEPARATOR}`;
    for (const key of [...this.#entries.keys()])
      if (key.startsWith(prefix)) this.#entries.delete(key);
    for (const key of [...this.#inFlight.keys()])
      if (key.startsWith(prefix)) this.#inFlight.delete(key);
  }

  async #getOrLoad<T>(
    credentialKey: string,
    kind: string,
    load: () => Promise<TokenLoad<T>>,
  ): Promise<T> {
    const key = `${credentialKey}${SEPARATOR}${kind}`;
    const cached = this.#entries.get(key);
    if (cached !== undefined) {
      if (this.#now() < cached.expiresAt) return cached.value as T;
      this.#entries.delete(key);
    }
    const pending = this.#inFlight.get(key);
    if (pending !== undefined) return pending.promise as Promise<T>;

    // `flight` identifies this load: only a load that is still the registered
    // one for its key may store. A rotation that happened while it was in
    // flight evicted its registration, and its token must not resurface under
    // the old credential.
    const flight: Flight = { promise: Promise.resolve(undefined) };
    flight.promise = (async (): Promise<T> => {
      const loaded = await load();
      if (this.#inFlight.get(key) === flight) {
        const now = this.#now();
        const expiresAt = Math.min(loaded.expiresAt, now + this.#maxTtlMs);
        if (expiresAt > now) this.#store(key, loaded.value, expiresAt);
      }
      return loaded.value;
    })().finally(() => {
      if (this.#inFlight.get(key) === flight) this.#inFlight.delete(key);
    });
    this.#inFlight.set(key, flight);
    return flight.promise as Promise<T>;
  }

  #store(key: string, value: unknown, expiresAt: number): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }
}

/** What a provider module needs from its context to cache a token. */
export interface TokenContext {
  readonly provider: string;
  readonly profileName: string;
  readonly baseUrl: string;
  readonly identity: string | undefined;
  readonly secret: { fingerprint(): string };
  readonly tokens?: TokenScope;
}

/**
 * The scope a provider module caches through: the shared one the factory handed
 * it, or, for a context built by hand, a private one that lives as long as the
 * client does (no expiry cap, exactly the behaviour before the shared cache
 * existed).
 */
export function tokenScopeFor(context: TokenContext): TokenScope {
  if (context.tokens !== undefined) return context.tokens;
  // A private scope lives and dies with one client, so it needs no credential
  // key; a secret object that cannot fingerprint itself (a hand-built context)
  // is keyed by a constant.
  const secret = context.secret as { fingerprint?: () => string };
  return new ProviderTokenCache({
    maxTtlMs: Number.POSITIVE_INFINITY,
  }).scope({
    provider: context.provider,
    profile: context.profileName,
    baseUrl: context.baseUrl,
    identity: context.identity,
    fingerprint: secret.fingerprint?.() ?? "private",
  });
}
