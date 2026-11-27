// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A small in-isolate rate limiter for the anonymous OAuth routes.
 *
 * **In-isolate means best effort.** State lives in the closure of the limiter
 * (created once per isolate by the Worker), is lost when the isolate is
 * recycled, and is not shared between isolates or locations. It bounds a
 * single noisy caller and a single hot isolate; it is **not** a global quota.
 * A global quota belongs to a Cloudflare rate-limiting rule on the zone, which
 * `docs/hosted/DEPLOY.md` lists as an operator step. This limiter exists so the
 * anonymous `/authorize` route (which can make the Worker fetch a
 * client-supplied URL and writes KV) is never completely unguarded.
 *
 * Fixed windows, a per-key counter and a per-route global counter. The key map
 * is bounded: expired windows are dropped when it fills and, if it is still
 * full, new keys share the global counter only, so memory cannot be exhausted
 * by spraying keys.
 */

export interface RateLimitRule {
  /** Window length in milliseconds. */
  readonly windowMs: number;
  /** Requests allowed per key per window. */
  readonly perKey: number;
  /** Requests allowed per route per window, over all keys. */
  readonly global: number;
}

export type RateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface RateLimiter {
  check(route: string, key: string): RateLimitDecision;
}

interface Window {
  start: number;
  count: number;
}

export interface RateLimiterOptions {
  readonly rules: Readonly<Record<string, RateLimitRule>>;
  readonly now?: () => number;
  /** Most distinct (route, key) windows kept at once. */
  readonly maxKeys?: number;
}

export const DEFAULT_RATE_LIMITS: Readonly<Record<string, RateLimitRule>> =
  Object.freeze({
    /** `GET`/`POST /authorize`: parses (and may fetch) a client-supplied URL. */
    authorize: { windowMs: 60_000, perKey: 20, global: 240 },
    /** `POST /oauth/token`: can fetch a client-ID metadata document too. */
    token: { windowMs: 60_000, perKey: 60, global: 600 },
    /** `GET /oauth/entra/callback`: a KV read and an Entra call per attempt. */
    callback: { windowMs: 60_000, perKey: 30, global: 300 },
  });

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const now = options.now ?? (() => Date.now());
  const maxKeys = options.maxKeys ?? 4096;
  const keyed = new Map<string, Window>();
  const globals = new Map<string, Window>();

  const hit = (
    store: Map<string, Window>,
    id: string,
    rule: RateLimitRule,
    limit: number,
    at: number,
  ): number | null => {
    let window = store.get(id);
    if (window === undefined || at - window.start >= rule.windowMs) {
      window = { start: at, count: 0 };
      store.set(id, window);
    }
    window.count += 1;
    if (window.count <= limit) {
      return null;
    }
    return Math.max(1, Math.ceil((window.start + rule.windowMs - at) / 1000));
  };

  return {
    check(route, key) {
      const rule = options.rules[route];
      if (rule === undefined) {
        return { allowed: true };
      }
      const at = now();
      const blockedGlobally = hit(globals, route, rule, rule.global, at);
      if (blockedGlobally !== null) {
        return { allowed: false, retryAfterSeconds: blockedGlobally };
      }
      if (keyed.size >= maxKeys) {
        for (const [id, window] of keyed) {
          if (at - window.start >= rule.windowMs) {
            keyed.delete(id);
          }
        }
      }
      const id = `${route}\u0000${key}`;
      if (keyed.size >= maxKeys && !keyed.has(id)) {
        // Full of live windows: the global counter alone limits this key.
        return { allowed: true };
      }
      const blocked = hit(keyed, id, rule, rule.perKey, at);
      return blocked === null
        ? { allowed: true }
        : { allowed: false, retryAfterSeconds: blocked };
    },
  };
}
