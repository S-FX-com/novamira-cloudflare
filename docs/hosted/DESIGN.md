# Novamira HQ on Cloudflare — design

Status: authoritative for the hosted port. Written from a read-only survey of the
codebase and of the official Cloudflare, Microsoft Entra and MCP documentation
(2026-11-27). Where a fact was verified empirically in workerd it is marked
**[probed]**.

## 1. Goal and scope

A multi-user **hosted** Novamira HQ for the S-FX team:

- runs on Cloudflare Workers + one SQLite Durable Object per workspace;
- every request is gated by **Microsoft Entra ID (M365) SSO**, single tenant,
  S-FX members only;
- keeps all hosting-provider operations of the desktop app (accounts, inventory,
  Novamira setup, backups/cache/logs, pushes, restores, history);
- adds a **remote MCP endpoint** (`/mcp`) so team AI clients can use HQ's typed
  **hosting** tools, authorised per human user through the same Entra tenant.
  **Decided with the owner:** v1 MCP is hosting-only. WordPress abilities
  (`wordpress_*`, site Connect) stay on each developer's machine via the normal
  `novamira` CLI/MCP — site tokens never reach the hosted service, so HQ's
  "never stores site tokens" rule holds. **Phase 2 (not in this build):** hosted
  WordPress abilities, reimplementing the site CLI's REST + OAuth-PKCE +
  device-authorisation protocol Worker-natively (no Containers needed) with
  per-user encrypted grants, scoped consent per AI client and an audit trail.
  That reverses the "no site tokens" rule and must be its own reviewed decision;
  the credential store, consent scopes and confirmations built here are designed
  to be reused for it.

Removed because they need a local machine (§10): the commander CLI, desktop
shell, OS keychain, site-CLI child process (Connect, site profiles, Pro, Read
Mode), agent/skills registrar, update checker, doctor, stdio MCP, installers.

The AGENTS.md **safety boundaries are kept verbatim**: positive capability
allowlist (`src/hosting/capabilities.ts`), no deletion of sites / environments /
backups / domains / DNS records, no SSH/SFTP management, push needs explicit
scope + distinct source/target + provider support, restore verifies the backup in
the target catalog, neither creates a backup automatically, plan/apply with
one-use short-lived confirmation IDs, HQ never stores WordPress site tokens.

## 2. Topology

```
 browser ──┐                                   ┌────────────────────────────┐
 MCP client┼─► Worker (stateless)              │ Workspace Durable Object    │
           │   • host/origin/CSRF/headers      │ (SQLite, ONE per workspace) │
           │   • Entra OIDC (login/callback)   │  config, credentials(AES),  │
           │   • session cookie verify         │  history, confirmations,    │
           │   • OAuthProvider (/mcp, /token…) │  jobs, sessions, principals │
           │   • static assets (gated)         │  dispatch() + all services  │
           └───────────────────────────────────►  alarm() job scheduler     │
                    stub.fetch(req + actor)    └────────────────────────────┘
```

**Why one DO runs the whole service layer.** The code relies on single-isolate
state: identity-keyed redaction (`WeakMap`), `AsyncLocalStorage` lock re-entrancy,
the registered-secret registry, synchronous warm-cache readers, per-request
closures in SSE handlers. None of that crosses an RPC boundary. The Worker is thin;
the DO is "the process". One workspace = the S-FX tenant (`idFromName("s-fx")`).

A DO is **not** a process: it is evicted after ~70–140 s idle, killed by deploys,
and its input gate opens at every `await fetch()`. So:

- every in-memory registry becomes a **cache over SQLite rows**;
- cross-request invariants become **one `transactionSync`** (no `await` inside);
- locks that span provider calls stay as an in-DO keyed async mutex
  (`hosting-profile:<name>`, `push:<name>`) **plus** persisted lease rows.

## 3. Authentication & authorisation (dashboard)

In-Worker Entra OIDC, authorization-code + PKCE (S256), `response_mode=query`,
`scope=openid profile` (dashboard flow; no `offline_access`), confidential client
(client secret held as a Worker secret; certificate auth is a documented
hardening). Endpoints are **tenant-pinned**:
`https://login.microsoftonline.com/{ENTRA_TENANT_ID}/…` — never `common` or
`organizations` (their issuer is a template and they widen trust).

