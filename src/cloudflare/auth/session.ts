// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Session cookies, CSRF tokens and the internal actor headers (DESIGN §3).
 *
 * Everything here is *stateless*: the Worker verifies a session cookie, derives
 * the CSRF token and signs the actor headers from `SESSION_SIGNING_KEY` alone,
 * without touching the Durable Object. Anonymous or forged traffic therefore
 * never reaches the DO.
 *
 * Wire contracts (other work packages build on these exactly):
 *
 * - **Session id** `sid`: 32 random bytes as 43-character canonical base64url
 *   ({@link newSessionId}).
 * - **Cookie** `__Host-hq_session` = `sid "." base64url(HMAC-SHA256(key, "sess:" + sid))`
 *   where `sid` is the 43-character *text* above.
 * - **DO lookup key**: {@link sessionIdDigest} = lower-case hex SHA-256 of the
 *   32 raw `sid` bytes (never the cookie, never the text).
 * - **CSRF token** = lower-case hex `HMAC-SHA256(key, "csrf:" + sid)` (64 chars),
 *   sent in the `X-Novamira-Dashboard-Token` header.
 * - **Actor headers** (Worker to DO): `x-hq-actor` = base64url(JSON, fixed key
 *   order), `x-hq-actor-ts` = epoch ms, `x-hq-actor-sig` =
 *   base64url(HMAC-SHA256(key, "actor:v1:" + ts + ":" + x-hq-actor)). The MAC is
 *   over the bytes as sent, so there is no canonicalisation ambiguity.
 */

import {
  SESSION_COOKIE,
  clearCookie,
  readCookie,
  setCookie,
} from "./cookies.js";
import {
  base64urlDecode,
  base64urlEncode,
  cleanDisplay,
  defaultRandomBytes,
  hexEncode,
  isGuid,
  timingSafeEqualBytes,
  timingSafeEqualText,
  utf8Decode,
  utf8Encode,
  type Bytes,
  type RandomBytes,
} from "./encoding.js";

/** The request header that carries the CSRF token (same name as the desktop app). */
export const CSRF_HEADER = "X-Novamira-Dashboard-Token";

/** Every header under this prefix is internal; the Worker strips them all inbound. */
export const INTERNAL_HEADER_PREFIX = "x-hq-";
export const ACTOR_HEADER = "x-hq-actor";
export const ACTOR_TS_HEADER = "x-hq-actor-ts";
export const ACTOR_SIG_HEADER = "x-hq-actor-sig";

export const ACTOR_MAX_AGE_MS = 60_000;
/** Tolerated Worker-to-DO clock difference for a header stamped "in the future". */
const ACTOR_FUTURE_SKEW_MS = 5_000;

async function hmacKey(key: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function hmac(key: Bytes, message: string): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(key),
    utf8Encode(message),
  );
  return new Uint8Array(mac);
}

/* -------------------------------------------------------------------------- */
/* Session id and cookie                                                       */
/* -------------------------------------------------------------------------- */

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

/** A fresh session id: 32 random bytes, 43-character base64url. */
export function newSessionId(random: RandomBytes = defaultRandomBytes): string {
  return base64urlEncode(random(32));
}

/** Is this exactly a canonical session id? */
export function isSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SESSION_ID_PATTERN.test(value) &&
    base64urlDecode(value)?.length === 32
  );
}

/**
 * The key the Durable Object stores sessions under: lower-case hex SHA-256 of
 * the 32 raw session-id bytes. The id itself is never persisted.
 */
export async function sessionIdDigest(sid: string): Promise<string> {
  const raw = isSessionId(sid) ? base64urlDecode(sid) : null;
  if (raw === null) {
    throw new TypeError("Not a session id.");
  }
  return hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)));
}

/** The cookie *value* for a session id. */
export async function signSessionId(sid: string, key: Bytes): Promise<string> {
  if (!isSessionId(sid)) {
    throw new TypeError("Not a session id.");
  }
  const mac = await hmac(key, `sess:${sid}`);
  return `${sid}.${base64urlEncode(mac)}`;
}

/**
 * Verify a cookie value and return its session id, or `null`. Touches no
 * storage; the MAC comparison is constant-time. Never throws.
 */
export async function verifySessionCookieValue(
  value: string | null,
  key: Bytes,
): Promise<string | null> {
  if (value?.length !== 43 + 1 + 43) {
    return null;
  }
  const parts = value.split(".");
  const sid = parts[0];
  const presented = base64urlDecode(parts[1] ?? "");
  if (parts.length !== 2 || sid === undefined || !isSessionId(sid)) {
    return null;
  }
  const expected = await hmac(key, `sess:${sid}`);
  if (presented === null || !timingSafeEqualBytes(presented, expected)) {
    return null;
  }
  return sid;
}

