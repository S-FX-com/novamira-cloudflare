// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The JSON envelope: `{ ok: true, data, meta }` or `{ ok: false, error }`.
 *
 * It is what the dashboard's failure responses and the rest of the hosted
 * service are built from. The desktop's command-line renderer (stdout, stderr,
 * `--json`, `--quiet`, exit codes) is gone: nothing here touches a stream or a
 * process, and failure messages and details are redacted before they leave.
 */

import type { CliError, ErrorCode } from "../errors.js";
import { redact, redactText, registeredSensitiveValues } from "./redact.js";

export interface InvocationWarning {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** `meta` of a successful envelope. `requestId` is supplied by the caller. */
export interface InvocationMeta {
  readonly requestId: string;
  readonly profile?: string;
  readonly provider?: string;
  readonly warnings?: readonly InvocationWarning[];
}

export interface ErrorEnvelopeBody {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly remoteCode?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface SuccessEnvelope {
  readonly ok: true;
  readonly data: unknown;
  readonly meta: InvocationMeta;
}

export interface FailureEnvelope {
  readonly ok: false;
  readonly error: ErrorEnvelopeBody;
}

export type Envelope = SuccessEnvelope | FailureEnvelope;

export function successEnvelope(
  data: unknown,
  meta: InvocationMeta,
): SuccessEnvelope {
  return { ok: true, data, meta };
}

export function failureEnvelope(error: CliError): FailureEnvelope {
  const secrets = registeredSensitiveValues(error);
  return {
    ok: false,
    error: {
      code: error.code,
      message: redactText(error.message, secrets),
      retryable: error.retryable,
      ...(error.remoteCode === undefined
        ? {}
        : { remoteCode: redactText(error.remoteCode, secrets) }),
      ...(error.details === undefined
        ? {}
        : {
            details: redact(error.details, secrets) as Readonly<
              Record<string, unknown>
            >,
          }),
    },
  };
}