**ID-token validation** (`src/cloudflare/auth/`, WebCrypto only, no JWT library):

1. alg == `RS256` only; key chosen by `kid` from the tenant JWKS
   (`/{tid}/discovery/v2.0/keys`); unknown kid → one forced refresh, floored at
   once per 5 min; keep last-known-good keys on refresh failure. The cache is
   **per isolate** (module scope), not persisted: a cold isolate refetches the JWKS
   once, and the 5-minute floor resets on recycle. Acceptable because ID tokens
   are validated only at sign-in and at upstream refresh.
2. `iss === https://login.microsoftonline.com/{tid}/v2.0`; `tid === ENTRA_TENANT_ID`;
   `aud === ENTRA_CLIENT_ID`; `ver === "2.0"`; `exp`/`nbf`/`iat` valid (60 s skew);
   `nonce` equals the login transaction's; `oid` is a GUID.
3. **Member-only:** `acct === 0` (optional claim, **required by default** —
   `ENTRA_REQUIRE_ACCT=true`); if `idp` is present it must equal `iss`. If an
   operator must relax `ENTRA_REQUIRE_ACCT` (Entra not emitting `acct` in ID
   tokens is unverified), guest exclusion **must not** rest on the UPN format
   (undocumented for guests); the documented fallback is Entra's **Assignment
   required** on the enterprise app, which stops unassigned guests before any
   token is issued.
4. **Domain filter (deny-only, defence in depth):** lower-cased
   `preferred_username` must end with `@<d>` for a `d` in `ALLOWED_UPN_DOMAINS`
   (default `s-fx.com`) and must not contain `#EXT#`. It never *grants* access and
   is never used as an identity key.
5. Optional: if `ENTRA_REQUIRED_ROLES` is set, the `roles` claim must intersect it.

**Identity** is `tid:oid` (lower-case). `email`, `upn`, `preferred_username`,
`name` and `sub` are display-only. Microsoft states the former must not be used
for authorisation (mutable / non-unique); this design obeys that — the *grant* is
"authenticated by the pinned tenant, a member, assigned if the operator turned on
*Assignment required*". Operators can tighten access in Entra (assignment
required, app roles, Conditional Access/MFA) without code changes.

**Failure is closed and specific**: a missing `acct` claim yields a typed
`auth_misconfigured` page that names the optional claim to enable (not a generic
403), so a mis-registered app fails loudly on first login.

**All users are equal operators** (S-FX chose "whole tenant"). Every write
records the actor (`oid`, `upn`) for audit.

### Sessions

- Cookie `__Host-hq_session` = `base64url(sid32).base64url(HMAC-SHA256(SESSION_SIGNING_KEY, "sess:"+sid))`,
  `Secure; HttpOnly; SameSite=Lax; Path=/`. The Worker verifies the MAC **without
  touching the DO** (anonymous traffic never reaches it); the DO then looks up
  `sha256(sid)` in `sessions` (expiry, revocation, principal disabled).
- Absolute lifetime 10 h, idle 2 h, **re-validation with Entra every 60 min**
  (`prompt=none`; `login_required`/`interaction_required`/`AADSTS50105` ends the
  session). `/_dashboard/*` answers `401 {"code":"reauthentication_required"}`
  when stale; navigations redirect through silent re-auth.
- Login transaction (`state`, PKCE verifier, `nonce`, validated relative
  `returnTo`, expiry) is an **AES-GCM-sealed `__Host-hq_login` cookie** — stateless,
  single-use by clearing, bound to the browser.
- **CSRF token** = `HMAC-SHA256(SESSION_SIGNING_KEY, "csrf:"+sid)` (64 hex),
  stateless, per session. It replaces the per-process random token and is delivered
  in the root `data-signals` exactly as today (so `expr.ts` is unchanged); header
  transport only; constant-time compare.
