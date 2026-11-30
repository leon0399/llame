## MODIFIED Requirements

### Requirement: Provider list configuration

The config file MUST accept a top-level `providers` array of duplicable provider entries. Each entry MUST have a `type` that selects its shape. `id` MUST be a nonblank string that the operator chooses, and it MUST be unique in the array.

`type` MUST select the account profile and the routing defaults. The schema MUST accept `openai`, `anthropic`, `openrouter`, `opencode-zen`, `openai-responses`, `openai-completions`, `anthropic-messages`, `openai-codex`, `opencode-go`, `system-one`, and `cohere-rerank`. Every model catalogue MUST accept an optional `wire`. Its resolution and its supported combinations MUST follow `provider-api-selection`.

The vendor profiles `openai`, `anthropic`, `openrouter`, and `opencode-zen` MUST accept `{ id, type, key?, credential?, baseUrl?, billing?, headers? }`. Their API bases MUST default to `https://api.openai.com/v1`, `https://api.anthropic.com/v1`, `https://openrouter.ai/api/v1`, and `https://opencode.ai/zen/v1`, in that order. A supplied base MUST resolve nonblank. Credentials and headers MUST keep the interpolation and protection rules of the explicit wire profiles. Account metadata MUST stay server-only.

The `openai-responses` variant MUST accept `{ id, type, key?, credential?, baseUrl?, billing?, headers? }`, and `baseUrl` MUST default to the OpenAI API. The `openai-completions` variant MUST accept `{ id, type, key?, credential?, baseUrl, billing?, headers? }`, and `baseUrl` MUST be present. The `anthropic-messages` variant MUST accept `{ id, type, key?, credential?, baseUrl?, billing?, headers? }`, and `baseUrl` MUST default to the Anthropic API.

The `opencode-go` variant MUST accept `{ id, type, key?, credential?, billing?, headers? }` and MUST NOT accept another field. It MUST reject `baseUrl` and `accountId` at boot. It MUST set `key` or `credential`. Its `key` MUST be a string with `{env:…}` or `{path:…}` interpolation that resolves nonblank.

The `system-one` variant MUST accept `{ id, type, key?, credential?, baseUrl, billing?, headers? }`. It MUST reject `accountId`. It MUST set `key` or `credential`. Its `key` and `baseUrl` MUST be strings with `{env:…}` or `{path:…}` interpolation that resolve nonblank. The variant MUST NOT load as keyless.

The `cohere-rerank` variant MUST accept `{ id, type, key?, credential?, baseUrl?, billing?, headers? }`, and `baseUrl` MUST default to `https://api.cohere.com/v2`. It MUST reject `accountId`. Its `key` and `baseUrl` MUST accept `{env:…}` and `{path:…}`. A `key` that resolves to empty, with no `credential`, MUST mark it keyless. A keyless entry MUST set `baseUrl`. A present `baseUrl` that resolves blank MUST fail startup and name the field.

For `openai-responses`, `openai-completions`, and `anthropic-messages`, `key` and `baseUrl` MUST be strings with `{env:…}` or `{path:…}` interpolation. A `key` that resolves to empty, with no `credential`, MUST mark the provider **keyless**, with no credential. An empty resolution MUST keep the unset meaning.

Outside `openai-codex`, `credential` MUST name an installation Credential of the kind `api-key`, as `credential-store` derives it. An entry that sets both `key` and `credential` MUST fail startup and name the entry. An entry with `credential` MUST NOT be keyless. When another requirement names the `key` of an entry, it MUST mean the configured value or the value that `credential-store` reads for that request.

A duplicate `id` MUST fail startup and name the entry. A `type` outside the schema set MUST fail startup and name the entry.

The optional `billing` key on every variant follows the billing-mode requirement below. The optional `headers` key on every variant follows the `provider-request-headers` capability.

Resolved `key` values MUST NOT appear in logs, errors, or diagnostics. A load-time error on a provider field MUST name the entry by `id` and the field name, and MUST NOT show the resolved value.

The `openai-codex` variant MUST require `{ id, type, credential }` and can declare `billing` and `headers`. Its `credential` MUST name an installation Credential, which then has the kind `openai-codex`. It MUST reject `key`, `accountId`, and `baseUrl`, and startup MUST name the rejected field.

