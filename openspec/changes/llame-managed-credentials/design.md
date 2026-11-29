## Context

See proposal.md for the motivation. Code facts at `a97728d`:

- The Codex provider requires `key` and `accountId` (`apps/api/src/instance-config/llame-config.ts:75-83`,
  schema `llame.config.schema.json:461-466`). The loader resolves both and registers only `key` for
  redaction (`config-loader.ts:3368-3392`). The example config points both at `codex-auth.json`
  (`apps/api/llame.config.jsonc.example:104-113`). No runtime code reads `auth.json`.
- The Codex client sends `ChatGPT-Account-ID`, `Accept`, `OpenAI-Beta`, and `Originator: llame` to a
  fixed base and rejects redirects (`openai-codex-model-client.ts:15,55-58,105-111`). The token
  reaches the wire as the OpenAI SDK `apiKey` (`openai-model-client.ts:723-729`).
- `ModelsService.createClient` copies `provider.key` into each client (`models.service.ts:621-644`).
  It runs once per Run attempt (`runs-worker.service.ts:485`, `:540-546`), per in-Run switch
  (`run-execution.service.ts:4869-4872`), per compaction summary (`compaction.service.ts:445-447`),
  per title (`title.service.ts:168-172`), and per hosted search (`tools/web-search/model-hosted.ts:208-219`).
  Decision and rerank clients are built at boot from `provider.key` (`decisions/decisions.service.ts:648-700`),
  and so is the embedding backend (`search/openai-embedding-backend.ts:330-334`).
- HTTP 401 and 403 classify as `auth` (`models/provider-failure/provider-rules.ts:158-163`), which
  `retryable()` excludes (`models/request-recovery.ts:57-79`). A send can be sent again only while
  `canRetry` holds: no completed tool call, and no output or a buffered whole send
  (`request-recovery.ts:365-401`). `MAX_SENDS` is 11 (`:26`).
- The configured credential set is one frozen boot snapshot in a `WeakMap` keyed by the config
  (`instance-config/configured-credentials.ts:15-41`). Its readers are the model-failure redactor
  (`models.service.ts:642`, `model-client-factory.ts:73-77`), `ToolContext.configuredCredentials`
  (`tools/types.ts:190-194`, supplied at `run-execution.service.ts:3350` and `:7464`), `bash` and job
  results (`tools/ssh-bash.ts:178-189`, `jobs/bash-job-registry.ts:226-228,286-288,425-427`,
  `jobs/job-reader.ts:186-190`), and per-entry decision values (`decisions.service.ts:670,685-687`).
- `machines_status` splits an authenticated read policy from a system write policy on
  `app.machines_system = '1'`, set by `select set_config(..., true)` inside each repository
  transaction (`db/schema/machines-status.ts:84-100`, `machines/machines-status.repository.ts:40,139-152`).
  Migrations are Drizzle v1 directories; `FORCE ROW LEVEL SECURITY` is hand-appended
  (`apps/api/src/db/AGENTS.md` P1, P4).
- Operator commands bootstrap a Nest application context with only `CoreInfraModule` and what they
  need, and never import a worker module (`search/operations/cli.ts:36-88`,
  `search/operations/operations.module.ts:5-28`, `machines/operations/cli.ts:12-55`). They are
  `npx tsx` package scripts (`apps/api/package.json:25-32`). No operator command reads standard input.
- `main.js` (HTTP) and `worker.js` (no HTTP) come from one build, and each instantiates its own
  `ModelsService` and config snapshot (`main.ts:1-21`, `worker.ts:1-32`).
- The repository has no AES-GCM, lease, or version-column code. Fencing prior art is
  `runs.wake_generation` (`runs/run-wait.service.ts:417-433`).