- Request guards (replace the loopback guards, do not delete them): `Host` must
  equal the configured origin host — **enforced first, in front of the OAuth
  provider as well as the dashboard handler**; `Origin`, when present, must equal
  the origin; `Sec-Fetch-Site` must be `same-origin` for `/_dashboard/*` (top-level
  `none`/`cross-site` navigations to pages are allowed so Outlook/Teams links
  work); `assets.run_worker_first = true`; `workers_dev=false`,
  `preview_urls=false`.
- **The exact anonymous (pre-authentication) route set** — everything else needs a
  valid session (dashboard) or a valid library-issued bearer token (`/mcp`), and a
  contract test asserts the set is *exactly* this and no larger:

  | route | why it is anonymous | hardening |
  |---|---|---|
  | `GET /auth/login`, `GET /auth/callback`, `GET /auth/signed-out` | the sign-in flow | sealed login cookie, tenant-pinned, no DO access |
  | `GET /.well-known/oauth-protected-resource/mcp`, `GET /.well-known/oauth-authorization-server` | MCP discovery (RFC 9728/8414) | static JSON from config |
  | `POST /oauth/token` (incl. revocation) | OAuth token endpoint | library-validated; form-urlencoded |
  | `GET /authorize`, `POST /authorize` (MCP consent) | interactive OAuth entry | **see below** |
  | `GET /oauth/entra/callback` | MCP upstream callback | library `finishUpstream` cookie binding |
  | `POST /oauth/register` | DCR | **off by default** (enable only if a required client lacks CIMD) |

  `/authorize` is the one anonymous route that does work before any Entra
  sign-in: `parseAuthRequest` can fetch a **client-supplied CIMD URL** and write
  KV. It is therefore rate-limited, the CIMD fetch goes through the egress guard
  (https, public hostname, size/time caps, no redirects to non-public hosts), and
  a host allow-list can restrict trusted CIMD client domains. It never reads the
  workspace DO.
- Admin kill-switch: `ADMIN_OIDS` (comma-separated GUIDs; empty ⇒ route 404).
  `POST /admin/principals/{oid}/revoke` (CSRF-protected) disables the principal,
  deletes sessions + pending confirmations, and revokes OAuth grants.

## 4. Workspace Durable Object

Declared via `exports: {"Workspace": {"type":"durable-object","storage":"sqlite"}}`
(`migrations`/`new_sqlite_classes` is the legacy mutually-exclusive form; the
switch is one-way, so pick `exports` on day one). Schema migrations run in the
constructor under `blockConcurrencyWhile` using a `_sql_schema_migrations` table
(`PRAGMA user_version` is unsupported). Every row/blob stays **< 2 MB**.

Tables (details in `src/cloudflare/do/schema.ts`):

| table | purpose |
|---|---|
| `hosting_profiles`, `saved_pushes` | config (`created_by/updated_by`), shapes from `src/config/schema.ts` |
| `credentials` | AES-256-GCM records (§5) |
| `history` | the existing `HistoryStore` state machine + `actor_oid`, `channel` incl. `mcp` |
| `confirmations` | one-use plan/apply handles (§7) |
| `jobs`, `job_events` | setup / push / restore / backup jobs (§6) |
| `cleanup_ledger` | obligations written **before** placing any temporary installer/helper/session |
| `operation_receipts` | durable synthetic operation ids for cPanel/WHM/Plesk |
| `inventory_cache` | warm site inventory with TTL (push pages use warm inventory only) |
| `sessions`, `principals` | §3 |
| `acknowledgements` | per-user, versioned first-run warning |
| `grants_index` | oid → MCP grant ids (kill-switch fan-out) |

The storage layer is written against a minimal `SqlLike` port
(`exec(sql, ...bindings)` → rows, `transactionSync(fn)`) with two adapters: the DO
`ctx.storage.sql`, and a `node:sqlite` adapter so storage logic is unit-tested
under `node --test` without workerd.

Neutral **ports** (type-only) replace the file-backed nominal classes
(`ConfigStore`, `HistoryStore`, `ProfileLockManager` all have `private` members):
`ConfigRepository`, `HistoryJournal`, `LockManager`. Existing classes remain,
re-exported, so retained contract tests keep their paths.

