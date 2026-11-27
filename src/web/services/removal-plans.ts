// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The review step of "Remove hosting account": a one-use confirmation that
 * outlives the request that issued it.
 *
 * **Why it is a service.** Removing an account is two requests. The first
 * (`POST /_dashboard/providers/remove?profile=x`) renders the review page and
 * mints a confirmation; the second (`...&confirmation=<id>`) consumes it and does
 * the removal. The route table is built per request (`routes.ts`), so a handler
 * factory's closure lives for one request only. A plan kept there is gone before
 * the confirm request arrives and a confirmed removal silently does nothing. The
 * plan therefore lives in this service, built **once per Durable Object
 * instance** by `createAppServices` (or injected by the composition root) and
 * shared by every request that instance serves.
 *
 * **The rules**, identical for both implementations:
 *
 * - **Bound to the planning actor** (`tid:oid`). Another member cannot confirm a
 *   plan they did not issue.
 * - **One use, burned on every path.** The entry is deleted before anything is
 *   checked, so a confirmation that fails (wrong account, wrong user, expired)
 *   cannot be retried; the operator reviews again.
 * - **Short-lived:** five minutes.
 * - **Capped:** at most {@link MAX_PENDING_PER_ACTOR} pending reviews per
 *   member. A flood of reviews cannot grow memory or crowd out another member.
 * - **Uniform failure.** An unknown, expired, already-used, someone-else's or
 *   other-account confirmation is one and the same `not_found` error with one
 *   fixed sentence, so the answer reveals nothing about which it was.
 * - **No secret is ever stored.** The payload is the account's *name*.
 *
 * **Two implementations.** {@link createStoredRemovalPlans} adapts the durable
 * `ConfirmationStore` (kind `provider-removal`, no schema change): a plan survives
 * an eviction and a deploy, and the kill switch deletes a disabled member's
 * pending plans with their other confirmations. {@link createMemoryRemovalPlans}
 * keeps plans in the isolate: a Durable Object that is evicted between the two
 * requests loses the plan and the operator is told to review again, which is the
 * safe direction to fail in (nothing is removed). It is the default, so the
 * dashboard works with no extra wiring.
 */

import { actorKey, type Actor } from "../../cloudflare/actor.js";
import { CliError } from "../../errors.js";

/** The confirmation kind used in the durable store. */
export const PROVIDER_REMOVAL_KIND = "provider-removal";
/** How long a review stays valid. */
export const REMOVAL_PLAN_TTL_MS = 5 * 60 * 1000;
/** Pending reviews one member may hold at a time. */
export const MAX_PENDING_PER_ACTOR = 100;
/** Pending reviews the whole instance may hold. A backstop, not a quota. */
const MAX_PENDING_TOTAL = 1_000;

/** What the review page needs. */
export interface ProviderRemovalPlan {
  /** The one-use handle. 32 random bytes, base64url. */
  readonly confirmation: string;
  /** The hosting account the review is about. */
  readonly profile: string;
  /** Unix milliseconds. */
  readonly expiresAt: number;
}

export interface ProviderRemovalPlans {
  /**
   * Issue a confirmation for `profile`, bound to `actor`. Refuses with
   * `conflict` at the per-member cap.
   */
  plan(actor: Actor, profile: string): Promise<ProviderRemovalPlan>;
  /**
   * Burn `confirmation` and check that `actor` issued it for `profile`. Returns
   * when it is valid; throws the uniform `not_found` otherwise. The
   * confirmation is spent either way.
   */
  consume(actor: Actor, confirmation: string, profile: string): Promise<void>;
}

const NOT_FOUND_MESSAGE =
  "This removal confirmation expired or was already used. Review the account again.";

function notFound(): CliError {
  return new CliError("not_found", NOT_FOUND_MESSAGE);
}

function tooMany(): CliError {
  return new CliError(
    "conflict",
    "Too many pending removal reviews. Wait for older ones to expire, then try again.",
  );
}

function newConfirmationId(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

/* -------------------------------------------------------------------------- */
/* In the isolate                                                              */
/* -------------------------------------------------------------------------- */

export interface MemoryRemovalPlansOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
  /** Per-member cap. Defaults to {@link MAX_PENDING_PER_ACTOR}. */
  readonly maxPerActor?: number;
  /** Replaceable for tests. */
  readonly newId?: () => string;
}