An embedding model entry MUST NOT reference an `openai-codex`, `opencode-go`, or `opencode-zen` provider. Other accounts need a supported embedding default or an explicit embedding wire.

#### Scenario: Duplicable providers of the same type coexist

- **WHEN** the file defines two providers of the same `type` with different ids
- **THEN** both load as different providers with their own `id`
- **AND** startup succeeds

#### Scenario: Unsupported provider type fails at boot

- **WHEN** a provider entry sets `type` to a value outside the schema set
- **THEN** startup fails and names the entry and the invalid `type`

#### Scenario: OpenAI-completions provider loads by shape

- **WHEN** the file defines a `type: "openai-completions"` provider with a `baseUrl` and a `key` that resolves to empty
- **THEN** it loads as a keyless provider for that base URL
- **AND** startup succeeds and contacts no endpoint

#### Scenario: OpenAI-completions provider requires a base URL

- **WHEN** the file defines a `type: "openai-completions"` provider with no `baseUrl`, or with a `baseUrl` that resolves to empty
- **THEN** startup fails and names the entry and the `baseUrl` field

#### Scenario: Anthropic provider loads by shape

- **WHEN** the file defines an `anthropic-messages` provider with no `baseUrl`
- **AND** another such provider has a non-Anthropic host and a `key` that resolves to empty
- **THEN** both load as different providers with their own `id`
- **AND** the first provider uses the Anthropic API, and the second provider stays keyless at its authored base URL
- **AND** startup succeeds and contacts no endpoint

#### Scenario: OpenCode Go provider loads by shape

- **WHEN** the file defines a `type: "opencode-go"` provider with a `key` that resolves nonblank
- **THEN** it loads as a provider with its `id` and its resolved key, and with no endpoint field of its own
- **AND** startup succeeds and contacts no gateway

#### Scenario: OpenCode Go provider rejects a base URL

- **WHEN** the file defines a `type: "opencode-go"` provider that also sets `baseUrl`
- **THEN** startup fails and names the configuration path of that field
- **AND** the entry never loads without the field, and no endpoint receives a request

#### Scenario: OpenCode Go provider requires a non-empty key

- **WHEN** the file defines a `type: "opencode-go"` provider with no `credential`, and its `key` is absent or resolves to empty through interpolation
- **THEN** startup fails and names the entry and the `key` field
- **AND** the provider never loads as keyless, because the gateway authenticates every request

#### Scenario: Keyless provider

- **WHEN** an `openai-completions` provider has `key: "{env:OLLAMA_API_KEY:-}"` and `OLLAMA_API_KEY` is unset
- **THEN** the provider loads as keyless
- **AND** startup succeeds

#### Scenario: Provider key is never exposed

- **WHEN** a provider `key` resolves to a credential
- **THEN** the resolved value appears in no log line, error, or diagnostic output
- **AND** an error about that entry names it by `id` and field, not by value

#### Scenario: Codex credentials resolve at startup

- **WHEN** a Codex provider sets `credential` to `codex`
- **THEN** each API process and worker process loads the entry at startup
- **AND** its provider is available through the model catalog, with no network authentication probe and no requirement for a stored login

#### Scenario: Missing or invalid Codex configuration

- **WHEN** a Codex entry has no `credential`, or sets `key`, `accountId`, or an endpoint field
- **THEN** startup fails with a diagnostic that names the field, and shows no resolved value and no file content

#### Scenario: Subscription provider cannot back embeddings

- **WHEN** an embedding model entry references a Codex provider
- **THEN** startup fails and identifies the unsupported provider binding

#### Scenario: Anthropic provider has no default embedding wire

- **WHEN** an embedding model entry references an `anthropic-messages` provider without an explicit `wire`
- **THEN** startup fails and identifies the unsupported model wire

#### Scenario: OpenCode Go provider cannot back embeddings

- **WHEN** an embedding model entry references an `opencode-go` provider
- **THEN** startup fails and identifies the unsupported provider binding
- **AND** no partial catalog applies

#### Scenario: System One provider loads by shape