## 5. Credentials

- **Hosted credential policy: `stored` references only.** `env:` and `file:`
  references are rejected in schema, form parsing and resolver — otherwise a user
  could name any Worker secret (`credentialEnv`) and send it to a user-supplied
  `apiBaseUrl`. The factory receives an **empty** environment, and
  `nodejs_compat_do_not_populate_process_env` is set. **[probed]** without the flag
  `process.env` exposes every var *and secret*; with it, it is empty while `env`
  bindings still work (`docs/hosted/PROBES.md`). The flag is therefore mandatory,
  and a regression test asserts that no var or secret is visible through
  `process.env` inside the DO.
- `CloudflareCredentialBackend` plugs into the existing `CredentialBackend` seam
  (wrapped by `BackendCredentialStore`, so transactions/rollback are unchanged):
  AES-256-GCM, fresh random 96-bit IV per write, **AAD** = domain tag +
  workspace id + credential id + key_version + record_version, metadata in
  columns, every failure throws (never `undefined`). Encrypt **before** the
  synchronous SQL write.
- Master key: Worker secret `MASTER_KEY_V<n>` (32 bytes, base64). Records carry
  `key_version`; rotation = add `MASTER_KEY_V<n+1>`, alarm-driven compare-and-swap
  re-encryption in idempotent batches, retire the old key when none remain. DO
  point-in-time recovery restores **ciphertext only** — the key ring must be backed
  up separately (runbook).
- Provider-returned short-lived secrets (WHM session secret, helper tokens) are
  encrypted with the job and deleted on completion.

## 6. Jobs: what runs where

Facts: `ctx.waitUntil`/unawaited promises are **not** a continuation mechanism;
alarms are (one `alarm()` per DO at a time, at-least-once, 15 min wall, 30 s CPU
default → `limits.cpu_ms`); an alarm can run concurrently with requests.

- **Inline (request):** reads, plans (`prepare*`), compatibility GET, inventory,
  `inspectHosting`, validation.
- **Jobs (alarm-executed):** Novamira setup, push, restore, backup creation. The
  request inserts a `jobs` row (`queued`), `setAlarm(now)`, returns the job id;
  progress is **observed** by short, finite SSE/poll streams (≤ 25 s per stream,
  re-armed by Datastar) — a stream never carries the job.
- **At-most-once protocol for mutations.** Insert intent (`dispatching`, step id,
  request digest) in a transaction **before** every mutating subrequest; record
  `operation_id` immediately after. On re-entry with `dispatching` and no
  `operation_id` → `needs_verification`, verify by a **read**; **never re-send**.
  Alarms claim a job with `UPDATE … WHERE status='queued'` (changes == 1) and treat
  any `running` job found at entry as **interrupted** (cleanup ledger runs; the job
  becomes `needs_verification`; nothing is replayed). `history.begin` stays awaited
  before dispatch; unresolved rows never wedge the 500-row mutation block because a
  sweeper converts stale `running` rows to needs-attention.
- **Scheduler.** One `JobScheduler.runUntil(deadline = start + 14 min)` per alarm:
  claim queued jobs, re-poll the queue every 1 s while any runs, abort at the
  deadline (→ `needs_verification`), then re-arm to
  `min(next_poll_at, heartbeat expiry, expiry sweeps)` in a `finally`. **Only one
  `alarm()` runs at a time, so while a long tick holds the slot the same loop must
  also service everything else that is due** — push observer polls, heartbeat
  sweeps, confirmation/session expiry sweeps — not only newly queued jobs.
  Concurrency is capped **per kind**: setup ≤ 2 (each copies the plugin ZIP several
  times inside a 128 MB isolate shared with the dashboard), push/restore/backup
  ≤ 4 in total. A constructor watchdog re-arms if work is due and `getAlarm()` is
  null.
- **Push** = dispatch phase (once, `dispatching` → `operation_id`) then an
  **observe** phase (`observing`, status polls with 30–60 s backoff, up to the
  existing 24 h wait). Observation is read-only and safe to resume from any alarm.