interface MemoryPlan {
  readonly actorKey: string;
  readonly profile: string;
  readonly expiresAt: number;
}

/**
 * Plans held in this isolate's memory. Create it **once** per Durable Object
 * instance; a second instance is a second, unrelated set of plans.
 */
export function createMemoryRemovalPlans(
  options: MemoryRemovalPlansOptions = {},
): ProviderRemovalPlans {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? REMOVAL_PLAN_TTL_MS;
  const maxPerActor = options.maxPerActor ?? MAX_PENDING_PER_ACTOR;
  const newId = options.newId ?? newConfirmationId;
  const plans = new Map<string, MemoryPlan>();

  const sweep = (at: number): void => {
    for (const [id, entry] of plans)
      if (entry.expiresAt <= at) plans.delete(id);
  };

  return {
    plan(actor, profile) {
      const key = actorKey(actor);
      const at = now();
      sweep(at);
      let mine = 0;
      for (const entry of plans.values()) if (entry.actorKey === key) mine += 1;
      if (mine >= maxPerActor || plans.size >= MAX_PENDING_TOTAL)
        return Promise.reject(tooMany());
      const confirmation = newId();
      const expiresAt = at + ttl;
      plans.set(confirmation, { actorKey: key, profile, expiresAt });
      return Promise.resolve({ confirmation, profile, expiresAt });
    },

    consume(actor, confirmation, profile) {
      // Burn first: every outcome below leaves the entry gone.
      const entry = plans.get(confirmation);
      plans.delete(confirmation);
      if (
        entry === undefined ||
        entry.expiresAt <= now() ||
        entry.actorKey !== actorKey(actor) ||
        entry.profile !== profile
      )
        return Promise.reject(notFound());
      return Promise.resolve();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* In the Durable Object's SQLite                                              */
/* -------------------------------------------------------------------------- */

/**
 * The part of `ConfirmationStore` this service uses. Declared structurally so
 * the web layer does not import the stores; the real store satisfies it.
 */
export interface RemovalConfirmationStore {
  issue(input: {
    readonly kind: string;
    readonly actor: Actor;
    readonly payload: unknown;
    readonly ttlMs?: number;
  }): { readonly confirmationId: string; readonly expiresAt: number };
  consume(input: {
    readonly id: string;
    readonly kind: string;
    readonly actor: Actor;
  }):
    | {
        readonly ok: true;
        readonly confirmation: { readonly payload: unknown };
      }
    | { readonly ok: false };
}

/**
 * Plans in the durable confirmation store: bound to the actor, burned by
 * `consume` on every path, capped at 100 per member by the store itself.
 */
export function createStoredRemovalPlans(
  store: RemovalConfirmationStore,
  options: { readonly ttlMs?: number } = {},
): ProviderRemovalPlans {
  return {
    plan(actor, profile) {
      try {
        const issued = store.issue({
          kind: PROVIDER_REMOVAL_KIND,
          actor,
          payload: { profile },
          ttlMs: options.ttlMs ?? REMOVAL_PLAN_TTL_MS,
        });
        return Promise.resolve({
          confirmation: issued.confirmationId,
          profile,
          expiresAt: issued.expiresAt,
        });
      } catch (error) {
        // The store refuses with `conflict` at its per-member cap; anything
        // else is a defect and is reported as one.
        return Promise.reject(
          error instanceof Error ? error : new Error("Issuing failed."),
        );
      }
    },

    consume(actor, confirmation, profile) {
      const outcome = store.consume({
        id: confirmation,
        kind: PROVIDER_REMOVAL_KIND,
        actor,
      });
      if (!outcome.ok) return Promise.reject(notFound());
      const payload = outcome.confirmation.payload;
      const planned =
        typeof payload === "object" && payload !== null
          ? (payload as { readonly profile?: unknown }).profile
          : undefined;
      // The row is already burned by the consume above.
      if (planned !== profile) return Promise.reject(notFound());
      return Promise.resolve();
    },
  };
}
