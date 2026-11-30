## Context

proposal.md gives the reason for the change. The code facts below are at `a97728d`. Paths are under
`apps/api/src/` unless they show another root.

| Area          | Current code                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex config  | `key` and `accountId` are required (`instance-config/llame-config.ts:75-83`, `instance-config/llame.config.schema.json:461-466`). The loader registers only `key` for redaction (`config-loader.ts:3368-3392`). The example points both at `codex-auth.json` (`apps/api/llame.config.jsonc.example:104-113`). No runtime code reads `auth.json`.                                                                              |
| Codex client  | Fixed base, redirects rejected, headers `ChatGPT-Account-ID`, `Accept`, `OpenAI-Beta`, `Originator: llame` (`models/openai-codex-model-client.ts:15,55-58,105-111`). The token goes in as the SDK `apiKey` (`models/openai-model-client.ts:723-729`).                                                                                                                                                                         |
| Key binding   | `ModelsService.createClient` copies `provider.key` into the client (`models/models.service.ts:621-644`). Callers: Run attempt (`runs/runs-worker.service.ts:485,540-546`), in-Run switch (`runs/run-execution.service.ts:4869-4872`), compaction (`compaction/compaction.service.ts:445-447`), title (`titles/title.service.ts:168-172`), hosted search (`tools/web-search/model-hosted.ts:208-219`).                         |
| Side lanes    | Decision and rerank clients and the embedding backend capture `provider.key` at boot (`decisions/decisions.service.ts:648-700`, `search/openai-embedding-backend.ts:330-334`).                                                                                                                                                                                                                                                |
| Failures      | HTTP 401 and 403 are `auth` (`models/provider-failure/provider-rules.ts:158-163`). `retryable()` excludes `auth` (`models/request-recovery.ts:58`). `MAX_SENDS` is 11 (`:28`).                                                                                                                                                                                                                                                |
| Redaction     | One frozen boot array in a `WeakMap` (`instance-config/configured-credentials.ts:15-41`). Readers: `models.service.ts:642`, `model-client-factory.ts:73-77`, `ToolContext.configuredCredentials` (`tools/types.ts:190-194`, set at `run-execution.service.ts:3350,7464`), `tools/ssh-bash.ts:178-189`, `jobs/bash-job-registry.ts:226-228,286-288,425-427`, `jobs/job-reader.ts:186-190`, `decisions.service.ts:670,685-687`. |
| System marker | `machines_status` has a system policy on `app.machines_system = '1'`. Each repository transaction sets it (`db/schema/machines-status.ts:84-100`, `machines/machines-status.repository.ts:40,139-152`). `FORCE ROW LEVEL SECURITY` is added by hand (`db/AGENTS.md` P1, P4).                                                                                                                                                  |
| Commands      | A Nest application context with `CoreInfraModule` and no worker module (`search/operations/cli.ts:36-88`, `search/operations/operations.module.ts:5-28`). They are `npx tsx` package scripts (`apps/api/package.json:25-32`). No command reads standard input.                                                                                                                                                                |
| Processes     | `main.js` (HTTP) and `worker.js` come from one build. Each has its own `ModelsService` and config (`main.ts`, `worker.ts`).                                                                                                                                                                                                                                                                                                   |
| Prior code    | No AES-GCM, lease, or version column. The nearest fence is `runs.wake_generation` (`runs/run-wait.service.ts:417-433`).                                                                                                                                                                                                                                                                                                       |