- **Setup** (`provisionNovamira`, up to ~9 × 300 s budgets) runs as one claimed job
  under the 14-min deadline; the cleanup ledger is written before any temporary
  installer/helper/session and cleared only on verified removal; an abandoned job
  is cleaned up by the next alarm. Deploys may interrupt a job → it surfaces as
  `needs_verification`, never a silent replay.

## 7. Confirmations (plan / apply)

Today's IDs are bound to nothing but the process. Hosted rule: a confirmation is
bound to the **planning principal** (`actor_oid`) and, for MCP, to `client_id` +
`grant_id`; only that principal can apply it. `confirmations(id_hash, kind,
actor_oid, client_id, grant_id, payload_json, payload_hash, created_at,
expires_at)`; the ID is 32 random bytes (base64url), only `sha256` is stored,
TTL 5 min, cap 100/principal. **Consume is a single `transactionSync` whose
callback never throws**: a throw rolls the transaction back and would *restore* the
deleted confirmation, silently breaking "burned even on failure". The callback
returns a discriminated result: select → delete (always committed) → expiry check →
ownership check → active-job conflict check (a plain `SELECT` over active jobs for
`(kind-scope, profile, target env)`, **never** a constraint error caught as
control flow) → insert job (job id = confirmation id) → return
`{ok:true, job}` or `{ok:false, reason}`; the caller converts a failure to the
uniform `not_found`/`conflict` error *after* the transaction has committed.
A unique partial index on active jobs remains as a last-line integrity guard, but
the conflict path must not depend on it. A concurrent double-apply succeeds exactly
once; a failed apply followed by a retry returns `not_found` (tested).
Plans are plain data (no live
clients); the `ProviderClient` is rebuilt at apply and `prepare*` re-runs, as today.
A confirmation is an unforgeable one-use handle, **not** proof of human review.

## 8. Egress / SSRF (multi-tenant hardening)

One policy layer at the `globalHttpFetch` seam and every `transferFetch`/
`HttpClient` fetch: `https` only, hostname required (reject IPv4/IPv6 literals in
any encoding, `localhost`, `*.localhost`, `.local`, `.internal`, metadata names),
no userinfo, port allowlist (443; plus 2083/2087/8443 only for cPanel/WHM/Plesk
panels), `redirect: "manual"` with no cross-origin follow, timeouts and byte caps,
concurrency ≤ 6, unused bodies cancelled, destination host audit-logged. SaaS
provider origins are **hard-coded per `ProviderKind`**; `apiBaseUrl` is honoured
only for cPanel/WHM/Plesk and requires re-entering the secret when it changes.
Removed in hosted mode: the loopback-http exception, `NOVAMIRA_HQ_ALLOW_INSECURE_HTTP`,
`--source/--plugin-version/--force/--ignore-requirements`, the MCP `url` override.
Workers cannot disable TLS verification or fetch IP literals, so self-signed /
IP-addressed panels are **unsupported** (documented).

**Confirmed workerd hard breaks [probed]** to fix before anything else:
`redirect: "error"` (`hosting/novamira-archive.ts:30`) throws `TypeError` — use
`"manual"` and treat 3xx as failure; calling the global `fetch` as a method
(`hosting/http-client.ts:559`, `this.fetchImplementation(...)`) throws
`Illegal invocation` — wrap as `(i, n) => fetch(i, n)`.
Plus: durable operation receipts (Plesk/cPanel/WHM `CompletedActions`), token caches
that must survive client rebuilds, `node:` imports kept only where workerd supports
them (`node:timers/promises`, `node:crypto`, `node:zlib`, `node:async_hooks`,
`node:util` all work **[probed]**; `child_process.spawn` throws), and the ZIP
(2.9 MB today, 20 MiB ceiling) cached in R2 only if needed — otherwise streamed.

## 9. Remote MCP

