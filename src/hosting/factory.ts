// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The port of Go's `providers.ClientFromProfile`: turn a named hosting profile
 * into a ready `ProviderClient`.
 *
 * Go dispatches with a `switch` over eight `New*Client` constructors. HQ cannot,
 * because the provider modules land one at a time in Phase 3 and because the
 * composition root must stay testable without live provider calls. Instead the
 * factory owns everything that is provider-neutral — loading the profile,
 * resolving its credential, fixing the API origin, and building a configured
 * `HttpClient` — and hands the result to an injected registry of per-provider
 * constructors.
 *
 * Each provider module therefore exports a `ProviderClientFactory` and never
 * reads configuration, environment variables, or credentials itself; it decides
 * only its own authentication scheme, which is why the context hands out an
 * `HttpClient` builder rather than a finished authenticated client (Pressable,
 * Rocket.net exchanges its credential for a short-lived token and
 * must supply `dynamicAuth`).
 *
 * **Hosted policy (DESIGN sections 5 and 8).** The factory reads no environment
 * (the context's `env` is always empty), resolves `stored` credentials only,
 * pins every SaaS provider to its hard-coded API host, validates a control
 * panel's member-supplied origin, and installs the egress policy on every
 * client's fetch. The fetch is installed *after* a provider's own overrides, so
 * an adapter cannot replace it.
 */

import { CliError } from "../errors.js";
import type { ConfigReader, HostingProfileEntry } from "../storage/ports.js";
import {
  type HostingProfile,
  type ProviderKind,
  PROVIDER_KINDS,
  credentialSource,
  defaultApiBaseUrl,
  isProviderKind,
  providerDefaults,
} from "../config/schema.js";
import {
  type CredentialResolver,
  type SecretValue,
  createCredentialResolver,
} from "../credentials/resolve.js";
import {
  type EgressEvent,
  createProviderFetch,
  createTransferFetch,
} from "../cloudflare/egress/index.js";
import {
  describeEndpointProblem,
  providerEndpointPolicy,
  validateProviderApiBaseUrl,
} from "./endpoint-policy.js";
import {
  type HttpClient,
  type HttpClientOptions,
  createHttpClient as createProviderHttpClient,
  freeFunctionFetch,
} from "./http-client.js";
import type { ProviderClient } from "./client.js";
import {
  type OperationReceiptStore,
  createInMemoryReceiptStore,
} from "./operation-receipts.js";
import { secretSafeProviderClient } from "./redaction.js";
import { ProviderTokenCache, type TokenScope } from "./token-cache.js";
import { providerLabel } from "./types.js";

/**
 * Overrides for the per-provider `HttpClient`. `baseUrl` and `providerLabel`
 * are supplied by the factory; a provider overrides them only for a secondary
 * origin (none does today — Pressable's token endpoint shares its API origin and
 * is reached with an absolute path on the same client). `fetch` is always the
 * factory's policy-wrapped one, whatever an override says.
 */
export type ProviderHttpOptions = Partial<HttpClientOptions>;

/** Invocation-level limits that provider constructors cannot override. */
export interface HostingHttpLimits {
  readonly timeoutMs: number;
  readonly totalTimeoutMs?: number;
}

/**
 * Everything a provider module needs to construct itself. No field is a raw
 * secret: `secret` is a `SecretValue` whose `reveal()` must only be called while
 * building an authorization header.
 */
export interface ProviderClientContext {
  /**
   * Secondary-origin transfers (the plugin archive, Hostinger's upload host, a
   * site's readiness document), under the factory's transfer policy.
   */
  readonly transferFetch?: typeof fetch;
  readonly provider: ProviderKind;
  /** Human-readable provider name for error messages, e.g. `WP Engine`. */
  readonly providerLabel: string;
  /** The hosting profile's name in the configuration. */
  readonly profileName: string;
  readonly profile: HostingProfile;
  /**
   * The API origin without trailing slashes: the provider's fixed default for a
   * SaaS provider, or the validated panel URL for cPanel, WHM and Plesk.
   */
  readonly baseUrl: string;
  readonly secret: SecretValue;
  /** Non-secret rendering of where the secret came from, e.g. `stored:<id>`. */
  readonly credentialSource: string;
  /** The profile's configured `companyId`, verbatim, when non-empty. */
  readonly companyId: string | undefined;
  /**
   * The non-secret identity half of a two-part credential: the profile's
   * `companyId` (WP Engine API user id, Rocket.net username, Pressable client
   * id, cPanel or WHM user). A provider that requires one raises
   * `credential_missing` when this is `undefined`.
   */
  readonly identity: string | undefined;
  /** OAuth token endpoint from `PROVIDER_DEFAULTS`, when the provider has one. */
  readonly tokenUrl: string | undefined;
  /** Always empty. Providers must not read configuration from the environment. */
  readonly env: NodeJS.ProcessEnv;
  /** Where synthetic operation receipts (Plesk, cPanel, WHM) are written. */
  readonly receipts?: OperationReceiptStore;
  /**
   * This credential's slice of the shared token cache. Absent in a context
   * built by hand, where a provider keeps a private one.
   */
  readonly tokens?: TokenScope;
  /** Build the provider's HTTP client, already bound to `baseUrl`. */
  createHttpClient(overrides?: ProviderHttpOptions): HttpClient;
}

/** A provider module's constructor. */
export type ProviderClientFactory = (
  context: ProviderClientContext,
) => ProviderClient | Promise<ProviderClient>;

/**
 * The set of provider constructors available to this process. It is partial by
 * design: Phase 3 registers providers as they land, and tests register fakes.
 */
export type ProviderRegistry = Readonly<
  Partial<Record<ProviderKind, ProviderClientFactory>>
>;

export interface HostingClientFactoryOptions {
  /** Composition-root wrapper; observes calls without changing provider APIs. */
  readonly decorateClient?: (
    client: ProviderClient,
    profile: string,
  ) => ProviderClient;
  /** Only `requireHostingProfile` is used, so any reader will do. */
  readonly store: Pick<ConfigReader, "requireHostingProfile">;
  readonly registry: ProviderRegistry;
  /**
   * Resolves a profile's `stored` credential. Defaults to a resolver with no
   * store, which refuses every reference: the composition root supplies the
   * workspace's credential store.
   */
  readonly resolver?: CredentialResolver;
  /**
   * Shared `HttpClient` defaults (timeouts, retry policy, `onDiagnostic`, and
   * the `fetch`/`sleep`/`random` injection points used by tests). `baseUrl` and
   * `providerLabel` are always taken from the profile, and `fetch` — however it
   * is supplied — is wrapped in the egress policy before a provider sees it.
   */
  readonly http?: ProviderHttpOptions;
  /**
   * The fetch under the policy for secondary transfers. Defaults to
   * `http.fetch`, then the global `fetch`.
   */
  readonly transferFetch?: typeof fetch;
  /**
   * Accepted and ignored: hosted HQ reads no environment, and every context's
   * `env` is empty. Kept so a caller written against the old option still
   * compiles.
   */
  readonly env?: NodeJS.ProcessEnv;
  /** Where synthetic operation receipts go. Defaults to in-memory. */
  readonly receipts?: OperationReceiptStore;
  /** In-memory provider token cache. Defaults to one per factory. */
  readonly tokenCache?: ProviderTokenCache;
  /** Receives one event per outbound request: host, port and outcome only. */
  readonly audit?: (event: EgressEvent) => void;
}

export interface HostingClientFactory {
  readonly registry: ProviderRegistry;
  /** Load the named hosting profile and construct its provider client. */
  clientFromProfile(
    profileName: string,
    limits?: HostingHttpLimits,
  ): Promise<ProviderClient>;
  clientFromEntry(
    entry: HostingProfileEntry,
    limits?: HostingHttpLimits,
  ): Promise<ProviderClient>;
  /** The provider-neutral construction context, without the client itself. */
  contextFromEntry(
    entry: HostingProfileEntry,
    limits?: HostingHttpLimits,
  ): Promise<ProviderClientContext>;
}

/** What `context.env` is, always. A frozen empty record. */
const EMPTY_ENV: NodeJS.ProcessEnv = Object.freeze({});

export function createHostingClientFactory(
  options: HostingClientFactoryOptions,
): HostingClientFactory {
  const resolver = options.resolver ?? createCredentialResolver();
  const shared = options.http;
  const receipts = options.receipts ?? createInMemoryReceiptStore();
  const tokenCache = options.tokenCache ?? new ProviderTokenCache();
  const audit = options.audit;
  const policyOptions = audit === undefined ? {} : { audit };

  // One wrapped fetch per provider kind and destination class, so the
  // concurrency budget is shared by every client of that kind. The base fetch is
  // reached only as a plain function (workerd rejects a method call on `fetch`).
  const apiFetches = new Map<ProviderKind, typeof fetch>();
  const transferFetches = new Map<ProviderKind, typeof fetch>();
  const apiFetchFor = (kind: ProviderKind): typeof fetch => {
    let wrapped = apiFetches.get(kind);
    if (wrapped === undefined) {
      wrapped = createProviderFetch(
        freeFunctionFetch(shared?.fetch),
        kind,
        policyOptions,
      );
      apiFetches.set(kind, wrapped);
    }
    return wrapped;
  };
  const transferFetchFor = (kind: ProviderKind): typeof fetch => {
    let wrapped = transferFetches.get(kind);
    if (wrapped === undefined) {
      wrapped = createTransferFetch(
        freeFunctionFetch(options.transferFetch ?? shared?.fetch),
        kind,
        policyOptions,
      );
      transferFetches.set(kind, wrapped);
    }
    return wrapped;
  };

  async function contextFromEntry(
    entry: HostingProfileEntry,
    limits?: HostingHttpLimits,
  ): Promise<ProviderClientContext> {
    const { profile } = entry;
    const provider = profile.provider;
    const label = providerLabel(provider);
    const defaults = providerDefaults(provider);
    const baseUrl = normalizeBaseUrl(profile, label);
    const resolved = await resolveProviderSecret(profile, resolver);
    const identity = nonEmpty(profile.companyId);
    const tokens = tokenCache.scope({
      provider,
      profile: entry.name,
      baseUrl,
      identity,
      fingerprint: resolved.secret.fingerprint(),
    });
    // A provider that answers 401 or 403 has rejected whatever token we hold
    // (expired, revoked early): forget this credential's cached tokens so the
    // next request exchanges again instead of repeating the rejected one.
    const policyFetch = apiFetchFor(provider);
    const apiFetch: typeof fetch = async (input, init) => {
      const response = await policyFetch(input, init);
      if (response.status === 401 || response.status === 403)
        tokens.invalidate();
      return response;
    };

    return {
      transferFetch: transferFetchFor(provider),
      provider,
      providerLabel: label,
      profileName: entry.name,
      profile,
      baseUrl,
      secret: resolved.secret,
      credentialSource: resolved.source,
      companyId: nonEmpty(profile.companyId),
      identity,
      tokenUrl: defaults.tokenUrl,
      env: EMPTY_ENV,
      receipts,
      tokens,
      createHttpClient(overrides?: ProviderHttpOptions): HttpClient {
        return createProviderHttpClient({
          ...shared,
          baseUrl,
          providerLabel: label,
          ...overrides,
          ...limits,
          // Last, so neither an override nor a limit can swap in a raw fetch.
          fetch: apiFetch,
        });
      },
    };
  }

  async function clientFromEntry(
    entry: HostingProfileEntry,
    limits?: HostingHttpLimits,
  ): Promise<ProviderClient> {
    const factory = requireProviderFactory(
      options.registry,
      entry.profile.provider,
    );
    const client = await factory(await contextFromEntry(entry, limits));
    return secretSafeProviderClient(
      options.decorateClient?.(client, entry.name) ?? client,
    );
  }

  return {
    registry: options.registry,
    contextFromEntry,
    clientFromEntry,
    async clientFromProfile(
      profileName: string,
      limits?: HostingHttpLimits,
    ): Promise<ProviderClient> {
      return clientFromEntry(
        await options.store.requireHostingProfile(profileName),
        limits,
      );
    },
  };
}

/**
 * One-shot convenience mirroring Go's `ClientFromProfile(profile)`. Prefer
 * building a single `HostingClientFactory` per process and reusing it.
 */
export async function clientFromProfile(
  profileName: string,
  options: HostingClientFactoryOptions,
): Promise<ProviderClient> {
  return createHostingClientFactory(options).clientFromProfile(profileName);
}

/** The provider kinds that currently have a registered constructor. */
export function registeredProviders(
  registry: ProviderRegistry,
): ProviderKind[] {
  return PROVIDER_KINDS.filter((kind) => registry[kind] !== undefined);
}

function requireProviderFactory(
  registry: ProviderRegistry,
  provider: string,
): ProviderClientFactory {
  if (!isProviderKind(provider)) {
    throw new CliError(
      "provider_unsupported",
      `Unsupported hosting provider "${provider}".`,
      { details: { provider, providers: [...PROVIDER_KINDS] } },
    );
  }
  const factory = registry[provider];
  if (factory === undefined) {
    throw new CliError(
      "provider_unsupported",
      `The ${providerLabel(provider)} provider client is not available in this build.`,
      { details: { provider, registered: registeredProviders(registry) } },
    );
  }
  return factory;
}

/**
 * Resolve the profile's credential. The reference in the profile is the only
 * place looked at: a failure names the credential the profile actually points
 * at, and there is no second name to try. Only a `stored` reference resolves.
 */
async function resolveProviderSecret(
  profile: HostingProfile,
  resolver: CredentialResolver,
): Promise<{ readonly secret: SecretValue; readonly source: string }> {
  const ref = profile.credential;
  return {
    secret: await resolver.resolve(ref),
    source: credentialSource(ref),
  };
}

/**
 * The API origin a client talks to. A SaaS provider's is fixed (a profile's
 * `apiBaseUrl` is ignored, never honoured); a control panel's must pass the
 * endpoint policy when the profile supplies one. A panel profile with none
 * keeps the provider's placeholder, which its adapter refuses before any
 * request, exactly as before.
 */
function normalizeBaseUrl(profile: HostingProfile, label: string): string {
  const policy = providerEndpointPolicy(profile.provider);
  if (!policy.userSuppliedOrigin)
    return defaultApiBaseUrl(profile.provider).replace(/\/+$/, "");

  const supplied = profile.apiBaseUrl?.trim();
  if (supplied === undefined || supplied === "")
    return defaultApiBaseUrl(profile.provider).replace(/\/+$/, "");
  try {
    validateProviderApiBaseUrl(profile.provider, supplied);
  } catch (error) {
    throw new CliError(
      "config_error",
      `The ${label} API base URL ${describeEndpointProblem(error)}`,
      { cause: error },
    );
  }
  return supplied.replace(/\/+$/, "");
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
