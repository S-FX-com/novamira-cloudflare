// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The default limits of the anonymous OAuth routes. The limiter itself is
 * generic and lives in `src/mcp/rate-limit.ts` (the MCP handler uses it for tool
 * calls); see its module comment for what "in-isolate" means.
 */

import type { RateLimitRule } from "../../mcp/rate-limit.js";

export {
  createRateLimiter,
  type RateLimitDecision,
  type RateLimiter,
  type RateLimiterOptions,
  type RateLimitRule,
} from "../../mcp/rate-limit.js";

export const DEFAULT_RATE_LIMITS: Readonly<Record<string, RateLimitRule>> =
  Object.freeze({
    /** `GET`/`POST /authorize`: parses (and may fetch) a client-supplied URL. */
    authorize: { windowMs: 60_000, perKey: 20, global: 240 },
    /** `POST /oauth/token`: can fetch a client-ID metadata document too. */
    token: { windowMs: 60_000, perKey: 60, global: 600 },
    /** `GET /oauth/entra/callback`: a KV read and an Entra call per attempt. */
    callback: { windowMs: 60_000, perKey: 30, global: 300 },
  });