/** Read and verify the session cookie from a `Cookie` header. */
export async function sessionIdFromCookieHeader(
  cookieHeader: string | null,
  key: Bytes,
): Promise<string | null> {
  return verifySessionCookieValue(
    readCookie(cookieHeader, SESSION_COOKIE),
    key,
  );
}

/** The `Set-Cookie` value that installs the session cookie until `expiresAt`. */
export async function sessionSetCookie(
  sid: string,
  expiresAt: number,
  now: number,
  key: Bytes,
): Promise<string> {
  const maxAgeSeconds = Math.floor((expiresAt - now) / 1000);
  return setCookie(
    SESSION_COOKIE,
    await signSessionId(sid, key),
    maxAgeSeconds,
  );
}

export function sessionClearCookie(): string {
  return clearCookie(SESSION_COOKIE);
}

/* -------------------------------------------------------------------------- */
/* CSRF                                                                        */
/* -------------------------------------------------------------------------- */

/** The per-session CSRF token: lower-case hex HMAC-SHA256, 64 characters. */
export async function csrfTokenFor(sid: string, key: Bytes): Promise<string> {
  if (!isSessionId(sid)) {
    throw new TypeError("Not a session id.");
  }
  return hexEncode(await hmac(key, `csrf:${sid}`));
}

/**
 * Constant-time check of a presented CSRF token. `false` for a missing,
 * malformed or wrong token; never throws on bad input.
 */
export async function verifyCsrf(
  presented: string | null,
  sid: string,
  key: Bytes,
): Promise<boolean> {
  if (!isSessionId(sid)) {
    return false;
  }
  const expected = await csrfTokenFor(sid, key);
  // Compare even when absent, so a missing header costs the same as a wrong one.
  const matches = timingSafeEqualText(presented ?? "", expected);
  return presented !== null && matches;
}

/* -------------------------------------------------------------------------- */
/* Actor headers (Worker to Durable Object)                                    */
/* -------------------------------------------------------------------------- */

export type ActorChannel = "session" | "mcp";

/**
 * Who the Worker vouches for on a request it forwards to the Durable Object.
 *
 * - `session`: only `sid` (the cookie MAC was verified). The DO resolves the
 *   principal from its `sessions` row and enforces expiry and revocation.
 * - `mcp`: the library-authenticated bearer token's principal and grant.
 */
export interface Actor {
  readonly channel: ActorChannel;
  /** `session` only. */
  readonly sid?: string;
  /** `mcp` only. Lower-case GUID. */
  readonly oid?: string;
  readonly tid?: string;
  /** Display and audit only. */
  readonly upn?: string;
  readonly name?: string;
  /** `mcp` only. */
  readonly clientId?: string;
  readonly grantId?: string;
  readonly scopes?: readonly string[];
}

const ID_FIELD_PATTERN = /^[\x21-\x7e]{1,256}$/u;
const SCOPE_PATTERN = /^[a-z0-9][a-z0-9:_.-]{0,63}$/u;

/** Validate and normalise an actor; `null` when it is not well-formed. */
export function normalizeActor(raw: unknown): Actor | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const input = raw as Record<string, unknown>;
  const channel = input.channel;
  // Display strings are cosmetic: a missing, blank or odd one is dropped, never
  // a reason to refuse (or fail to sign) an otherwise valid actor.
  const upn = cleanDisplay(input.upn);
  const name = cleanDisplay(input.name);
  const display = {
    ...(upn === null ? {} : { upn }),
    ...(name === null ? {} : { name }),
  };

  if (channel === "session") {
    if (!isSessionId(input.sid)) {
      return null;
    }
    const keys = Object.keys(input).filter(
      (key) =>
        input[key] !== undefined &&
        !["channel", "sid", "upn", "name"].includes(key),
    );
    if (keys.length > 0) {
      return null;
    }
    return { channel, sid: input.sid, ...display };
  }

  if (channel === "mcp") {
    const { oid, tid, clientId, grantId, scopes } = input;
    if (
      typeof oid !== "string" ||
      !isGuid(oid) ||
      typeof tid !== "string" ||
      !isGuid(tid) ||
      typeof clientId !== "string" ||
      !ID_FIELD_PATTERN.test(clientId) ||
      typeof grantId !== "string" ||
      !ID_FIELD_PATTERN.test(grantId) ||
      !Array.isArray(scopes) ||
      scopes.length > 16 ||
      input.sid !== undefined
    ) {
      return null;
    }
    const cleanScopes: string[] = [];
    for (const scope of scopes as unknown[]) {
      if (typeof scope !== "string" || !SCOPE_PATTERN.test(scope)) {
        return null;
      }
      cleanScopes.push(scope);
    }
    return {
      channel,
      oid: oid.toLowerCase(),
      tid: tid.toLowerCase(),
      ...display,
      clientId,
      grantId,
      scopes: cleanScopes,
    };
  }
  return null;
}

