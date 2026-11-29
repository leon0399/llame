## Why

The `openai-codex` provider borrows the Codex CLI's token bundle: the operator runs `codex login`,
points `key` and `accountId` at `auth.json`, and restarts every API and worker process when the
access token expires (`subscription-access-openai-codex` "External credential lifecycle"). A Run
longer than one token lifetime fails, and the Codex CLI and llame can spend the same rotating
refresh token. [#1825](https://github.com/leon0399/llame/issues/1825) gives llame its own
Credential store, login, and refresh; [#1826](https://github.com/leon0399/llame/issues/1826) moves
the Codex provider onto it. The store also serves static API keys, so every provider lane can read a
stored key instead of a config secret.

## What Changes

- **Credential store.** One Postgres table holds installation Credentials under forced row-level
  security. Only a trusted system marker reads or writes a row; an owner transaction sees none. The
  secret payload is AES-256-GCM ciphertext bound to the row's id, owner, service, kind, and format.
  Each write increments a row version, and every change is conditional on the version it read.
- **Config.** `credentialStore.entries` declares each Credential by name and `kind` (`api-key`
  or `openai-codex`), and holds no secret. `credentialStore.keys` lists the Credential keys; the first
  encrypts and every listed key decrypts. A declared Credential with no login does not block
  startup. A stored Credential whose key id is not configured stops startup.
- **References.** Every key-taking provider entry accepts `credential` in place of `key`. A
  provider header can render an `api-key` Credential through `{credential:<name>}`. Unknown names
  and incompatible kinds fail startup.
- **Per-request resolution.** Run steps, compaction, titles, hosted web search, decision, rerank,
  and embedding requests read a stored Credential at each request. A replaced key or a refreshed
  token applies to the next request without a restart.
- **Refresh.** A Credential that expires within 5 minutes refreshes before the request. One process
  holds a lease and exchanges; the others wait and read the store. The exchange start is durable
  before the send, and an exchange with an unknown outcome is never sent again: that version becomes
  `needs login`. A permanent refresh failure also sets `needs login`. There is no idle keep-alive.
- **401 recovery.** A request rejected with HTTP 401 reads its Credential again, uses a newer stored
  value, or refreshes once, and sends again once, only while the request has no output and no
  started tool call.
- **Runtime redaction.** Each value read from the store joins the process's configured credential
  set before its first use and stays there until the process stops.
- **Operator commands.** `pnpm --filter api credential:<command>` runs inside the installation: `login` (Codex
  loopback redirect, a pasted redirect address, or a device code), `import` (static key from
  standard input), `status`, `disconnect` (with Codex revocation), and offline `rotate-keys`.
- **BREAKING: Codex cutover.** An `openai-codex` provider requires `credential` naming an
  `openai-codex` Credential and rejects `key` and `accountId`. llame no longer reads `auth.json`,
  and the operator documentation no longer mentions it.
- An unusable Credential fails its requests as `auth`. The owner sees the Credential's name and that
  the operator must renew it; the log also names the command.

## Assumptions, confirmed with Leo

Map decisions, each linked from the [#1825 brief](https://github.com/leon0399/llame/issues/1825):
[unknown refresh outcome](https://github.com/leon0399/llame/issues/2005#issuecomment-7262992807),
[storage](https://github.com/leon0399/llame/issues/1846#issuecomment-7233226214),
[encryption](https://github.com/leon0399/llame/issues/1847#issuecomment-7233485322),
[refresh](https://github.com/leon0399/llame/issues/1849#issuecomment-7233641952),
[config references](https://github.com/leon0399/llame/issues/1850#issuecomment-7244285490),
[installation-wide use](https://github.com/leon0399/llame/issues/1858#issuecomment-7244496948),
[Codex route](https://github.com/leon0399/llame/issues/1859#issuecomment-7244568864),
[operator login](https://github.com/leon0399/llame/issues/1851#issuecomment-7244863215) with its
[Codex redirect clarification](https://github.com/leon0399/llame/issues/1851#issuecomment-7245158556),
and the ADRs in [#1864](https://github.com/leon0399/llame/pull/1864):
[one Credential store](https://github.com/leon0399/llame/blob/67d82023f129327f4dff2a73de8beb147c5e03c8/docs/adr/2026-11-20-one-credential-store-for-keys-and-logins.md)
and
[an ordered key list](https://github.com/leon0399/llame/blob/67d82023f129327f4dff2a73de8beb147c5e03c8/docs/adr/2026-11-21-credentials-are-encrypted-with-an-ordered-key-list.md).

Spec grilling on 2026-11-29, in the session named by the
[pickup marker](https://github.com/leon0399/llame/issues/1825#issuecomment-7263455107):

- grilling Q1 B: a stored `api-key` Credential works on every key-taking provider entry and every
  lane that uses it, including `decisionModels[]`, `rerankModels[]`, and `embeddingModels[]`.
  `{credential:<name>}` placeholders are limited to `providers[].headers`. Remote MCP headers, stdio
  env, web search engines, and web adapters keep config-only secrets.
- grilling Q2 A: the owner-visible failure names the Credential and says the operator must renew
  it. It shows no command, account id, or token.
- grilling Q3 B: five implementation layers, splitting the consumer cutover into non-breaking
  consumers and the breaking Codex cutover.

Leo also asked why the separate rerank and decision provider entries still exist. Routing already
serves every kind from one vendor entry; the example config, `decisions.md`, and the wire-named
`system-one` and `cohere-rerank` types lag it. That is
[#2023](https://github.com/leon0399/llame/issues/2023), outside this change.

Assumptions that follow and were not asked separately (the brief leaves config schema, command
packaging, payload format, and bounded timeouts to this proposal):

- `credentialStore.keys` keeps the working name of #1847 Q2, and `credentialStore.entries` holds the
  declarations as a map in the `modelRoles` style. No shell-visible name is the bare word for the
  domain term, so the command-line secret guard of the development harness never blocks them. A key is 32 bytes in base64; its key id is the first
  8 bytes of its SHA-256 digest, in hex.
- The table adds `name`, `status`, `key_id`, `payload_format`, and lease and exchange columns to the
  plain columns of #1846 Q3. A lease write does not increment the row version; a payload, state, or
  key write does.
- A decision or rerank request with an unusable Credential is `unavailable` with the reason
  `credential` and no retry. An embedding request with an unusable Credential, or with a stored key
  that gets HTTP 401, is transient, so a later import embeds the waiting documents. The Credential
  recovery after HTTP 401 covers language-model requests only.
- A refresh runs apart from the request that started it: a Run Stop or a first-token deadline ends
  only that request's wait, never the exchange.
- A peer marks an exchange with an unknown outcome `needs login` only after its lease expired and
  105 seconds (the 45-second exchange plus the 60-second write window) passed since it started.
- After the refresh request may have reached the token endpoint, a timeout, a reset connection, or
  an HTTP 5xx answer sets `needs login`. #2005 narrows the transient-retry rule of #1849 Q4 this
  way.
- A waiter that times out after 60 seconds uses the stored access token when it has not expired.
  Otherwise its request fails as `unreachable` and takes the normal request retries.
- A new login revokes the refresh token it replaces, as `codex login` does. Disconnect revokes and
  reports the result apart from the local delete.
- The Codex account id and every stored token join the protected set. The id token's email is the
  account label that only `status` shows.
- llame offers no import from `auth.json`: one refresh token shared with the Codex CLI is the
  conflict this change removes.
- Upstream Codex has no pasted-completion path. The paste path is llame's own use of the loopback
  redirect, bound to its attempt's state. Device login does not fall back to another flow.
- The authorize request sends `originator=llame`, as llame's inference requests already send
  `Originator: llame`. The operations layer proves a live login before the cutover depends on it.

## Deviation from the grilling record

- The #1851 resolution says remote browser completion uses an installation callback and that
  pending attempts live in shared state. Its later
  [clarification](https://github.com/leon0399/llame/issues/1851#issuecomment-7245158556) and the
  brief replace that for Codex: the Codex client id accepts only its registered loopback redirect,
  so no installation callback and no cross-process attempt store ship here.
- The research note on the Codex login path says the login reads `expires_in` and recommends a
  pasted URL as upstream behavior. Upstream Codex at
  [`4999d81`](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/server.rs#L702-L707)
  reads only the three tokens and takes expiry from the access token's `exp` claim. This change
  follows the upstream code.
- #1847 Q4 binds the ciphertext to id, owner, service, and kind. This change also binds `name`,
  because the resolver looks a Credential up by name, and a swap of two names would otherwise send
  one provider's key to another endpoint. Please confirm.
- #1851 Q1 says the commands use the installation's Credential keys. `credential:status` and
  `credential:disconnect` decrypt nothing, so they start when a key is missing. That lets the
  operator remove a row that no configured key opens, which otherwise stops every process. Please
  confirm.

## Capabilities

### New Capabilities

- `credential-store`: Credential declarations and references, Credential keys and the startup key
  check, the system-only table, payload encryption and row binding, row versions, per-request
  resolution on every lane, runtime protected values, the `auth` failure of an unusable Credential,
  and the operator commands for import, status, disconnect, and key rotation.
- `credential-refresh`: refresh before expiry, single-flight and the refresh lease, the durable
  exchange start, the unknown outcome and permanent failures that set `needs login`, stale-write
  protection, and the one Credential recovery after HTTP 401.

### Modified Capabilities

- `subscription-access-openai-codex`: "Fixed direct inference transport" (the token and account id
  come from the Credential at each request). **Removed**: "External credential lifecycle", replaced by
  the added Codex login, refresh, and revocation requirements.
- `instance-config`: "Provider list configuration" (`credential` on every key-taking variant, the
  Codex variant shape); "Configured credentials form one protected set" (the set grows during the
  process); "A selected JSON document contributes its credential leaves" (its Codex example uses
  a field that remains); "Other settings are not members" (no `accountId` field); "Decision model
  catalog entries name a supported account" (a key or a Credential).
- `provider-request-headers`: "Header values are templates resolved at startup" (`{credential:…}`
  renders per request); "Every language-model request carries the rendered headers" (side lanes
  render `{credential:…}` per request).
- `decision-models`: "The resolved decision wire selects the endpoint" (`system-one` takes a `key`
  or a `credential`).
- `rerank-models`: "A cohere-rerank provider speaks the rerank wire" (a `credential` is a key, also
  at the default endpoint).
- `opencode-go-provider`: "Fixed transport for a key-only entry" (a `key` or a `credential`).
- `provider-api-selection`: "Provider failures never carry a configured credential" (its Codex
  scenario names the access token).
- `provider-failures`: "A request that a wait cannot help fails at once" (the one Credential
  recovery).
- `durable-runs`: "Run failures are classified — infra retries, model failure is terminal" (an
  unusable Credential is a run-level `auth` failure).

Deliberately unchanged, with the reading under which each holds:

- `instance-config` "Credential fields are members": it covers configured `key` values; the
  added `credential-store` requirement covers stored values.
- `instance-config` "Strict, closed schema with a published JSON Schema" and "First-slice setting
  surface": `credentialStore` is a schema key that this consumer adds.
- `instance-config` "Resolved secret values are never exposed": it covers `credentialStore.keys`, which
  resolve through `{env:…}` or `{path:…}`.
- `instance-config` "Embedding model catalog configuration": "reuse the existing `providers`"
  includes an entry whose `key` comes from its Credential, as the modified "Provider list
  configuration" defines.
- `decision-models` "Served model identities cannot contain the credential", "Decision calls never
  expose a secret", and "Ranked tools protect the decision key in returned presentation", and
  `rerank-models` "A rerank rank call follows the decision-lane secrecy rules": "the provider's
  resolved key" is the key read for that request, and every earlier key of that Credential stays
  protected through the protected set.
- `provider-failures` "Every failed model request has one failure class" and "The wire client
  assigns the failure class": an unusable Credential or a waiter timeout fails before the request
  reaches a wire, and `credential-store` and `credential-refresh` name its class. A failure that a
  wire receives keeps the wire order.
- `search-embeddings` "Terminal failures are recorded so they are neither retried forever nor
  hidden": an unusable Credential, and HTTP 401 on a stored key, are transient conditions, as
  `credential-store` "An unusable Credential on a side lane" defines.
- `available-models` "Authenticated executable models endpoint" (scenario "Missing provider
  credential does not disable configured models"): an unstored Credential leaves its models in the
  catalog. "System model configuration is explicit": the credential still comes from the
  `providers[]` entry, through its reference.
- `bash-execution` "Daemon and SSH command results are bounded and explicit" and `background-jobs`
  "The installation redacts model-visible job output": "the configured credential set" is the set
  that `instance-config` defines, which now grows during the process.
- `model-failover` "Each failure class belongs to one failure group" and its switch conditions: the
  Credential recovery is not a request retry. An `auth` failure after it is in the `access` group.
- `subscription-access-openai-codex` "Contain credential and owner data" and "Manual model metadata
  and unknown cost": both hold for managed tokens and the account id.
- `mcp-tools` "MCP credentials and secret-bearing payloads never escape": MCP servers get no
  Credential reference in this change.

## Impact

- Database: one `stored_credentials` table with enabled and forced RLS under `app.credential_system`; one
  Drizzle migration with a hand-appended `FORCE ROW LEVEL SECURITY`.
- Config: `llame.config.schema.json`, `llame-config.ts`, `config-loader.ts`, the example config.
  Codex operators add a `credentialStore.entries` entry, change the provider to `credential`, and run
  `credential:login` before or after they upgrade.
- API and worker: a Credentials module (store, cipher, resolver, refresh, protected values), the
  model client factory and the four chat wires, `DecisionsService`, the embedding backend,
  `request-recovery.ts`, and every reader of `configuredCredentials`.
- Operator commands: a new `apps/api/src/credential-store/operations` entry point and `credential:*`
  package scripts, in the pattern of `search/operations/cli.ts`.
- Docs: `docs/product/operator/providers/codex-subscription.md`, a new Credentials operator page,
  `native-files.md` (redaction), `providers/routing.md`, `SPEC.md` section 14, the glossary when
  #1864 has not merged, and one changeset.
- External: `auth.openai.com` authorize, token, device, and revoke endpoints with the Codex client
  id.

## Non-Goals

- Owner Credentials, owner BYOK, and owner settings (#18).
- Remote MCP OAuth, installation-hosted OAuth callbacks, and a cross-process login attempt store
  (#1844).
- Claude subscription login, GitHub integrations, Sign in with ChatGPT (#2002), and quota display
  (#1357).
- A generic OAuth framework, a plugin registry, a credential broker, an idle keep-alive job, model
  discovery, and command-based token sources.
- Web login in Administration, which first needs an installation-level role.
- Online key retirement, a KMS, and a generated key file.
- `{credential:…}` in MCP headers, stdio env, web search engines, or web adapters.
- Import of tokens from the Codex CLI `auth.json`.

## Acceptance

- The operator logs in with `credential:login codex` and no llame user session. The Codex CLI's
  `auth.json` is never read or written.
- A tool-capable Run spans a controlled access-token expiry and a login replacement without a
  restart. Each later step and side call uses the current token.
- Two processes against a fake authorization server send one refresh. An exchange with an injected
  unknown outcome is never sent again, and its version becomes `needs login` unless its received
  replacement persists.
- A revoked grant fails the Run as `auth`; the owner sees the Credential's name, and the log names
  the command. A declared Credential with no login blocks no other provider.
- No secret, Credential key, token-bearing address, code, or provider account id reaches an
  owner-visible error, a normal log, or model context. Only the interactive login shows its temporary
  values.
- Config-only static keys still work. An imported key serves a chat, a decision, a rerank, and an
  embedding request, and a replaced key applies to the next request.
- Disconnect stops new uses and reports the Codex revocation result apart from the local result.
- Offline rotation leaves every row on the first key; an interrupted run stays decryptable and
  completes when run again. A stored Credential with an unknown key id stops startup.
- A config that sets `key` or `accountId` on an `openai-codex` provider fails startup and names the
  field.
