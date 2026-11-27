// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { HttpFetch } from "../../provisioning/http.js";

/**
 * Why an outbound request is being made. It is a label for the audit trail and
 * it selects the default limits; the allowlists are always explicit.
 *
 * - `provider-api`: a hosting provider's control-plane API.
 * - `site`: a WordPress site (the unauthenticated discovery and readiness reads).
 * - `release`: the Novamira plugin archive and the provider upload hosts it is
 *   copied to.
 */
export type EgressPurpose = "provider-api" | "site" | "release";

/**
 * One audited outbound request. It names where the request went and how it
 * ended, and **nothing else**: never a path, query, header or body, because any
 * of those can carry a credential.
 */
export interface EgressEvent {
  readonly purpose: EgressPurpose;
  readonly host: string;
  readonly port: number;
  readonly outcome: "ok" | "blocked" | "failed";
  readonly status?: number;
  readonly reason?: string;
}

export interface EgressPolicyOptions {
  readonly purpose: EgressPurpose;
  /**
   * Exact host names or `*.suffix` patterns. When present the host MUST match
   * one of them; when absent any public host name is accepted.
   */
  readonly allowedHosts?: readonly string[];
  /** Default `[443]`. */
  readonly allowedPorts?: readonly number[];
  /** Bytes a response body may carry. Enforced while the body streams. */
  readonly maxResponseBytes?: number;
  /** Per-request budget, request and body together. */
  readonly timeoutMs?: number;
  /** Simultaneous requests through one created fetch. Default 6. */
  readonly maxConcurrent?: number;
  readonly audit?: (event: EgressEvent) => void;
}

/**
 * The shape the egress layer wraps and returns. Both the global `fetch` and the
 * provisioning seam satisfy it, and a wrapped fetch has the same type as the
 * fetch it wraps, so it can be handed to any seam that took the original.
 */
export type EgressFetchLike = HttpFetch;