- **WHEN** the file defines a `type: "system-one"` provider with a `key` and a `baseUrl` that resolve nonblank
- **THEN** it loads as a provider with its `id` for the System One decision wire
- **AND** startup succeeds and contacts no endpoint

#### Scenario: System One provider requires a key and a base URL

- **WHEN** the file defines a `type: "system-one"` provider with no `baseUrl`, with neither `key` nor `credential`, or with a field that resolves to empty
- **THEN** startup fails and names the entry and that field
- **AND** the provider never loads as keyless, because the endpoint authenticates every request

#### Scenario: System One provider rejects an account ID

- **WHEN** the file defines a `type: "system-one"` provider that also sets `accountId`
- **THEN** startup fails and names the configuration path of that field
- **AND** the entry does not load

#### Scenario: A rerank provider with an account id fails startup

- **WHEN** the file defines a `type: "cohere-rerank"` provider that also sets `accountId`
- **THEN** startup fails and names the entry and `accountId`

#### Scenario: A rerank provider base URL resolves blank

- **WHEN** a `cohere-rerank` entry sets `baseUrl` to `{env:RERANK_URL:-}` and the variable is unset
- **THEN** startup fails and names the entry and `baseUrl`
- **AND** no request goes to the default Cohere URL

#### Scenario: A provider with a Credential starts without its key

- **WHEN** an `openrouter` provider sets `credential` to `gw`, and the store holds no `gw` Credential
- **THEN** startup succeeds, and the entry is not keyless
- **AND** a request of that provider fails as `credential-store` defines

#### Scenario: A key and a Credential on one entry fail startup

- **WHEN** a provider entry sets both `key` and `credential`
- **THEN** startup fails and names the entry

### Requirement: Configured credentials form one protected set

At startup each API process and worker process MUST derive one set of configured credentials. The set MUST stay in process memory. After startup, llame MUST add only the values that `credential-store` names, and MUST NOT remove a member. llame MUST NOT serialize the set to an API, an event, a log, or model context. llame MUST NOT send it to a Machine or a remote host. llame sends values without the whitespace at their two ends. If that trimmed form of a member passes the gate, the trimmed form MUST also be a member.

#### Scenario: The set is never serialized

- **WHEN** a provider `key` resolves to `sk-canary-7Qx2Lm9Vb4Rt8Wn3` and an owner requests the model catalog or any other response from configuration
- **THEN** no response contains `sk-canary-7Qx2Lm9Vb4Rt8Wn3`

#### Scenario: A padded credential also counts trimmed

- **WHEN** a provider `key` resolves to `sk-canary-7Qx2Lm9Vb4Rt8Wn3` with two spaces at each end
- **THEN** the set contains the padded value and `sk-canary-7Qx2Lm9Vb4Rt8Wn3`

#### Scenario: The set never reaches a Machine or a remote host

- **WHEN** a run whose set holds `sk-canary-7Qx2Lm9Vb4Rt8Wn3` sends an `ssh://` command and a Machine command that do not contain it
- **THEN** neither request to the remote host nor request to the Machine contains `sk-canary-7Qx2Lm9Vb4Rt8Wn3`

#### Scenario: A stored value joins the set before its first use

- **WHEN** a worker process reads the stored key `sk-stored-7Qx2Lm9Vb4Rt8Wn3` for a request
- **THEN** the set of that process contains the key before the request is sent
- **AND** the key stays in the set after the operator replaces it

### Requirement: A selected JSON document contributes its credential leaves

A `{path:…|json:…}` substitution in a member position selects a document. Each credential-shaped string leaf of that document that passes the gate MUST be a member, whether or not the selected value passes. A name is credential-shaped when it contains, without regard to case, `authorization`, `cookie`, `credential`, `token`, `key`, `secret`, `passw`, or `signature`. Array elements under such a name count as leaves. The loader MUST read the leaves in the same file read that selects the value.

#### Scenario: A Codex auth document contributes its tokens

