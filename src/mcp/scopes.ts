// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The OAuth scopes of the hosted MCP endpoint (DESIGN §9).
 *
 * Scopes are **independent**: none implies another. A grant that holds
 * `hq:push` but not `hq:read` can plan and apply a push but cannot list sites.
 * (The MCP authorization spec asks servers to honour scope hierarchies "where a
 * broader scope implies narrower ones"; this deployment defines no hierarchy on
 * purpose, so every tool names exactly one scope and the consent page asks the
 * human for each one separately.)
 *
 * What each scope lets an AI client do on the human's behalf:
 *
 * | scope        | meaning                                                          |
 * |--------------|------------------------------------------------------------------|
 * | `hq:read`    | read inventory, logs, statistics, activity, history and jobs     |
 * | `hq:backup`  | routine, content-preserving maintenance: create a backup, purge a cache |
 * | `hq:setup`   | install or update the Novamira plugin on a site (queues a job)   |
 * | `hq:push`    | plan and apply a saved environment push (overwrites the target)  |
 * | `hq:restore` | plan and apply a backup restore (overwrites the target)          |
 */

export const HQ_SCOPES = [
  "hq:read",
  "hq:backup",
  "hq:setup",
  "hq:push",
  "hq:restore",
] as const;

export type HqScope = (typeof HQ_SCOPES)[number];

/** The only scope the consent page pre-ticks, and the one every challenge names. */
export const BASELINE_SCOPE: HqScope = "hq:read";

export function isHqScope(value: unknown): value is HqScope {
  return (
    typeof value === "string" &&
    (HQ_SCOPES as readonly string[]).includes(value)
  );
}

export interface ScopeDescription {
  readonly scope: HqScope;
  /** Short label for the consent checkbox. */
  readonly label: string;
  /** One sentence for the human: what ticking this box allows. */
  readonly summary: string;
  /** `overwrite` scopes can replace a site's content; the page says so. */
  readonly impact: "read" | "change" | "overwrite";
}

export const SCOPE_DESCRIPTIONS: Readonly<Record<HqScope, ScopeDescription>> =
  Object.freeze({
    "hq:read": {
      scope: "hq:read",
      label: "Read",
      summary:
        "See your hosting accounts, sites, environments, backups, logs, statistics, activity and job status. Changes nothing.",
      impact: "read",
    },
    "hq:backup": {
      scope: "hq:backup",
      label: "Backups and cache",
      summary:
        "Create backups and clear caches. Content-preserving maintenance; nothing is deleted or overwritten.",
      impact: "change",
    },
    "hq:setup": {
      scope: "hq:setup",
      label: "Novamira setup",
      summary:
        "Install or update the Novamira plugin on a site (a background job on a live site).",
      impact: "change",
    },
    "hq:push": {
      scope: "hq:push",
      label: "Push environments",
      summary:
        "Plan and run a saved environment push. A push overwrites the target environment with the source.",
      impact: "overwrite",
    },
    "hq:restore": {
      scope: "hq:restore",
      label: "Restore backups",
      summary:
        "Plan and run a backup restore. A restore overwrites the target environment's complete content.",
      impact: "overwrite",
    },
  });

/**
 * Keep only the HQ scopes in `scopes`, once each, in the canonical order of
 * {@link HQ_SCOPES}. Unknown values (`openid`, `offline_access`, anything a
 * client invents) are dropped, never granted.
 */
export function normalizeHqScopes(scopes: readonly unknown[]): HqScope[] {
  const present = new Set<string>();
  for (const scope of scopes) {
    if (typeof scope === "string") {
      present.add(scope);
    }
  }
  return HQ_SCOPES.filter((scope) => present.has(scope));
}

/**
 * The scope that is actually grantable for a request: what the client asked
 * for, limited to what this server offers. A request that names none of the
 * offered scopes (no `scope` parameter, or only `offline_access`/`openid`) is
 * treated as asking for the baseline `hq:read` and nothing more: least
 * privilege, never "everything".
 */
export function effectiveRequestedScopes(
  requested: readonly string[],
): HqScope[] {
  const offered = normalizeHqScopes(requested);
  return offered.length > 0 ? offered : [BASELINE_SCOPE];
}

/**
 * The scope a consent decision grants: requested, intersected with offered,
 * intersected with what the human ticked. The result can never contain a scope
 * that was not requested (so a forged form field cannot widen a grant) and is
 * empty when nothing relevant was ticked.
 */
export function grantedScopes(
  requested: readonly string[],
  ticked: readonly unknown[],
): HqScope[] {
  const allowed = new Set<string>(effectiveRequestedScopes(requested));
  return normalizeHqScopes(ticked).filter((scope) => allowed.has(scope));
}
