// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * HQ's own version string, as one leaf module with no imports.
 *
 * The compatibility preflight sends `User-Agent: novamira-hq/<version>` on the
 * single site-directed request, and `src/provisioning/` may not import the
 * composition root, so the constant lives in a leaf module both can reach.
 */

/** Kept in step with `package.json`'s `version`. */
export const VERSION = "1.0.0-beta11";