/** The deterministic JSON the actor header carries (fixed key order). */
function canonicalActorJson(actor: Actor): string {
  return JSON.stringify({
    v: 1,
    ch: actor.channel,
    sid: actor.sid,
    oid: actor.oid,
    tid: actor.tid,
    upn: actor.upn,
    nm: actor.name,
    cid: actor.clientId,
    gid: actor.grantId,
    sc: actor.scopes,
  });
}

function actorFromJson(text: string): Actor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) {
    return null;
  }
  return normalizeActor({
    channel: record.ch,
    sid: record.sid,
    oid: record.oid,
    tid: record.tid,
    upn: record.upn,
    name: record.nm,
    clientId: record.cid,
    grantId: record.gid,
    scopes: record.sc,
  });
}

/**
 * The three signed headers that carry an actor to the Durable Object.
 * `ts` is the signing time in epoch milliseconds.
 *
 * @throws {TypeError} if the actor is not well-formed (a Worker bug).
 */
export async function actorHeaders(
  actor: Actor,
  ts: number,
  key: Bytes,
): Promise<Record<string, string>> {
  const normalised = normalizeActor(actor);
  if (normalised === null || !Number.isSafeInteger(ts) || ts < 0) {
    throw new TypeError("Refusing to sign a malformed actor.");
  }
  const encoded = base64urlEncode(utf8Encode(canonicalActorJson(normalised)));
  const stamp = String(ts);
  const mac = await hmac(key, `actor:v1:${stamp}:${encoded}`);
  return {
    [ACTOR_HEADER]: encoded,
    [ACTOR_TS_HEADER]: stamp,
    [ACTOR_SIG_HEADER]: base64urlEncode(mac),
  };
}

export type ActorRejection =
  | "missing"
  | "malformed"
  | "bad_signature"
  | "expired"
  | "future"
  | "invalid_actor";

export type ActorVerification =
  | { readonly ok: true; readonly actor: Actor; readonly issuedAt: number }
  | { readonly ok: false; readonly reason: ActorRejection };

/** The minimal header-bag shape (a `Headers` instance satisfies it). */
export interface HeaderReader {
  get(name: string): string | null;
}

/**
 * Verify the actor headers: MAC first (over the bytes as received), then age,
 * and only then is the payload parsed. A header older than `maxAgeMs`, or
 * stamped more than 5 s in the future, is rejected: a captured set cannot be
 * replayed later.
 */
export async function verifyActorHeaders(
  headers: HeaderReader,
  key: Bytes,
  now: number,
  maxAgeMs: number = ACTOR_MAX_AGE_MS,
): Promise<ActorVerification> {
  const encoded = headers.get(ACTOR_HEADER);
  const stamp = headers.get(ACTOR_TS_HEADER);
  const signature = headers.get(ACTOR_SIG_HEADER);
  if (encoded === null || stamp === null || signature === null) {
    return { ok: false, reason: "missing" };
  }
  if (!/^\d{1,15}$/u.test(stamp) || encoded.length > 4096) {
    return { ok: false, reason: "malformed" };
  }
  const presented = base64urlDecode(signature);
  if (presented === null) {
    return { ok: false, reason: "malformed" };
  }
  const expected = await hmac(key, `actor:v1:${stamp}:${encoded}`);
  if (!timingSafeEqualBytes(presented, expected)) {
    return { ok: false, reason: "bad_signature" };
  }
  const issuedAt = Number(stamp);
  if (now - issuedAt > maxAgeMs) {
    return { ok: false, reason: "expired" };
  }
  if (issuedAt - now > ACTOR_FUTURE_SKEW_MS) {
    return { ok: false, reason: "future" };
  }
  const json = base64urlDecode(encoded);
  if (json === null) {
    return { ok: false, reason: "malformed" };
  }
  let actor: Actor | null;
  try {
    actor = actorFromJson(utf8Decode(json));
  } catch {
    actor = null;
  }
  if (actor === null) {
    return { ok: false, reason: "invalid_actor" };
  }
  return { ok: true, actor, issuedAt };
}

/** A copy of `headers` without any `x-hq-*` header, whatever its casing. */
export function stripInternalHeaders(headers: Headers): Headers {
  const clean = new Headers();
  for (const [name, value] of headers) {
    if (!name.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) {
      clean.append(name, value);
    }
  }
  return clean;
}

/**
 * The headers to forward to the Durable Object: the inbound headers with every
 * `x-hq-*` stripped, then the signed actor headers added.
 */
export async function headersForActor(
  inbound: Headers,
  actor: Actor,
  ts: number,
  key: Bytes,
): Promise<Headers> {
  const headers = stripInternalHeaders(inbound);
  for (const [name, value] of Object.entries(
    await actorHeaders(actor, ts, key),
  )) {
    headers.set(name, value);
  }
  return headers;
}