Upstream Codex facts are pinned to
[`openai/codex@4999d81`](https://github.com/openai/codex/tree/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src):
issuer `https://auth.openai.com`; client id `app_EMoamEEZ73f0CkXaXp7hrann`
([`manager.rs:1897`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/auth/manager.rs#L1897));
scopes `openid profile email offline_access api.connectors.read api.connectors.invoke`, PKCE `S256`,
and the authorize parameters `id_token_add_organizations`, `codex_cli_simplified_flow`, and
`originator`
([`server.rs:591-614`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/server.rs#L591-L614));
redirect `http://127.0.0.1:{1455|1457}/auth/callback`
([`server.rs:79-81,197`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/server.rs#L79-L81));
a non-RFC 8628 device flow at `/api/accounts/deviceauth/{usercode,token}` with a 15-minute window and
HTTP 404 when disabled
([`device_code_auth.rs:68-141`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/device_code_auth.rs#L68-L141));
a JSON refresh grant whose three answer tokens are optional
([`oauth/client.rs:101-112`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/oauth/client.rs#L101-L112),
[`manager.rs:1788-1804,1889-1894`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/auth/manager.rs#L1788-L1804));
permanent failures on HTTP 401, `invalid_grant`, and three named codes
([`manager.rs:1839-1873`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/auth/manager.rs#L1839-L1873));
expiry from the access token's `exp` with a 5-minute margin
([`token_data.rs:190-198`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/token_data.rs#L190-L198),
[`manager.rs:232-233`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/auth/manager.rs#L232-L233));
the account id from the id token claim `https://api.openai.com/auth` → `chatgpt_account_id`
([`token_data.rs:91-111`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/token_data.rs#L91-L111));
and best-effort revocation at `/oauth/revoke` on logout and before a new login
([`auth/revoke.rs:39-118`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/auth/revoke.rs#L39-L118)).
Codex has no pasted-completion path.

### Prior art

| Source                                                                                                                                                                                       | Mechanism                                                                                                         | Adopted here                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Codex CLI (above)                                                                                                                                                                            | One-permit refresh semaphore, file lock, `compare_and_save` of the expected tokens, revocation before a new login | Single-flight, the version compare-and-swap, revocation of a replaced grant |
| OMP `packages/ai/src/auth/refresh.ts` (per [#1849](https://github.com/leon0399/llame/issues/1849#issuecomment-7233641952))                                                                   | Row lease plus conditional write                                                                                  | The lease as an optimization and the version as the fence                   |
| [WorkOS on the refresh race](https://workos.com/blog/oauth-refresh-token-race-condition), [Kleppmann on fencing](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) | A lease is not mutual exclusion; a fencing token is                                                               | The durable exchange start and `needs_login` on an unknown outcome          |
| Coder database encryption (per [#1847](https://github.com/leon0399/llame/issues/1847#issuecomment-7233485322))                                                                               | Ordered keys, key id with each ciphertext, `dbcrypt rotate`, refusal of an unknown key                            | All four                                                                    |
| OMP, OpenClaw, OpenCode                                                                                                                                                                      | Plain files under file modes                                                                                      | Rejected: llame's database is shared and dumped                             |
| llame `machines_status`                                                                                                                                                                      | System marker policy beside forced RLS                                                                            | The `app.credential_system` marker                                          |
| llame `search/operations/cli.ts`                                                                                                                                                             | Minimal Nest application context                                                                                  | The Credential command bootstrap                                            |

## Goals / Non-Goals

**Goals:** one Credentials module that every process loads; one table; one resolution seam that
every model, decision, rerank, and embedding request calls; one refresh path; commands that reuse
the same services a future Administration page can call.

**Non-Goals:** in proposal.md. In design terms: no owner row policy (owner Credentials ship with
[#18](https://github.com/leon0399/llame/issues/18)), no cross-process login attempt, no OAuth
abstraction above the Codex client.

## Decisions

### D1: One `stored_credentials` table under a system marker

Columns: `id uuid`, `owner_user_id uuid null` (always null in this change), `name text`, `service
text` (`static` or `openai-codex`), `kind text` (`api_key` or `oauth`), `status text` (`active` or
`needs_login`), `version bigint`, `key_id text`, `payload_format smallint`, `payload bytea`,
`expires_at timestamptz null`, `account_label text null`, `refresh_owner text null`,
`refresh_lease_until timestamptz null`, `exchange_version bigint null`, `created_at`, `updated_at`.
A partial unique index holds one installation row per `name`.

The only policy is `credential_system`, `for all`, with `owner_user_id is null and
current_setting('app.credential_system', true) = '1'` in both `using` and `with check`. The
migration enables and forces RLS. The repository sets the marker inside each transaction, as
`machines-status.repository.ts:139-152` does; the marker is a code constant and never comes from a
request. An owner transaction and an unmarked transaction see nothing.

Config kind `api-key` maps to service `static` and kind `api_key`; `openai-codex` maps to service
`openai-codex` and kind `oauth`. This keeps the #1846 Q3 columns, and a later MCP grant is another
service with kind `oauth`. A GitHub App key fits a service-specific payload, so no token column is
provider-specific.

Rejected: an owner policy now (no writer, and #18 will add it with its own tests); one table per
service (duplicate encryption and rotation); an advisory lock instead of lease columns (#1849 Q2).

### D2: AES-256-GCM payload bound to the row

Format 1: `payload = nonce(12) || ciphertext || tag(16)` with `node:crypto`. The associated data is
the UTF-8 JSON array `[payload_format, id, owner_user_id ?? "", service, kind]`. The plain text is JSON:
`{ key }` for `api_key`; `{ accessToken, refreshToken, idToken, accountId }` for Codex. `expires_at`
and `account_label` (the id token's email) stay plain, as metadata of #1846 Q3.

A Credential key is base64 of exactly 32 bytes. Its key id is the first 8 bytes of its SHA-256
digest in hex, as Coder derives the id from the key. Two configured keys with one key id fail
startup. Each write encrypts with the first key. A row decrypts with the key whose id it records.

Rejected: Postgres-side encryption (the key travels in queries); envelope data keys (no scale
need); the row `version` in the associated data (a refresh would re-encrypt for no security gain,
and the version is not secret identity).

### D3: Config shape

```jsonc
"credentialStore": {
  "keys": ["{env:LLAME_CREDENTIAL_KEY}"],
  "entries": {
    "codex": { "kind": "openai-codex" },
    "openrouter": { "kind": "api-key" }
  }
},
"providers": [
  { "id": "codex", "type": "openai-codex", "credential": "codex" },
  { "id": "openrouter", "type": "openrouter", "credential": "openrouter" },
  { "id": "gateway", "type": "openai-completions", "baseUrl": "https://gw.example/v1",
    "headers": { "X-Api-Key": "{credential:openrouter}" } }
]
```

`credentialStore.keys` resolves through the loader's secret hook, so each key joins the configured
credential set (`config-loader.ts:2240-2270`). References are checked in `buildInstanceConfig`
beside the selector checks (`config-loader.ts:4299-4321`). A provider with `credential` loads with
`key: null` and a `credential` name; every consumer asks the resolver for the key. `{credential:…}`
is a header-template variable rendered per request, as `{session:id}` is, so the config loader stays
synchronous and never reads the database.

Rejected: two top-level keys (they split one feature across the root); a `{credential:…}` token in the
interpolation library (it would need the database at load time).

### D4: Startup key check in every process

A `CredentialKeyCheck` provider runs on module init in the API, worker, and command processes. It
reads `select distinct key_id from stored_credentials` under the marker and fails startup with the missing
key id. With no row, it needs no key. This is the only startup read of the store; a declared
Credential with no row never blocks startup.

### D5: One resolution seam per request

`CredentialResolver.resolve(name, signal)` returns `{ version, value }`, where `value` is `{ key }`
or `{ accessToken, accountId }`. It reads the row under the marker, decrypts it, adds every secret
field to the process's protected set (D8), and refreshes first when the token expires within 5
minutes (D6). A config `key` is wrapped as a fixed source with no store read, so config-only
providers keep their behavior.

Each client takes a `credentialSource` in place of a string. The four chat wires get a `fetch`
wrapper that sets `Authorization` (`x-api-key` for Messages) and, for Codex, `ChatGPT-Account-ID` on
each HTTP call; the SDK `apiKey` becomes the keyless placeholder that the wrapper replaces
(`openai-model-client.ts:46-57`). `DecisionsService` and the embedding backend call the source per
request instead of capturing `provider.key`. The header renderer resolves `{credential:…}` through
the same resolver.

An unusable Credential throws a `ProviderFailure` of class `auth` with the owner-visible message
"Credential `<name>` needs a new login by the operator." before any network call, and logs the name
and `pnpm --filter api credential:login <name>` (or `import <name>`). It reaches the Run through
`settleFailedSend` or `failSynchronousThrow` (`run-execution.service.ts:5280-5341,6759-6790`), so it
is a run-level failure. A database error stays a thrown infrastructure error, which the queue retries.

Rejected: an SDK `headers` function (not every wire takes one); a client rebuilt per request (it
loses the per-attempt state that `request-recovery.ts` keeps).

### D6: Refresh with a lease, a durable exchange start, and a version fence

For version `v`:

1. In process: one promise per Credential name; later callers await it.
2. Lease: `update ... set refresh_owner = $me, refresh_lease_until = now() + 60 s where id = $id and
   version = $v and status = 'active' and exchange_version is null and (refresh_lease_until is null
   or refresh_lease_until < now()) returning *`. The holder renews the lease every 20 s.
3. Durable start, just before the send: `update ... set exchange_version = $v where id = $id and
   version = $v and refresh_owner = $me`. Zero rows stop the refresh.
4. Exchange with a 45 s timeout (Codex's own). A failure that the client proves came before the
   send (DNS failure, refused connection, TLS handshake failure) clears `exchange_version` under the
   same predicate and can retry, at most 3 times inside the lease. Every other failure after step 3
   is an unknown outcome.
5. A received replacement writes `payload`, `expires_at`, `version = v + 1`, and clears the lease and
   `exchange_version`, `where id = $id and version = $v`. A database error retries for 60 s. Zero
   rows mean a login, a disconnect, or a rotation won; the replacement is discarded and the process
   reads the store again.
6. A permanent answer, an unknown outcome, or a write that failed for 60 s sets `status =
   'needs_login'`, `version = v + 1`, and clears the lease, `where id = $id and version = $v`.

A waiter polls the row every 500 ms for at most 60 s. A newer version or `needs_login` ends the
wait. An expired lease with `exchange_version = v` is an unknown outcome, so the waiter applies step 6. An expired lease with no `exchange_version` means no send happened, so the waiter can take the
lease. After 60 s the waiter uses the stored token if it has not expired, else it fails as
`unreachable`. Lease times use the database clock; the expiry margin uses the token's `exp` and the
process clock, and the 5-minute margin covers ordinary skew.

Rejected: a pg-boss singleton job (a queue round trip inside a model request, #1849 Q2); one
`update` that sets both the lease and the exchange start (a crash before the send would then force a
login).

### D7: One Credential recovery after HTTP 401

`request-recovery.ts` gets one branch: a failed send with class `auth`, status 401, `canRetry`, a
`credentialSource`, and no earlier recovery calls `source.recover(rejectedVersion)`. The source
reads the row. A newer version is returned at once. For Codex with the same version, it runs D6
ignoring the margin. An `api-key` with the same version throws the original failure. The next send
uses the returned value and does not count toward `MAX_SENDS`. A second 401 fails as `auth` and
enters the normal failover rules (`models/model-failover.ts:18-38`).

### D8: An append-only protected set per process

`ProtectedCredentialSet` holds the boot snapshot of `configured-credentials.ts` and an `add()` that
applies the gate and the trimmed form. Its readers get a function that returns the current members,
so a value added during a Run protects later sanitization. Nothing is removed while the process
runs, so a value in flight stays protected after a refresh. Every reader of `configuredCredentials`
in Context moves to it. The Machine still receives no member (`machines/wire/jobs.ts:134-137`).
Growth is one set of tokens per refresh, about one each hour for each Credential.

### D9: Codex OAuth client

`codex-oauth.ts` holds the constants above, and tests inject the issuer base (no environment
override), so no ambient variable moves a request. Authorization-code exchange is form-encoded with
`grant_type`, `client_id`, `code`, `redirect_uri`, and `code_verifier`. Refresh is JSON with
`grant_type`, `client_id`, and `refresh_token`. Revoke is JSON with `token`, `token_type_hint:
refresh_token`, and `client_id`. The id token and access token are decoded without signature
verification, as Codex does; they come from the issuer over TLS. llame does not run the RFC 8693 API
key exchange of the browser flow. The authorize request sends `originator=llame`.

### D10: Login attempts live in the command process

An attempt holds the verifier, the state, the redirect URI, and its start time in memory for 10
minutes. The loopback listener binds `127.0.0.1` only, serves `/auth/callback`, and answers other
paths with 404. While it listens, the command reads one line from standard input; a line that parses
as `http://127.0.0.1:<port>/auth/callback?...` with the attempt's state completes the same attempt.
The first valid completion wins and closes the other input. State comparison is constant-time after
the upstream `.onboarding_entrypoint=life_sciences` suffix rule
([`server.rs:372-379`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/server.rs#L372-L379)).
`--device` runs the device flow only. The command prints the authorization address or the user code
to its own standard output, never through the Nest logger.

A login writes version `v + 1` over a stored row with a compare-and-swap and retries after a lost
race, because the operator's login replaces any version. It then revokes the replaced refresh token
and reports the result.

Rejected: a database attempt store and an installation callback (the Codex client id accepts only
its loopback redirect; both are MCP OAuth work).

### D11: Operator commands

`apps/api/src/credential-store/operations/cli.ts` bootstraps `CredentialsOperationsModule`
(`CoreInfraModule` plus the Credentials module). Commands: `login <name> [--device]`, `import
<name>`, `status [<name>]`, `disconnect <name>`, and `rotate-keys`. `import` reads standard input to
its end, drops one final newline, and mutes the echo when the input is a terminal. The commands use
injected `{ out, err }` writers, as `search/operations/cli-commands.ts` does, so tests run them
without the entry point. The `credential:*` package scripts are added in the consumers layer.

`rotate-keys` reads all rows, re-encrypts each row whose `key_id` is not the first key's id with a
compare-and-swap per row, and reads a changed row again up to 3 times. It then counts rows on
another key and exits with status 1 when the count is not zero. No transaction spans rows, so an
interruption leaves each row whole.

### D12: Five implementation layers

The store, refresh, and operations layers add services that no production path calls. The consumers
layer makes every provider accept a stored `api-key` Credential and registers the commands; it
changes no existing configuration. The Codex cutover is the only breaking layer, and it removes the
old fields and documents in the same merge. tasks.md holds the graph.

## Risks / Trade-offs

- [The issuer may refuse `originator=llame` or another detail of the flow] → The operations layer
  ends with a live login against `auth.openai.com`. If it fails, work stops and the fact goes to Leo;
  no endpoint or credential source is substituted.
- [An HTTP 5xx from the token endpoint forces a login] → #2005 accepts this; `status` and the log
  name the command.
- [A refresh that a disconnect overtook loses its new refresh token in memory] → Only that process
  held it; disconnect revoked the stored refresh token. If the issuer does not revoke the grant
  family, the lost token stays valid until it expires. Moderate confidence that this is rare.
- [A writer with the old key list runs during rotation] → The compare-and-swap keeps each row whole,
  and the verify step reports the row; rerun after the writers stop.
- [Losing every Credential key logs out every Credential] → The operator page says so, and that
  backups need the keys that encrypted them.
- [Clock skew between hosts] → Leases use the database clock; the 5-minute margin covers ordinary
  skew in the token check.
- [One read and one decrypt per request] → An indexed read of one row; accepted in #1849 Q1.
- [Provider terms for installation-wide use] → Decided in #1858; the operator page links the
  sharing research.

## Migration Plan

1. The store layer adds the table in one migration. Rollback leaves an empty table.
2. The consumers layer adds optional fields only.
3. The Codex cutover breaks a config that sets `key` or `accountId` on `openai-codex`. The operator
   adds `credentialStore.keys` and a `credentialStore.entries` entry, changes the provider to `credential`, runs
   `pnpm --filter api db:migrate`, runs `pnpm --filter api credential:login <name>`, and starts the
   processes. The login can run before or after the start; Codex Runs fail as `auth` until it
   completes. Leo's running instance needs these steps at that upgrade.
4. Rollback of the cutover restores the old fields and `auth.json`; older code ignores the table.

## Open Questions

None. Each one that the brief left to this proposal is answered in proposal.md under the
assumptions that follow.

## Revision history

- Round 0 (initial draft): proposal, design, eight delta specs, tasks.
