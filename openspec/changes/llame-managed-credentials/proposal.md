## Why

The `openai-codex` provider uses the token file of the Codex CLI. The operator runs `codex login`,
points `key` and `accountId` at `auth.json`, and restarts every API and worker process when the
token expires. A Run that lasts longer than one token fails. The Codex CLI and llame can also spend
the same refresh token.

[#1825](https://github.com/leon0399/llame/issues/1825) gives llame its own Credential store, login,
and refresh. [#1826](https://github.com/leon0399/llame/issues/1826) moves the Codex provider to it.
The store also holds static API keys for every provider lane.

## What Changes

- **Store.** One Postgres table under forced RLS and a system marker. AES-256-GCM payloads bound to
  their row. Each change is conditional on the row version.
- **Config.** No Credential declaration. A provider `credential` field or a `{credential:<name>}` header names the Credential, and the consumer type sets its kind: `openai-codex` for that provider, `api-key` for every other consumer. `credentialStore.keys` lists the Credential keys.
- **References.** Each static API-key provider entry accepts `key` or `credential`. The direct `openai-codex` provider accepts only `credential`; there is no dual mode. A provider
  header can use `{credential:<name>}`.
- **Per-request reads.** Every lane reads the Credential at each request: Run steps, compaction,
  titles, hosted search, decision, rerank, embedding.
- **Refresh.** Before expiry, one process refreshes under a lease. An exchange with an unknown
  outcome is never sent again, and the Credential then needs login.
- **401 recovery.** One new read or refresh, then one new send, before any output.
- **Redaction.** Each value from the store joins the protected set before its first use.
- **Commands.** `pnpm --filter api credential:<command>`: `login` (loopback, paste, or device code),
  `import` (from standard input), `status`, `disconnect`, `rotate-keys`.
- **BREAKING.** An `openai-codex` provider requires `credential` and rejects `key` and `accountId`.
  llame no longer reads `auth.json`.

## Decisions

Map decisions (all linked from the [#1825 brief](https://github.com/leon0399/llame/issues/1825)):
[unknown outcome](https://github.com/leon0399/llame/issues/2005#issuecomment-7262992807),
[storage](https://github.com/leon0399/llame/issues/1846#issuecomment-7233226214),
[encryption](https://github.com/leon0399/llame/issues/1847#issuecomment-7233485322),
[refresh](https://github.com/leon0399/llame/issues/1849#issuecomment-7233641952),
[references](https://github.com/leon0399/llame/issues/1850#issuecomment-7244285490),
[installation-wide use](https://github.com/leon0399/llame/issues/1858#issuecomment-7244496948),
[Codex route](https://github.com/leon0399/llame/issues/1859#issuecomment-7244568864),
[operator login](https://github.com/leon0399/llame/issues/1851#issuecomment-7244863215) and its
[redirect clarification](https://github.com/leon0399/llame/issues/1851#issuecomment-7245158556).
ADRs in [#1864](https://github.com/leon0399/llame/pull/1864):
[one store](https://github.com/leon0399/llame/blob/c56ce8b70c92f398884e0eb8ac9128fd486ea8c4/docs/adr/2026-11-20-one-credential-store-for-keys-and-logins.md),
[ordered keys](https://github.com/leon0399/llame/blob/c56ce8b70c92f398884e0eb8ac9128fd486ea8c4/docs/adr/2026-11-21-credentials-are-encrypted-with-an-ordered-key-list.md).

Spec grilling, 2026-11-29 ([record](https://github.com/leon0399/llame/issues/1825#issuecomment-7264165851)):

| Code                                                                                    | Decision                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| grilling Q1 B                                                                           | A stored `api-key` Credential works on every key-taking provider entry and every lane, also `decisionModels[]`, `rerankModels[]`, `embeddingModels[]`. `{credential:…}` only in `providers[].headers`.  |
| grilling Q2 A                                                                           | The owner-visible failure names the Credential and says that the operator must renew it. No command, account id, or token.                                                                              |
| grilling Q3 B                                                                           | Five implementation layers. Only codex-cutover is breaking.                                                                                                                                             |
| [#1850 revision](https://github.com/leon0399/llame/issues/1850#issuecomment-7275137067) | Replaces #1850 Q3-A. No declaration registry. Typed references name the Credentials, the consumer type sets the kind, and two kinds for one name fail validation. Commands operate on referenced names. |

Separate rerank and decision provider entries are [#2023](https://github.com/leon0399/llame/issues/2023),
outside this change.

Choices that the brief left to this proposal (details in design.md):

- Config names and shell names avoid the bare plural domain word (D3).
- Owner and MCP grants are flow-created, with no name and no config reference. They are keyed by scope and server resource or issuer (#1850 Q4, D1).
- Key format, key id, and table columns (D1, D2).
- Side lanes: decision and rerank give `unavailable`; embedding is transient. The 401 recovery is
  for language-model requests only (D5, D7).
- A timeout or HTTP 5xx after a possible refresh send means `needs login`, as #2005 requires (D6).
- A waiter uses a valid stored token after 60 s, else it fails as `unreachable` (D6).

- The Codex account id and all tokens are protected. Only `status` shows the account email (D2, D8).
- No import from `auth.json`. Paste completion is llame's own; Codex has none (D10).
- `originator=llame`. Task 4.6 proves a live login first (D9).

Deviations from the record:

- #1851 named an installation callback. Its clarification and the brief remove it for Codex: the
  Codex client id accepts only its loopback redirect.
- The research note says the login reads `expires_in`. Upstream Codex
  [reads only the three tokens](https://github.com/openai/codex/blob/4999d8167b3c3c3204e3fd2c32779740952c5e9c/codex-rs/login/src/server.rs#L702-L707)
  and uses the `exp` claim. This change follows upstream.
- `name` joins the associated data of the ciphertext (#1847 Q4 lists id, owner, service, kind).
  Then a swap of two names cannot send one key to another endpoint. Leo recorded this in the
  [encryption ADR](https://github.com/leon0399/llame/blob/c56ce8b70c92f398884e0eb8ac9128fd486ea8c4/docs/adr/2026-11-21-credentials-are-encrypted-with-an-ordered-key-list.md).
- `credential:status` and `credential:disconnect` start without a key (#1851 Q1 says commands use the keys). Status never decrypts; disconnect decrypts only to revoke when the key is present. Then the operator can delete a row whose key is lost. The same ADR
  records it.

## Capabilities

### New Capabilities

- `credential-store`: references and derived kinds, keys, startup key check, system table, encryption,
  row versions, per-request reads, protected values, failures, and the commands.
- `credential-refresh`: refresh before expiry, lease, durable exchange start, `needs login`,
  stale-write protection, and the 401 recovery.

### Modified Capabilities

| Capability                         | Requirement                                                              | Change                                                     |
| ---------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `subscription-access-openai-codex` | "Fixed direct inference transport"                                       | Token and account id from the Credential                   |
| `subscription-access-openai-codex` | "External credential lifecycle"                                          | **Removed**; the added Codex login requirements replace it |
| `instance-config`                  | "Provider list configuration"                                            | `credential` on each key-taking variant; Codex shape       |
| `instance-config`                  | "Configured credentials form one protected set"                          | The set grows                                              |
| `instance-config`                  | "A selected JSON document contributes its credential leaves"             | Example fixture                                            |
| `instance-config`                  | "Other settings are not members"                                         | No `accountId`                                             |
| `instance-config`                  | "Decision model catalog entries name a supported account"                | Key or Credential                                          |
| `provider-request-headers`         | "Header values are templates resolved at startup"                        | `{credential:…}` per request                               |
| `provider-request-headers`         | "Every language-model request carries the rendered headers"              | Side lanes render it too                                   |
| `decision-models`                  | "The resolved decision wire selects the endpoint"                        | `system-one` key or Credential                             |
| `rerank-models`                    | "A cohere-rerank provider speaks the rerank wire"                        | Credential is a key                                        |
| `opencode-go-provider`             | "Fixed transport for a key-only entry"                                   | Key or Credential                                          |
| `provider-api-selection`           | "Provider failures never carry a configured credential"                  | Codex scenario uses the token                              |
| `provider-failures`                | "A request that a wait cannot help fails at once"                        | One Credential recovery                                    |
| `durable-runs`                     | "Run failures are classified — infra retries, model failure is terminal" | Unusable Credential is `auth`                              |

Not modified, with the reading that keeps each one true:

| Requirement                                                                                                         | Reading                                                                               |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `instance-config` "Credential fields are members"                                                                   | Covers config keys; `credential-store` covers stored values                           |
| `instance-config` "Strict, closed schema…", "First-slice setting surface"                                           | `credentialStore` is a key that this consumer adds                                    |
| `instance-config` "Resolved secret values are never exposed"                                                        | Covers `credentialStore.keys`                                                         |
| `instance-config` "Optional operator config file"                                                                   | With no config file, the key check does not run                                       |
| `instance-config` "Embedding model catalog configuration"                                                           | A provider `key` can come from its Credential                                         |
| `decision-models` served-model, secret, and ranked-tool rules; `rerank-models` secrecy rule                         | "The resolved key" is the key of that request; older keys stay protected              |
| `provider-failures` "Every failed model request has one failure class", "The wire client assigns the failure class" | A Credential failure happens before the wire, and the new capabilities name its class |
| `search-embeddings` "Terminal failures are recorded…"                                                               | An unusable Credential and a 401 on a stored key are transient                        |
| `available-models` endpoint and "System model configuration is explicit"                                            | A missing Credential leaves the models listed; the reference is on the entry          |
| `bash-execution`, `background-jobs` redaction                                                                       | "The configured credential set" now grows                                             |
| `model-failover` groups                                                                                             | The recovery is not a request retry; a later `auth` is `access`                       |
| `subscription-access-openai-codex` data and cost rules                                                              | Hold for managed tokens                                                               |
| `mcp-tools` secret rule                                                                                             | MCP gets no Credential reference here                                                 |

## Impact

- Database: table `stored_credentials`, marker `app.credential_system`, one migration with a
  hand-added `FORCE ROW LEVEL SECURITY`.
- Config: schema, `llame-config.ts`, `config-loader.ts`, example config.
- Code: new `apps/api/src/credential-store/`; the model client factory and four chat wires; the
  decision, rerank, and embedding clients; `request-recovery.ts`; the protected-set readers.
- Docs: Codex page rewrite, a new Credentials page, `native-files.md`, `providers/routing.md`,
  `SPEC.md` section 14, the glossary if #1864 has not merged, one changeset.
- External: `auth.openai.com` authorize, token, device, and revoke endpoints.

## Non-Goals

Owner Credentials and BYOK (#18). MCP OAuth and installation callbacks (#1844). Claude login,
GitHub, Sign in with ChatGPT (#2002), quota display (#1357). A generic OAuth framework, plugin
registry, broker, keep-alive job, or token commands. Web login in Administration. Online key
retirement, KMS, generated key files. `{credential:…}` in MCP, web search, or web adapters. Import
from `auth.json`.

## Acceptance

- `credential:login codex` works with no llame user session. llame never reads or writes
  `auth.json`.
- A tool-capable Run continues past a token expiry and a new login without a restart.
- Against a fake authorization server, two processes send one refresh. An exchange with an unknown
  outcome is not sent again and gets `needs login`, unless its replacement is stored.
- A revoked grant fails the Run as `auth`. The owner sees the Credential name, and the log shows
  the command. A missing login blocks no other provider.
- No secret, key, code, account id, or address with a token reaches an owner error, a normal log,
  or model context.
- Config keys still work. An imported key serves chat, decision, rerank, and embedding requests,
  and a new key applies to the next request.
- Disconnect stops new uses and reports the revocation result apart from the local delete.
- Rotation moves every row to the first key, and a second run completes an interrupted run. An
  unknown key id stops startup.
- `key` or `accountId` on an `openai-codex` provider fails startup and names the field.