- **WHEN** an `openai-responses` provider's `key` is `{path:/run/secrets/codex-auth.json|json:/tokens/access_token}` and the access token is `at-7Qx2Lm9Vb4Rt8Wn3`. That file also holds `tokens.refresh_token` `rt-7Qx2Lm9Vb4Rt8Wn3`, `tokens.id_token` `id-7Qx2Lm9Vb4Rt8Wn3`, and a `last_refresh` timestamp
- **THEN** the set contains the access token, the refresh token, and the id token
- **AND** it does not contain the timestamp

#### Scenario: An array under a credential name contributes its elements

- **WHEN** the selected document holds `tokens.api_keys` as the array `["ak-7Qx2Lm9Vb4Rt8Wn3", "bk-7Qx2Lm9Vb4Rt8Wn3"]`
- **THEN** the set contains both elements

### Requirement: Other settings are not members

The set MUST NOT contain a provider `baseUrl`, a remote MCP `url`, or any part of either. It MUST NOT contain a substitution in a stdio `command` or `args`, or a literal header value. It MUST NOT contain the `yandex` `folderId` or a resolved `{session:…}` value. It MUST NOT contain the keyless placeholder. It MUST NOT contain a configuration value that the membership requirements do not name.

#### Scenario: URLs and their parts are not members

- **WHEN** a remote MCP `url` is the literal `https://mcp.example/mcp?apiKey=sk-canary-7Qx2Lm9Vb4Rt8Wn3&region=eu-west-1`. A provider `baseUrl` is `{env:GATEWAY_URL}` and `GATEWAY_URL` holds `https://gateway.example/v1?signature=gw-7Qx2Lm9Vb4Rt8Wn3`
- **THEN** the set contains no part of either URL

#### Scenario: A stdio command and args are not members

- **WHEN** a stdio MCP server's `command` is `{env:MCP_BIN}` and an `args` value is `{env:MCP_TOKEN}`, and those variables hold `mcp-bin-7Qx2Lm9Vb4Rt8Wn3` and `mcp-token-7Qx2Lm9Vb4Rt8Wn3`
- **THEN** the set contains neither value

#### Scenario: A literal header value is not a member

- **WHEN** a remote MCP server declares a literal `X-Api-Key` header whose value is `hdr-7Qx2Lm9Vb4Rt8Wn3`, and a literal `X-Region` header whose value is `eu-west-1`
- **THEN** the set contains neither value

#### Scenario: The account ID, session value, and folder ID are not members

- **WHEN** a remote MCP server declares the literal header `X-Account-Id: acct-7Qx2Lm9Vb4Rt8Wn3`, a header holds `{session:id}` with the value `sess-7Qx2Lm9Vb4Rt8Wn3`, and a `yandex` engine declares `folderId: folder-7Qx2Lm9Vb4Rt8Wn3`
- **THEN** the set contains none of those values

#### Scenario: Other interpolations are not members

- **WHEN** `knowledge.root` is `{env:KB_ROOT}`, a numeric configuration value is `{env:POOL_SIZE}`, and the `searxng` `baseUrl` is `{env:SEARXNG_URL}`
- **THEN** none of those resolved values is in the set

#### Scenario: A keyless provider contributes nothing

- **WHEN** a provider's `key` is omitted or resolves blank
- **THEN** no value from that provider's `key` is in the set. The keyless placeholder that llame sends on the wire is also not a member

### Requirement: Decision model catalog entries name a supported account

Each `decisionModels[].provider` MUST name a `providers[].id`. An unknown provider MUST fail startup and name its array-index `.provider` path. The entry MUST resolve a decision wire (`system-one` or `openrouter-decisions`). Its provider MUST have a nonblank account `key` or a `credential`. Unsupported routing MUST fail startup at the `.wire` path of the entry.

#### Scenario: An unknown decision model provider fails startup

- **WHEN** a `decisionModels` entry names a `provider` that `providers[]` does not define
- **THEN** startup fails and names `decisionModels[0].provider` for the first entry

#### Scenario: A decision model without a default or override fails startup

- **WHEN** a decision entry names an `openai-completions` provider and declares no wire
- **THEN** startup fails and names `decisionModels[0].wire` for the first entry
- **AND** no decision client is built

#### Scenario: A decision provider with a Credential starts

- **WHEN** a decision entry names an `openrouter` provider whose `credential` is `gw`
- **THEN** startup succeeds, and no decision request is sent at startup
