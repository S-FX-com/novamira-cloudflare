// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The admin kill switch for MCP grants (DESIGN §3, "Admin kill-switch").
 *
 * **Ordering is the contract:**
 *
 * 1. `GrantRpc.killPrincipal` first. The Durable Object disables the principal
 *    before it does anything slower, so from that instant every `/mcp` call (the
 *    grant check is strongly consistent) and every refresh is refused, whatever
 *    state the OAuth library's KV is in. It reports the grant ids it indexed.
 * 2. Then each reported grant is revoked **in the OAuth library** (the grant
 *    and every token under it).
 * 3. Only when the library no longer holds a grant is `GrantRpc.removeGrant`
 *    called for it. A grant whose library revocation failed stays in the index,
 *    so a retry of the kill finds it again.
 *
 * As a safety net after step 3 the library's own listing for the user is swept
 * too, which also revokes any grant the index does not know (a registration that
 * never reached the Durable Object, an index row lost to a reset). Revoking an
 * unknown or already-revoked grant is a no-op in the library.
 *
 * A failure to revoke one grant never stops the others; the result lists the
 * failures and the caller (the admin route) must report them and may retry.
 */

import { parseActorKey, type Actor } from "../actor.js";
import type { KillPrincipalReport } from "../workspace-port.js";
import type { GrantRpc } from "../workspace-port.js";
import { emitEvent, type McpOAuthEventSink } from "./events.js";
import type { GrantAdmin } from "./types.js";

export interface KillGrantsDependencies {
  readonly grants: Pick<GrantRpc, "killPrincipal" | "removeGrant">;
  readonly oauth: GrantAdmin;
  readonly onEvent?: McpOAuthEventSink;
}

export interface KillGrantsResult {
  readonly report: KillPrincipalReport;
  /** Grants the library no longer holds (and that were removed from the index). */
  readonly revoked: readonly string[];
  /** Grants that could not be revoked or removed; retry the kill. */
  readonly failures: readonly {
    readonly grantId: string;
    readonly errorName: string;
  }[];
}

/** The most library grant pages swept after the index (a user has a handful). */
const MAX_SWEEP_PAGES = 20;
const SWEEP_PAGE_SIZE = 100;

export async function killPrincipalGrants(
  deps: KillGrantsDependencies,
  principalKey: string,
  options: { readonly by: Actor | "system"; readonly reason?: string } = {
    by: "system",
  },
): Promise<KillGrantsResult> {
  const parsed = parseActorKey(principalKey);
  if (parsed === undefined) {
    throw new TypeError("principalKey must be a lower-case tid:oid key.");
  }
  const { oid } = parsed;

  // 1. Disable first: from here on the principal is cut off.
  const report = await deps.grants.killPrincipal({
    principalKey,
    by: options.by,
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  });

  const revoked: string[] = [];
  const failures: { grantId: string; errorName: string }[] = [];
  const handled = new Set<string>();

  const revokeOne = async (grantId: string): Promise<void> => {
    if (handled.has(grantId)) {
      return;
    }
    handled.add(grantId);
    try {
      // 2. The library first...
      await deps.oauth.revokeGrant(grantId, oid);
      // 3. ...then the index, once the library no longer has it.
      await deps.grants.removeGrant(grantId);
      revoked.push(grantId);
    } catch (error) {
      failures.push({
        grantId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  };

  for (const grantId of report.grantIds) {
    await revokeOne(grantId);
  }

  // Safety net: whatever else the library holds for this user.
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_SWEEP_PAGES; page += 1) {
      const listed = await deps.oauth.listUserGrants(oid, {
        limit: SWEEP_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const grant of listed.items) {
        await revokeOne(grant.id);
      }
      cursor = listed.cursor;
      if (cursor === undefined) {
        break;
      }
    }
  } catch (error) {
    failures.push({
      grantId: "*",
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }

  emitEvent(deps.onEvent, {
    type: "kill_switch",
    principalKey,
    grantsRevoked: revoked.length,
    failures: failures.length,
  });
  return { report, revoked, failures };
}