Codex facts at [`openai/codex@4999d81`](https://github.com/openai/codex/tree/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src), paths under `codex-rs/login/src/`:

| Fact                      | Value                                                                                                                                                                        | Source                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Issuer, client id         | `https://auth.openai.com`, `app_EMoamEEZ73f0CkXaXp7hrann`                                                                                                                    | `manager.rs:1897`                                 |
| Authorize                 | PKCE `S256`; scopes `openid profile email offline_access api.connectors.read api.connectors.invoke`; `id_token_add_organizations`, `codex_cli_simplified_flow`, `originator` | `server.rs:591-614`                               |
| Redirect                  | `http://127.0.0.1:{1455\|1457}/auth/callback`                                                                                                                                | `server.rs:79-81,197`                             |
| State                     | Exact match after the `.onboarding_entrypoint=life_sciences` suffix is removed                                                                                               | `server.rs:372-379`                               |
| Device flow               | `/api/accounts/deviceauth/{usercode,token}`, 15 minutes, HTTP 404 when disabled. The exchange uses the poll answer's `code_verifier` and `{issuer}/deviceauth/callback`.     | `device_code_auth.rs:68-216`                      |
| Refresh                   | JSON `refresh_token` grant, 45 s timeout. Each answer token is optional.                                                                                                     | `oauth/client.rs:101-112`, `manager.rs:1788-1804` |
| Permanent refresh failure | HTTP 401; HTTP 400 `invalid_grant`; `refresh_token_expired`, `_reused`, `_invalidated`                                                                                       | `manager.rs:1839-1873`                            |
| Expiry                    | Access token `exp`, refresh 5 minutes before it                                                                                                                              | `token_data.rs:190-198`, `manager.rs:232-233`     |
| Account id                | id token claim `https://api.openai.com/auth` → `chatgpt_account_id`                                                                                                          | `token_data.rs:91-111`                            |
| Revoke                    | JSON at `/oauth/revoke`, on logout and before a new login                                                                                                                    | `auth/revoke.rs:39-118`                           |
| Paste                     | Codex has no pasted-completion path                                                                                                                                          | —                                                 |

Prior art:

| Source                                                                                                                                                        | Mechanism                                                        | Used here                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------- |
| Codex CLI                                                                                                                                                     | Refresh semaphore, file lock, compare-and-save, revoke on logout | Single-flight, version compare-and-swap, revoke on disconnect |
| OMP `packages/ai/src/auth/refresh.ts` ([#1849](https://github.com/leon0399/llame/issues/1849#issuecomment-7233641952))                                        | Row lease and conditional write                                  | Lease as optimization, version as fence                       |
| [WorkOS](https://workos.com/blog/oauth-refresh-token-race-condition), [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) | A lease is not mutual exclusion                                  | Durable exchange start, `needs_login` on unknown outcome      |
| Coder dbcrypt ([#1847](https://github.com/leon0399/llame/issues/1847#issuecomment-7233485322))                                                                | Ordered keys, key id per ciphertext, rotate, refuse unknown key  | All four                                                      |
| OMP, OpenClaw, OpenCode                                                                                                                                       | Plain files                                                      | Rejected: the llame database is shared and dumped             |

## Decisions

### D1: One `stored_credentials` table under a system marker

Columns:

| Column                                    | Type                              | Note                                                                                                                             |
| ----------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                      | `uuid`                            |                                                                                                                                  |
| `owner_user_id`                           | `uuid null`                       | Always null in this change                                                                                                       |
| `name`                                    | `text null`                       | The name that config references. Required for `static` and `openai-codex`. Partial unique index on installation rows with a name |
| `service`                                 | `text`                            | `static` or `openai-codex`                                                                                                       |
| `kind`                                    | `text`                            | `api_key` or `oauth`                                                                                                             |
| `status`                                  | `text`                            | `active` or `needs_login`                                                                                                        |
| `version`                                 | `bigint`                          | Fence for every change                                                                                                           |
| `key_id`, `payload_format`, `payload`     | `text`, `smallint`, `bytea`       | D2                                                                                                                               |
| `expires_at`, `account_label`             | `timestamptz null`, `text null`   | Plain metadata (#1846 Q3)                                                                                                        |
| `refresh_owner`, `refresh_lease_until`    | `text null`, `timestamptz null`   | Lease (D6)                                                                                                                       |
| `exchange_version`, `exchange_started_at` | `bigint null`, `timestamptz null` | Durable exchange start (D6)                                                                                                      |
| `created_at`, `updated_at`                | `timestamptz`                     |                                                                                                                                  |

Rules:

- A write of `payload`, `status`, or `key_id` increments `version`. Lease and exchange writes do
  not, so a refresh does not fence itself out.
- Each write that increments `version` also clears the four lease and exchange columns. Those
  writes are: refresh result, `needs_login`, login, import, and rotation.
- The only policy is `credential_system`, `for all`, with `owner_user_id is null and
  current_setting('app.credential_system', true) = '1'` in `using` and `with check`. The migration
  enables and forces RLS.
- The repository sets the marker in each transaction, as `machines-status.repository.ts:139-152`
  does. The marker is a code constant.
- Config kind `api-key` is service `static`, kind `api_key`. Config kind `openai-codex` is service `openai-codex`, kind `oauth`.
- `name` identifies only a Credential that operator config references. A later MCP grant (#1844) is an `oauth` row that its owner or server flow creates. It is keyed by scope and server resource or issuer, with no name and no config reference, as #1850 Q4 decided. That change adds its own identity columns and unique index.
- A GitHub App key fits a service payload, so no column is specific to one provider.

Rejected: an owner policy now (no writer; #18 adds it). One table for each service (two copies of
encryption and rotation). An advisory lock in place of lease columns (#1849 Q2).

### D2: AES-256-GCM payload bound to the row

- Format 1: `payload = nonce(12) || ciphertext || tag(16)`, with `node:crypto`.
- Associated data: UTF-8 JSON `[payload_format, id, owner_user_id ?? "", name ?? "", service, kind]`.
  `name` cannot change on a row. It is in the list so that a swap of two names fails (beyond
  #1847 Q4).
- Plain text: `{ key }` for `api_key`, `{ accessToken, refreshToken, idToken, accountId }` for
  Codex. `account_label` is the id token email.
- A Credential key is base64 of exactly 32 bytes. Its key id is the first 8 bytes of its SHA-256
  digest, in hex. Two keys with one key id fail startup.
- Each write uses the first key. A row decrypts with the key of its `key_id`.

Rejected: encryption in Postgres (the key goes in queries). Envelope data keys (no need at this
scale). `version` in the associated data (each refresh would re-encrypt for no gain).

### D3: Config shape

```jsonc
"credentialStore": { "keys": ["{env:LLAME_CREDENTIAL_KEY}"] },
"providers": [
  { "id": "codex", "type": "openai-codex", "credential": "codex" },
  { "id": "openrouter", "type": "openrouter", "credential": "openrouter" },
  { "id": "gateway", "type": "openai-completions", "baseUrl": "https://gw.example/v1",
    "headers": { "X-Api-Key": "{credential:openrouter}" } }
]
```

- No Credential declaration exists ([#1850 revision](https://github.com/leon0399/llame/issues/1850#issuecomment-7275137067),
  which replaces Q3-A). A provider `credential` field or a `{credential:<name>}` header names the
  Credential.
- The consumer type sets the kind: an `openai-codex` provider gives `openai-codex`, and each other
  provider or header gives `api-key`. `buildInstanceConfig` collects the references into one
  `name → { kind, paths }` map. A name with two kinds fails startup and names both paths, as the
  selector checks do (`config-loader.ts:4299-4321`).
- The commands, status, and the resolver read that map. A name that config does not reference is
  not a command target. Owner grants and MCP grants (#1844) are flow-created and need no reference.
- `credentialStore.keys` uses the secret hook of the loader, so each key joins the protected set
  (`config-loader.ts:2240-2270`).
- A provider with `credential` loads with `key: null`. Its consumers ask the resolver (D5).
- `{credential:…}` is a header variable, as `{session:id}` is. The loader stays synchronous and
  does not read the database.
- Shell-visible names never use the bare plural domain word, so the harness secret guard does not
  block agents.

Rejected: a declaration map with a kind for each name (a second registry of what the references
already say, #2025). A `{credential:…}` token in the interpolation library (it needs the database at
load time).

### D4: Startup key check

- `CredentialKeyCheck` runs on module init in the API, the worker, and the commands that decrypt
  (`login`, `import`, `rotate-keys`).
- It reads `select distinct key_id from stored_credentials` under the marker. An unknown key id
  fails startup and names the id. With no row, no key is necessary.
- `status` and `disconnect` skip the check. `status` decrypts nothing. `disconnect` decrypts a row only when its key is configured, to send the Codex revocation (D9). Without the key it deletes the row, so the operator can remove the row of a referenced name whose key is lost. To remove a row that config no longer references, the operator adds the reference again. Disconnect then reports that revocation was not attempted. The startup error names the key id and, for a named row, its name.
- A login or an import with no configured key fails before it writes.
- With no config file, the check does not run: `instance-config` boots on defaults, and nothing can reference a Credential.
- This is the only startup read of the store. A referenced name with no row does not block startup.

### D5: One resolution seam for each request

- `CredentialResolver.resolve(name, signal)` returns `{ version, value }`. `value` is `{ key }` or
  `{ accessToken, accountId }`. It reads and decrypts the row, adds each secret field to the
  protected set (D8), and refreshes first when the token expires within 5 minutes (D6).
- A config `key` becomes a fixed source with no store read. Config-only providers keep their
  behavior.
- Each client takes a `credentialSource`. The chat wires get a `fetch` wrapper. On each HTTP send,
  it sets `Authorization` (`x-api-key` for Messages) and, for Codex, `ChatGPT-Account-ID`. The SDK
  `apiKey` becomes the keyless placeholder (`openai-model-client.ts:46-57`). The installed SDKs
  build auth headers before `fetch` (`@ai-sdk/openai` 3.0.97, `@ai-sdk/anthropic` 3.0.118,
  `@ai-sdk/openai-compatible` 2.0.75).
- The wrapper records the value that it sent. D7 reads it.
- Header templates become typed parts (`literal`, `session`, `credential`) in place of strings
  joined by the session id (`request-headers.ts:10-12,44-67`). The wrapper renders `credential`
  parts on each send, on every lane.
- Side-lane sites that read the source for each request: `decisions.service.ts:648-700` (and the
  `key === null` skip at `:659`), `decision-client.ts:80-86,298,360`, `rerank-client.ts:114,122,217,385`,
  `search-embed.worker.ts:111-119` (key at `:119`), `chat-search-query-embedder.ts:65`,
  `openai-embedding-backend.ts:330-341` (key at `:338`). `provider-routing.ts:148-151` accepts a `credential` in
  place of a key. Served-model checks compare against every member of the protected set.

Failure mapping:

| Case                                                       | Result                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language-model request, Credential unusable                | `ProviderFailure` class `auth` before any network call. Owner message: "Credential `<name>` needs a new login by the operator." The log adds `pnpm --filter api credential:login <name>` (or `credential:import`). It reaches the Run through `settleFailedSend` or `failSynchronousThrow` (`run-execution.service.ts:5280-5341,6759-6790`). |
| Store or database error                                    | `CredentialStoreError`. `classifiedFailure` and `StreamRecovery.classify` rethrow it unchanged, as they do `InvalidArgumentError` (`request-recovery.ts:254,502`, `provider-failure-middleware.ts:69-100`). The queue retries it (`runs-worker.service.ts:429-437`).                                                                         |
| Decision or rerank, Credential unusable                    | `unavailable`, reason `credential`, before the retry loop (`decision-client.ts:166-185,226-239`)                                                                                                                                                                                                                                             |
| Embedding, Credential unusable or HTTP 401 on a stored key | Transient. No failure record.                                                                                                                                                                                                                                                                                                                |

Rejected: an SDK `headers` function (not every wire has one). A new client for each request (it
loses the state of `request-recovery.ts`).

### D6: Refresh with a lease, a durable exchange start, and a version fence

Steps for version `v`:

1. In one process, one promise for each Credential name. Other callers wait for it.
2. Lease: `update … set refresh_owner = $me, refresh_lease_until = now() + 60 s where id = $id and
   version = $v and status = 'active' and exchange_version is null and (refresh_lease_until is null
   or refresh_lease_until < now())`. The holder renews it each 20 s.
3. Just before the send: `set exchange_version = $v, exchange_started_at = now() where id = $id and
   version = $v and refresh_owner = $me`. Zero rows stop the refresh.
4. Exchange with a 45 s timeout. A failure before the send (DNS failure, refused connection, TLS
   handshake failure) clears `exchange_version` and retries, a maximum of 3 times in the lease. Each
   other failure after step 3 is an unknown outcome.
5. A replacement writes `payload`, `expires_at`, and `version = v + 1` `where id = $id and version =
   $v`. A database error retries for 60 s. Zero rows mean that a login, disconnect, or rotation won.
   The process discards the replacement and reads the store again.
6. A permanent answer, an unknown outcome, or a write that failed for 60 s sets `status =
   'needs_login'` and `version = v + 1` `where id = $id and version = $v`.

Waiters and peers:

- A waiter reads the row each 500 ms for a maximum of 60 s. A new version or `needs_login` ends the
  wait.
- After 60 s, the waiter uses the stored token if it has not expired. Else it fails as
  `unreachable`.
- An expired lease with no `exchange_version` means no send. A waiter can take the lease.
- A peer marks an unknown outcome only with `exchange_version = $v and refresh_lease_until < now()
  and exchange_started_at < now() - interval '105 seconds'` in the step-6 predicate. 105 s is the
  exchange timeout and the write window. A live holder is never marked.
- The refresh ignores caller signals. A Run Stop, a first-token deadline
  (`request-recovery.ts:131,289`), or a `SendWindow` abort only ends that caller's wait.
- Lease times use the database clock. The expiry margin uses the token `exp` and the process clock.
- The lease, the renewal, the exchange timeout, and the waits are constructor parameters. The
  two-process test uses short real values.

Rejected: a pg-boss singleton job (a queue trip in a model request, #1849 Q2). One `update` for the
lease and the exchange start (a crash before the send then forces a login).

### D7: One Credential recovery after HTTP 401

- A 401 reaches `request-recovery.ts` on three paths: the `open()` catch (`:307-315`), an in-stream `failedSend` (`:360-382`), and the `generate()` loop (`:478-519`). Each path gets one branch.
- The branch applies when the class is `auth`, the status is 401, the request has a
  `credentialSource`, no recovery ran, and `!output.content && !output.completeTool`.
- It calls `source.recover(sent)` with the value that the `fetch` wrapper recorded.
- The source compares the stored value with `sent`. A different value returns at once. For Codex
  with the same value, it runs D6 without the margin. For `api-key` with the same value, it throws
  the original failure.
- The re-send skips the `sends` increment of `startSend` (`:285`).
- A second 401 fails as `auth` and goes to the failover rules (`models/model-failover.ts:18-38`).
- Side lanes get no recovery (D5).

### D8: One append-only protected array in each process

- `ProtectedCredentialSet` owns one array, seeded with the boot snapshot of
  `configured-credentials.ts`. `add()` applies the gate and the trimmed form.
- Readers keep the `ReadonlyArray<string>` type and get that same array. The 85 fixtures that set
  `ToolContext.configuredCredentials` do not change.
- `withRedactedFailures` (`model-client-factory.ts:73-77`) and `DecisionsService.protectText`
  (`decisions.service.ts:713`) take the live array, not a copy.
- The resolver, the refresh holder, the login command, and disconnect add each value before they send, log, or store it.
- Nothing leaves the array while the process runs. A value in flight stays protected after a
  refresh. Growth is about one set of tokens each hour for each Credential.
- The Machine still gets no member (`machines/wire/jobs.ts:134-137`).

### D9: Codex OAuth client

- `codex-oauth.ts` holds the constants of Context. Tests inject the issuer base. No environment
  variable moves a request.
- Code exchange: form-encoded `grant_type`, `client_id`, `code`, `redirect_uri`, `code_verifier`.
- Refresh: JSON `grant_type`, `client_id`, `refresh_token`.
- Revoke: JSON `token`, `token_type_hint: refresh_token`, `client_id`.
- The id token and access token are decoded without a signature check, as Codex does.
- No RFC 8693 API-key exchange. The authorize request sends `originator=llame`.

### D10: Login attempts stay in the command process

- An attempt keeps the verifier, state, redirect URI, and start time in memory for 10 minutes.
- The listener binds `127.0.0.1` only and serves `/auth/callback`. Other paths get 404.
- While it listens, the command reads one line from standard input. A line
  `http://127.0.0.1:<bound port>/auth/callback?…` with the attempt state completes the attempt.
- The exchange uses the stored redirect URI with no query. The first valid completion wins.
- State comparison is constant-time.
- `--device` runs only the device flow, with the exchange inputs of Context.
- The command prints the address or the user code to its standard output, never to the logger.
- A login writes `v + 1` with a compare-and-swap and retries after a lost race, because a login replaces any version.

Rejected: an attempt store in the database and an installation callback. The Codex client id
accepts only its loopback redirect, and both belong to MCP OAuth work.

### D11: Operator commands

- `apps/api/src/credential-store/operations/cli.ts` starts `CredentialsOperationsModule`
  (`CoreInfraModule` and the Credentials module).
- Commands: `login <name> [--device]`, `import <name>`, `status [<name>]`, `disconnect <name>`, `rotate-keys`. `<name>` is a name that config references, with its derived kind: `login` needs `openai-codex`, `import` needs `api-key`. `rotate-keys` covers every stored row. The consumers layer adds the `credential:*` package scripts.
- The commands use injected `{ out, err }` writers, as `search/operations/cli-commands.ts` does.
- `import` reads standard input to its end, removes one final newline, and mutes echo on a
  terminal. It refuses a blank key and a key with CR, LF, or NUL.
- `rotate-keys` writes `where id = $id and version = $v and refresh_owner is null and exchange_version is null`, so a refresh that starts after its read makes its write miss. It skips and reports such a row; a later run moves it. A live lease or an `exchange_version` at read time is skipped the same way. It re-encrypts
  each other row that is not on the first key, one compare-and-swap for each row, and reads a changed
  row again a maximum of 3 times. It then counts rows on another key and exits with status 1 if the
  count is not zero. No transaction includes more than one row.

## Risks / Trade-offs

- [The issuer refuses `originator=llame` or another detail] → Task 4.6 does a live login. A
  failure stops the work and goes to Leo. Nothing replaces the endpoint.
- [An HTTP 5xx from the token endpoint forces a login] → #2005 accepts this. Status and the log name
  the command.
- [A disconnect wins over a refresh, and the new refresh token is lost] → Disconnect revoked the
  stored token. If the issuer does not revoke the grant family, the lost token stays valid until it
  expires. Moderate confidence that this is rare.
- [A writer with old keys runs during rotation] → Each row stays complete. Verify reports the row.
  Run rotation again after the writers stop.
- [A lost key stops the API and the worker] → `credential:status` shows `key missing`.
  `credential:disconnect` deletes the row without the key (D4). Backups need their keys.
- [Clock skew] → Leases use the database clock. The 5-minute margin covers normal skew.
- [One read and one decrypt for each request] → One indexed row. #1849 Q1 accepts it.
- [Provider terms] → #1858 decided installation-wide use.

## Migration Plan

1. The store layer adds the table. Rollback leaves an empty table.
2. The consumers layer adds optional fields only.
3. The Codex cutover breaks a config with `key` or `accountId` on `openai-codex`. The operator adds
   `credentialStore`, sets `credential` on the provider, runs `pnpm --filter api db:migrate` and
   `pnpm --filter api credential:login <name>`, and starts the processes. Codex Runs fail as `auth`
   until the login completes. Leo's instance needs these steps.
4. Rollback of the cutover restores the old fields and `auth.json`. Old code ignores the table.

## Open Questions

None. proposal.md answers each question that the brief left to this proposal.

## Revision history

- Round 0 (`cbd9932`): proposal, design, eleven delta specs, tasks.
- Round 1 (`e842ebc`): two reviewers. Spec consistency: 0 P0, 10 P1, 14 P2. Feasibility: 0 P0, 7
  P1, 8 P2. Each P1 was checked against the code or the canonical spec, and none was rejected.
  Fixes: MODIFIED decision, rerank, and side-lane header requirements; side-lane failures; three
  recovery seams with a value comparison; `CredentialStoreError`; refresh apart from caller aborts;
  lease and version rules; the 105 s peer rule; rotation skips a refresh; `name` in the associated
  data; status and disconnect without a key; writes without keys fail; import checks; the live
  array; paste port and device inputs; wording; the recovery send count.
- Round 2 (`fc4a9bb`): rewrite of proposal, design, tasks, and the PR body for length and STE. No change to behavior.
- Round 3 (`eea4ef7`, Leo review): `credentialStore.entries` holds only the Credentials that config references; status lists only entries; `name` is nullable for later owner and MCP grants. Removed the revoke of a replaced grant at login (scope creep). The Codex requirement and the key-or-Credential rule of static providers are unchanged.
- Round 4 (Leo, [#1850 revision](https://github.com/leon0399/llame/issues/1850#issuecomment-7275137067)): `credentialStore.entries` removed. Names come from typed references, and the consumer type sets the kind. Commands operate on referenced names. The ADR links move to `c56ce8b`, which records the `name` binding and the recovery of a lost key.
- Round 5 (GitHub review of `86ed810`): Codex and Greptile: disconnect may decrypt to revoke when its key is present (status never decrypts). Greptile: rotation's write also requires no lease and no exchange start. pullfrog: `credentialStore.keys[0]` in a scenario; code anchors corrected against the tree; with no config file the key check does not run, as `instance-config` boots on defaults. None rejected.
- After merge (#2024, `cebb840`): the ADR links use the repository paths that #1864 merged (`e3813d8`), and the glossary fallback task is removed, because the terms Credential and Credential key are on `master`.
