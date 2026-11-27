// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Provider-profile mutation for the dashboard: upsert, remove, validate, and the
 * process-lifetime "last checked" map.
 *
 * **What the Go did.** `upsertProvider` (`server.go:1334-1386`) took the
 * server's one `sync.Mutex`, loaded the config, wrote the profile — with the
 * credential **value in plaintext, inside `config.toml`**, via
 * `config.StoredCredential(req.CredentialValue)` — saved, and cleared the sites
 * cache. `removeProvider` (`:1388-1404`) did the same in reverse. There was no
 * credential store, no rollback, and no locking beyond that one process mutex.
 *
 * **What HQ does instead.** The secret never touches `config.json`. It goes to
 * `src/credentials/`, which fronts the OS keychain with an owner-only file
 * fallback, and the configuration records a `stored:<id>` *reference*. The
 * ordering is not negotiable:
 *
 * > write the secret first, save the config last, so a failed save rolls the
 * > credential write back.
 *
 * `withCredentialTransaction` provides the rollback; the whole sequence runs
 * inside `store.withHostingProfileLock(name)`, so the credential write and the
 * config write are one critical section and two dashboard requests for the same
 * profile queue instead of interleaving.
 *
 * **The `forgetSecret` behaviour is part of the ordering rule above:** an orphaned `stored`
 * record is deleted best-effort, and a failure to delete it becomes a warning
 * the caller can show, never a failed save. The configuration is already correct
 * at that point; an unreachable keychain must not undo it, but it must not pass
 * in silence either.
 *
 * **`lastChecked` is deliberately not persisted.** It is a plain `Map`, exactly
 * Go's `s.lastChecked` (`server.go:44-46`). An operator who restarts the
 * dashboard has not verified anything, and a stamp restored from disk would make
 * the connection cell claim a success that no longer means anything. See
 * `views/types.ts` for why a stamp implies success and the failure path
 * deliberately does not record one.
 *
 * **`onMutated` flushes the sites cache.** It is called after every successful
 * upsert and remove, and `server.ts` wires it to `services/sites.ts`'s
 * `invalidate()` — Go's `clearSitesCacheLocked` (`server.go:1384`), on the same
 * two events. Without it a removed profile would keep answering the Sites page
 * from a warm cache for up to five minutes. It stays optional so this service
 * can be constructed in a test with no sites service in the graph.
 */

import {
  isProviderKind,
  storedCredential,
  validateProfileName,
  PROVIDER_KINDS,
  type CredentialRef,
  type HostingProfile,
  type ProviderKind,
} from "../../config/schema.js";
import {
  credentialId,
  withCredentialTransaction,
  type CredentialStore,
} from "../../credentials/neutral.js";
import { CliError } from "../../errors.js";
import { applyHqCapabilityPolicy } from "../../hosting/capabilities.js";
import {
  describeEndpointProblem,
  providerEndpointPolicy,
  validateProviderApiBaseUrl,
} from "../../hosting/endpoint-policy.js";
import type { HostingClientFactory } from "../../hosting/factory.js";
import type { ConfigRepository } from "../../storage/ports.js";
import type { ProviderValidation } from "../../hosting/types.js";
import type { ProviderFormInput } from "../signals-input.js";

/** What a mutation did, plus anything non-fatal that went wrong doing it. */
export interface ProviderMutation {
  readonly name: string;
  /**
   * A fixed, non-secret sentence about a best-effort step that failed — today,
   * only an orphaned stored credential. It is shown as a `warn` notice; it is
   * never an error, because the configuration change succeeded.
   */
  readonly warning?: string;
  /**
   * True when the provider accepted the credential before it was saved (WHM
   * today): the save itself is the access check, so none follows it.
   */
  readonly verified?: boolean;
}

export interface ProviderService {
  upsert(input: ProviderFormInput): Promise<ProviderMutation>;
  remove(name: string): Promise<ProviderMutation>;
  /** A **live provider API call**. Tests inject a registry or a mock origin. */
  validate(name: string): Promise<ProviderValidation>;
  /**
   * The provider's capability document with HQ-excluded operations omitted.
   *
   * Also a **live provider API call**. It lives here rather than in the
   * diagnostics handler so that `handlers/` never touches
   * `HostingClientFactory` directly: a handler is a pure request-to-response
   * function, and the layer that resolves a profile into a client is the
   * services layer. The visibility filter is the same rule `hosting providers
   * capabilities` applies, from the same module, so the two surfaces cannot
   * disagree about what HQ can do.
   */
  capabilities(name: string): Promise<unknown>;
  recordChecked(name: string, millis: number): void;
  clearChecked(name: string): void;
  lastChecked(name: string): number | null;
}

export interface ProviderServiceOptions {
  readonly store: ConfigRepository;
  readonly hosting: HostingClientFactory;
  /** Lazy: building the credential store probes the OS keychain. */
  readonly credentials: () => Promise<CredentialStore>;
  /** Called after a successful upsert or remove; 6b-2 passes the cache flush. */
  readonly onMutated?: () => void;
}

