# Empirical probes (workerd, 2026-11-27)

Everything here was **observed** under `wrangler dev --local` with wrangler 4.168.0
and workerd 1.20261123.1 unless marked otherwise. Production-edge behaviour (SSE
flush and disconnect, KV propagation, platform startup/size limits) was **not**
observable locally and is listed as a post-deploy acceptance check in `DEPLOY.md`.

## Runtime behaviour that shaped the design

| question | observed |
|---|---|
| `redirect: "error"` | `TypeError: Invalid redirect value … ("error" won't be implemented …)` — breaks `hosting/novamira-archive.ts:30` |
| global `fetch` stored on an object and called as a method | `TypeError: Illegal invocation` — breaks `hosting/http-client.ts:559`. Works as a free function or when wrapped `(i, n) => fetch(i, n)` |
| both of the above in the real code | the true `TypeError` is swallowed into vague "could not be reached" messages (visible only via `CliError.cause`), so they would present as network errors in production |
| `node:timers/promises`, `node:crypto`, `node:zlib`, `node:async_hooks`, `node:util`, `node:net` (`isIP`) | work |
| `child_process.spawn` | throws "not implemented" |
| `node:readline` | loads and silently does nothing (anything reading stdin hangs) |
| `node:fs` | virtual, isolate-local `/tmp`; lost on restart. Never use for state |
| `process.env` **without** `nodejs_compat_do_not_populate_process_env` | **exposes both `vars` and secrets** |
| `process.env` **with** the flag | empty; `env` bindings still work. **The flag is mandatory.** `wrangler types` must be generated *with* the flag, otherwise its `NodeJS.ProcessEnv` augmentation breaks 29 call sites |
| DO declared with `exports: {Workspace: {type:"durable-object", storage:"sqlite"}}` | runs under `wrangler dev --local` (not only dry-run parse); `exports` and `migrations` are mutually exclusive |
| DO SQLite | `exec`, `transactionSync`, `blockConcurrencyWhile` work; `SELECT sqlite_version()` is blocked |
| module scope vs DO instance | module-scope state survives DO *instance* recreation within an isolate; instance fields do not |
| ports 2083/2087/8443 from Workers `fetch` | not tested against a real panel locally; Cloudflare docs: non-proxied hosts accept any port, proxied hosts the Cloudflare port list (includes all three) |
| Datastar `@starfederation/datastar-sdk/web` generator | streams incrementally through `stub.fetch` |

## Bundle proof of the real service layer

The real graph — `src/web` (views, handlers, services, route table), `src/hosting`
(factory, all 13 provider adapters, environment-push, backup-restore),
`src/provisioning`, `src/config/schema.ts`, `src/credentials`, `src/history`,
`src/output/redact.ts`, `src/mcp/server.ts` — **bundles with zero esbuild errors or
warnings and loads inside a SQLite DO with no source change**: 1046 KiB raw /
247 KiB gzip, ~40–55 ms active startup. Real `dispatch()` of `/how-to-use`,
`/about`, `/providers`, `/sites` returned 200 HTML; a real WP Engine adapter
validated through the real factory and `ProviderHttpClient` against a mocked
upstream. Nothing fails at module load; every problem is **call-time**: `static.ts`
asset reads, `child_process`, `readline`, the file-backed stores, and the two
fetch breaks above.

TypeScript: one tsc project can check Node and Worker code together only with
`skipLibCheck: true` (108–118 duplicate-declaration errors otherwise). Generate
runtime types with `wrangler types --include-env=false` and hand-write `Env`
(`src/cloudflare/env.ts`): under NodeNext the generated `Env` imports the worker
module without `.js` (TS2835, hidden by `skipLibCheck`) and every binding generic
silently becomes `any`.

## OAuth provider spike (`@cloudflare/workers-oauth-provider` 1.4.0)

A single `new OAuthProvider(...)` Worker was both dashboard host and MCP
authorisation server; all ten requested steps ran against a mock Entra-like
upstream (consent → upstream redirect → callback → code → token → `/mcp` →
refresh → revoke).

Findings and the rules they impose:

1. **`ctx.auth` has no `grantId`.** Inject it via `tokenExchangeCallback` on
   `authorization_code` (it receives `grantId`) into `newProps`/`accessTokenProps`,
   or read token segment 2. `userId` must not contain `:` (tokens are
   `userId:grantId:secret`); an Entra `oid` GUID is safe.
2. **`OAuthError('invalid_grant')` in the refresh callback revokes the grant and all
   its tokens; `temporarily_unavailable` (503) does not.** Entra `invalid_grant`
   ⇒ revoke; Entra outage ⇒ never revoke.
3. With DCR off there is **no** `registration_endpoint`. CIMD works end to end
   (`client_id_metadata_document_supported: true` requires
   `global_fetch_strictly_public`).
4. **The library does not check `Host`**: AS-metadata `issuer`/endpoints follow the
   request origin, so our own Host check (421) **must** run in front of
   `provider.fetch`.
5. Loopback redirect matching is port-agnostic but host-strict
   (`127.0.0.1` ≠ `localhost`).
6. **`requiredScopes` is advertised, never enforced** (an empty approval still
   yields a working token), and `approveConsent({scope})` can *widen* scope beyond
   the request. Narrow/enforce in our own code (no-scope-then-filter).
7. Replaying an authorisation code **revokes the grant**.
8. Access tokens carry a props snapshot until expiry (≤ `accessTokenTTL`);
   revoking a grant kills all of its tokens. A pre-registered client's new
   authorisation silently revokes its previous grant; CIMD clients keep both.
9. `apiHandler` needs an explicit `fetch`; `env.OAUTH_PROVIDER` is injected only
   by `provider.fetch`, not in `scheduled`; the library logs OAuth errors with
   `console.warn` (library code, not `src/`) — wire `onError` deliberately.
10. Wrong-audience tokens are rejected; revocation is visible immediately **locally**
    (production KV propagation can be ≥ 60 s — not observable here).

Not observed locally: browser acceptance of `__Host-` cookies on `localhost`
(Safari differs), SSRF protection of `global_fetch_strictly_public` (a loopback
fetch succeeded with it on), a hermetic CIMD test (the only CIMD evidence was
Claude's live public document, which must not be fetched from CI).
