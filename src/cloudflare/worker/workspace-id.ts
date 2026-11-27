// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one workspace of the S-FX tenant (DESIGN §2).
 *
 * The same constant names the Durable Object (`idFromName`) and is pinned into
 * the database (`meta.workspace_id`) and into the AAD of every stored
 * credential, so the Worker and the Workspace must never disagree about it.
 * Changing it after a deployment makes every stored credential undecryptable.
 */
export const WORKSPACE_ID = "s-fx";