- **Spec revision.** The current MCP specification is **2026-07-28** (stateless: no
  `initialize`, no `Mcp-Session-Id`, no GET stream, per-request `_meta`, required
  `Mcp-Method`/`Mcp-Name` headers, `server/discover`, `resultType`). Real clients
  still send 2025-xx. The endpoint is **dual-era and stateless**: modern requests
  per 2026-07-28; legacy `initialize` answered without minting a session id;
  `notifications/initialized` → 202; `ping` → `{}`; `GET`/`DELETE` → 405; JSON
  responses only. `Origin`, when present, must be allow-listed.
- **Authorisation server.** The Worker is its own OAuth 2.1 authorisation server
  using `@cloudflare/workers-oauth-provider` (pinned exact version; MIT; a
  documented exception to the old runtime-dependency allowlist) with **Entra as the
  upstream human login only** — the only design that covers Claude, ChatGPT,
  Cursor, VS Code (Entra's own CIMD preview does not). `OAUTH_KV` is
  library-owned; `compatibility_flags: ["global_fetch_strictly_public"]` (CIMD);
  tokens opaque, audience-bound to `https://<host>/mcp`; **per-client consent
  always** (confused-deputy), no remembered consent; DCR only if a required client
  lacks CIMD; Entra tokens are never accepted or forwarded at `/mcp`.
- **Library traps (probed, `PROBES.md`):** `ctx.auth` lacks `grantId` (inject in
  `tokenExchangeCallback`); the library does no Host check (ours runs first, 421);
  `requiredScopes` is advertised but not enforced and `approveConsent({scope})` can
  widen — we narrow and enforce; replaying a code revokes the grant.
- **Scopes** (granted on the consent page, enforced per tool): `hq:read`,
  `hq:backup`, `hq:setup`, `hq:push`, `hq:restore`. Least privilege per AI client:
  an assistant gets read-only unless the human ticks the write scopes.
- **Offboarding.** Access token 15 min; refresh re-checks Entra with the stored
  (library-encrypted) Entra refresh token in `tokenExchangeCallback` (Entra
  `invalid_grant`, `interaction_required`, `login_required`, `consent_required` or a
  listed AADSTS code such as MFA-required/Conditional-Access-blocked ⇒ revoke the
  grant, so the client restarts authorisation in a browser where the user can
  complete the challenge; network/5xx/throttling/our own `invalid_client` ⇒
  `temporarily_unavailable`, never revoke on outage); absolute grant age 30 days; admin kill-switch (§3) for
  immediate effect on mutating tools (strongly-consistent DO check) and
  KV-propagation-bounded for reads.
- **Tools.** The hosting tools of `src/mcp/server.ts` (≈21), dropping the
  `wordpress_*` / `novamira_hq_*connect` ones. Apply tools return `{jobId, status}`
  promptly plus a `hosting_job_get` status tool (no 300 s blocking). The JSON-RPC
  dispatcher is refactored into a pure `handleRpc(msg, call)` so tests need no
  transport.

## 10. Surface decisions

KEEP (provider APIs only): providers add/validate/remove, sites inventory, Novamira
setup + job stream, hosting tools (cache/logs/stats/activity), backups
create/restore, pushes save/remove/plan/apply/status, history, how-to-use, about.
ADAPT: Sites page and `GET /_dashboard/sites` (provider-only; no connection
round), `providers/remove` (no linked-site cleanup), `GET /` onboarding, Setup
result view (drop the "Authorize access" button), nav/menus/copy (hosted wording),
a minimal "signed in as / sign out" element. **Add** a *Set up Novamira…* link in
the Sites row menu — the only in-app entry to Setup today is the Connect handler's
not-ready branch, so deleting Connect would orphan Setup.
REMOVE (route + page entry + handler + view + dependency + tests, per the repo's
"honest 404 over stub" convention; the removed paths join the "exist nowhere"
test): Connect + 4 site-profile rows, all MCP-page/agent-registrar routes, Pro,
Read Mode, updates, diagnostics/doctor, Settings, `.mcpb` bundle.
`DEFERRED_ROUTES` stays empty. CSP is kept verbatim (`'unsafe-eval'` for Datastar,
never `'unsafe-inline'`) and re-applied to **every** response.

## 11. Configuration

`wrangler.jsonc` (compat date ≥ 2026-11-17, Workers **Paid** required — Free is
10 ms CPU / 50 subrequests): `workers_dev:false`, `preview_urls:false`, custom-domain
route, `assets.run_worker_first:true`, DO binding `WORKSPACE`, KV `OAUTH_KV`,
`limits:{cpu_ms:300000, subrequests:10000}`, `observability`, `secrets.required`.

| name | kind | notes |
|---|---|---|
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID` | var | S-FX directory / app (client) ID |
| `PUBLIC_ORIGIN` | var | e.g. `https://hq.s-fx.com`; also the MCP resource base |
| `ALLOWED_UPN_DOMAINS` | var | default `s-fx.com` |
| `ENTRA_REQUIRE_ACCT` | var | default `true` |
| `ENTRA_REQUIRED_ROLES`, `ADMIN_OIDS` | var | optional |
| `SOURCE_URL` | var | AGPL §13 source link shown in the app |
| `ENTRA_CLIENT_SECRET` | secret | rotate before expiry (≤ 12 months) |
| `SESSION_SIGNING_KEY` | secret | ≥ 32 bytes, base64 |
| `MASTER_KEY_V1` (…) | secret | 32 bytes base64, versioned key ring |

Entra app registration (single tenant, Web platform): redirect URIs
`/auth/callback`, `/oauth/entra/callback` **and `/auth/signed-out`** (exact and
case-sensitive; Entra requires `post_logout_redirect_uri` to match a registered
redirect URI), optional ID-token claims `acct` (required by default) and
`login_hint` (used as the `prompt=none` hint and `logout_hint`; without it silent
re-auth still works when the browser holds a single Entra session), implicit/hybrid
**off**, `signInAudience=AzureADMyOrg`. Enterprise app: *Assignment required*
recommended. The client secret must be stored without a trailing newline
(`parseAuthConfig` refuses it); only client-secret authentication is implemented
(no certificate / `private_key_jwt`). See `docs/hosted/DEPLOY.md`.

## 12. Verification strategy

- **Unit (`node --test`, over `dist/`, as before):** storage logic on the
  `node:sqlite` adapter; auth/JWT/CSRF/cookie sealing; egress guard; MCP
  `handleRpc`; retained provider/http contract tests.
- **Mock IdP:** generates an RSA key pair, serves a JWKS and a token endpoint;
  negative matrix — wrong `tid`/`iss`/`aud`, `alg` none/HS256, unknown `kid`,
  expired/not-yet-valid, nonce mismatch, replayed/expired state, `acct=1`, absent
  `acct`, `idp != iss`, guest-style UPN, wrong UPN domain, groups-overage payload.
- **workerd integration (`wrangler dev --local`) [probed available]:** real SSE
  through the Worker, login/callback/logout against the mock IdP, session-derived
  CSRF, host/origin guards, asset gating, DO one-use/concurrency, alarm job
  continuation and the eviction/restart path, `wrangler deploy --dry-run`.
- **Hard gates kept:** capability allowlist & destructive-verb sweep,
  one-use confirmation tests, web-html rules 1–23/25b–32/36–43, "only `sse.ts`
  imports the Datastar SDK", provider-live workflow-credential scan.
- **Adversarial review** (distinct lenses) of auth/session, credentials,
  SSRF, MCP consent, DO atomicity — before handoff.
- **Not verifiable here:** a real Entra tenant, edge SSE buffering, KV
  propagation timing, `acct` emission for ID tokens, Cloudflare IP reputation vs
  provider allow-lists. `DEPLOY.md` lists each as an explicit post-deploy
  acceptance check.

## 13. Open assumptions (change only with the owner's say-so)

1. One workspace for the whole tenant; all signed-in members are equal operators.
2. Existing desktop `config.json` import is out of scope; credentials must be
   re-entered (secrets are never imported).
3. Site-connection state and WordPress abilities (site CLI) are out of scope for
   v1; the MCP surface is hosting-only (**confirmed by the owner**; phase 2 above).
4. The Novamira plugin is downloaded from the publisher endpoint at setup time
   (no pinned digest is published); the computed SHA-256 is recorded in the audit
   trail.
5. Workers Paid plan.