const ORPHANED_SECRET_WARNING =
  "The provider secret previously stored for this hosting profile could not be removed.";

function requireProviderKind(value: string): ProviderKind {
  if (!isProviderKind(value)) {
    throw new CliError(
      "usage_error",
      `"${value}" is not a supported hosting provider.`,
      { details: { providers: [...PROVIDER_KINDS] } },
    );
  }
  return value;
}

/**
 * Whether `stored` (an address already in the configuration) and `next` (a
 * validated one) are the same panel: same origin and same path, ignoring a
 * trailing slash. An address that does not parse counts as different.
 */
function samePanelAddress(stored: string, next: URL): boolean {
  let current: URL;
  try {
    current = new URL(stored);
  } catch {
    return false;
  }
  const path = (url: URL): string => url.pathname.replace(/\/+$/, "");
  return current.origin === next.origin && path(current) === path(next);
}

/** The `stored` id a credential reference points at, or `undefined`. */
function storedIdOf(credential: CredentialRef | undefined): string | undefined {
  return credential?.type === "stored" ? credential.id : undefined;
}

export function createProviderService(
  options: ProviderServiceOptions,
): ProviderService {
  const checked = new Map<string, number>();

  /**
   * Delete a `stored` record no profile refers to any more. Best effort: the
   * configuration is already saved and correct.
   */
  const forgetSecret = async (id: string): Promise<boolean> => {
    try {
      await (await options.credentials()).delete(id);
      return true;
    } catch {
      return false;
    }
  };

  const upsert = async (
    input: ProviderFormInput,
  ): Promise<ProviderMutation> => {
    const name = validateProfileName(input.profile);
    const provider = requireProviderKind(input.provider);

    const outcome = await options.store.withHostingProfileLock(
      name,
      async (): Promise<{
        readonly previousStoredId: string | undefined;
        readonly nextStoredId: string | undefined;
        readonly verified: boolean;
      }> => {
        const existing = await options.store.getHostingProfile(name);
        if (existing !== undefined && !input.force) {
          // Go's wording, kept verbatim (`server.go:1352`): it names the control
          // that resolves the conflict rather than a flag the dashboard has no
          // field for.
          throw new CliError(
            "conflict",
            `A hosting provider named "${name}" already exists. Open it in Edit to change it.`,
            { details: { profile: name } },
          );
        }

        // Hosted credential policy (DESIGN section 5): a credential is a typed
        // secret held in the credential store, and nothing else. A named
        // environment variable (the retired `credentialEnv` field) is refused,
        // never honoured: it would let a member send any Worker secret to a
        // provider address of their choosing. A submission that leaves the
        // credential field empty keeps an existing profile's credential and is
        // an error for a new one.
        if (input.credentialEnv !== "")
          throw new CliError(
            "usage_error",
            "Environment-variable credentials are not supported. Enter the provider credential so Novamira HQ can store it.",
          );
        let credential: CredentialRef;
        let secret: string | undefined;
        if (input.credentialValue !== "") {
          credential = storedCredential(
            credentialId({ provider, profile: name }),
          );
          secret = input.credentialValue;
        } else if (existing === undefined) {
          throw new CliError(
            "usage_error",
            "Enter the provider credential before connecting.",
          );
        } else if (existing.credential.type !== "stored") {
          throw new CliError(
            "usage_error",
            "This account has no stored credential. Enter the provider credential to replace it.",
          );
        } else if (
          existing.provider !== provider ||
          existing.credential.id !== credentialId({ provider, profile: name })
        ) {
          // A stored secret belongs to one provider's account. Keeping it
          // while the provider changes would send one provider's key to
          // another's API (or to a panel address the member typed), so a
          // different provider always needs its own credential, typed now.
          throw new CliError(
            "usage_error",
            "Changing the provider requires entering the credential again.",
          );
        } else {
          credential = existing.credential;
        }

        // The API address (`apiBaseUrl`). A SaaS provider's is fixed: a
        // submission carrying one is refused and an old one is not carried
        // forward, so the stored token can only ever go to the provider's own
        // host. A control panel (cPanel, WHM, Plesk) takes the member's own
        // https URL, checked against the endpoint policy before anything is
        // contacted; leaving the field empty keeps the existing one (Go's real
        // requirement — omitting the field does not erase a custom base URL).
        // Unlike Go, the provider default is not written out: `profileApiBaseUrl`
        // falls back at read time.
        const policy = providerEndpointPolicy(provider);
        let apiBaseUrl: string | undefined;
        if (!policy.userSuppliedOrigin) {
          if (input.apiBaseUrl !== "")
            throw new CliError(
              "usage_error",
              "This provider's API address is fixed and cannot be changed.",
            );
          apiBaseUrl = undefined;
        } else if (input.apiBaseUrl !== "") {
          let validated: URL;
          try {
            validated = validateProviderApiBaseUrl(provider, input.apiBaseUrl);
          } catch (error) {
            throw new CliError(
              "usage_error",
              `The panel address ${describeEndpointProblem(error)}`,
              { cause: error },
            );
          }
          // A new address receives the stored credential, so pointing an
          // existing account somewhere else requires typing the secret again
          // in the same request: the previous secret never follows a changed
          // address.
          if (
            existing !== undefined &&
            secret === undefined &&
            (existing.apiBaseUrl === undefined ||
              !samePanelAddress(existing.apiBaseUrl, validated))
          )
            throw new CliError(
              "usage_error",
              "Changing the panel address requires entering the credential again.",
            );
          // Stored in its canonical spelling (lower-case host, no trailing
          // slash), the form every later comparison and request uses.
          apiBaseUrl =
            validated.origin + validated.pathname.replace(/\/+$/, "");
        } else {
          apiBaseUrl = existing?.apiBaseUrl;
        }
        // An empty WHM user means root; a reseller enters its own user name.
        const companyId =
          input.companyId !== ""
            ? input.companyId
            : provider === "whm"
              ? "root"
              : undefined;
        if (
          (provider === "plesk" ||
            provider === "cpanel" ||
            provider === "whm") &&
          !apiBaseUrl
        )
          throw new CliError(
            "usage_error",
            provider === "plesk"
              ? "Enter the HTTPS Plesk panel URL before connecting."
              : provider === "cpanel"
                ? "Enter the HTTPS cPanel address before connecting."
                : "Enter the HTTPS WHM address before connecting.",
          );
        if (provider === "cpanel" && companyId === undefined)
          throw new CliError(
            "usage_error",
            "Enter the cPanel username before connecting.",
          );

        const profile: HostingProfile = {
          provider,
          credential,
          ...(companyId === undefined ? {} : { companyId }),
          ...(apiBaseUrl === undefined || apiBaseUrl === ""
            ? {}
            : { apiBaseUrl }),
        };

        const previousStoredId = storedIdOf(existing?.credential);
        const nextStoredId = storedIdOf(credential);

        // A WHM token reaches every account it may list: it is checked before
        // it is saved, so a mistyped or revoked token is never stored.
        // Other providers keep save-then-verify in the handler.
        const validateFirst = provider === "whm";
        const saveConfig = async (): Promise<void> => {
          if (validateFirst) {
            const client = await options.hosting.clientFromEntry({
              name,
              profile,
            });
            await client.validate();
          }
          await options.store.upsertHostingProfileWithProfileLockHeld(
            name,
            profile,
          );
        };

        if (secret === undefined || nextStoredId === undefined) {
          // No secret travelled: nothing to roll back, so no transaction. The
          // credential store is not even constructed, which keeps a profile
          // pointing at an environment variable from touching the keychain.
          await saveConfig();
        } else {
          const id = nextStoredId;
          const value = secret;
          await withCredentialTransaction(
            await options.credentials(),
            async (transaction) => {
              // Secret first (the validation reads it), config last: a failed
              // validation or save rolls the write back.
              await transaction.replace(id, value);
              await saveConfig();
            },
          );
        }
        return { previousStoredId, nextStoredId, verified: validateFirst };
      },
    );

    options.onMutated?.();

    // Outside the lock: the config is saved, and this is cleanup. Go had no
    // equivalent because it stored the plaintext in the config file itself.
    if (
      outcome.previousStoredId !== undefined &&
      outcome.previousStoredId !== outcome.nextStoredId &&
      !(await forgetSecret(outcome.previousStoredId))
    ) {
      return {
        name,
        warning: ORPHANED_SECRET_WARNING,
        ...(outcome.verified ? { verified: true } : {}),
      };
    }
    return { name, ...(outcome.verified ? { verified: true } : {}) };
  };

  const remove = async (name: string): Promise<ProviderMutation> => {
    const key = validateProfileName(name);
    const removed = await options.store.withHostingProfileLock(key, () =>
      options.store.removeHostingProfileWithProfileLockHeld(key),
    );
    // Go silently left `s.lastChecked[profile]` in place, so re-creating a
    // profile with the same name inherited a "Connected" pill from a credential
    // that no longer existed (`server.go:280-282` cleared it; the equivalent is
    // here so the two can never be done in one place and not the other).
    checked.delete(key);
    options.onMutated?.();

    const storedId = storedIdOf(removed.credential);
    if (storedId !== undefined && !(await forgetSecret(storedId))) {
      return { name: key, warning: ORPHANED_SECRET_WARNING };
    }
    return { name: key };
  };

  return {
    upsert,
    remove,
    validate: async (name) => {
      const client = await options.hosting.clientFromProfile(name);
      return client.validate();
    },
    capabilities: async (name) => {
      const client = await options.hosting.clientFromProfile(name);
      return applyHqCapabilityPolicy(
        await client.read({ kind: "capabilities" }),
      );
    },
    recordChecked: (name, millis) => {
      checked.set(name, millis);
    },
    clearChecked: (name) => {
      checked.delete(name);
    },
    lastChecked: (name) => checked.get(name) ?? null,
  };
}
