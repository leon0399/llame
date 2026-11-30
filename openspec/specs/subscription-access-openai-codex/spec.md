# subscription-access-openai-codex

## Purpose

Enable a personal operator's ChatGPT/Codex subscription as a system model provider while llame retains durable execution and owner isolation.

## Requirements

### Requirement: Fixed direct inference transport

The system MUST execute `openai-codex` models against `https://chatgpt.com/backend-api/codex/responses`. Each request MUST send the access token and the account id of the provider's Credential, as `credential-store` reads them for that request. The system MUST stream Responses with provider storage disabled. It MUST reject redirects. It MUST NOT fall back to another provider, a paid API, or a provider-owned executor.

#### Scenario: Operator-chosen provider identity

- **WHEN** a Codex model is selected under any valid provider id that the operator chose
- **THEN** execution uses the Codex transport and the model's configured provider model id
- **AND** catalog responses show only the public model metadata, never connection or account details

#### Scenario: Redirect response

- **WHEN** the endpoint returns a redirect
- **THEN** the request fails, and the system sends no credential to the redirect destination

### Requirement: Preserve llame execution semantics

The provider MUST keep the effective instructions of llame, its authorized tools,
and the ordered tool calls and results. It MUST keep the condensed reasoning
summaries that the provider returns. It MUST also keep the persisted effort, cancellation, and the
execution bounds. It MUST persist the SDK `reasoningSummary: "auto"` display text
as `reasoning` parts under the `reasoning-output` contract. With those parts, it
MUST persist the opaque provider metadata that the Responses wire returns. This
metadata is the reasoning item id on each part of that item. It also includes the
encrypted reasoning of the item, on the one part to which the adapter attaches
it. The system MUST NOT copy
the encrypted reasoning to the other parts of the item. The provider metadata of
text and tool parts persists under `turn-replay`. All this metadata MUST replay
only to the provider, on requests for the same Chat that the model rule of
`reasoning-output` allows. It MUST NOT reach owner-visible output, markdown
export, search, public shares, logs, telemetry, or errors. Opaque provider state
that is not bound to a persisted part MUST stay transient. The provider MUST
support compaction through the same transport, with the source-model and effort
semantics of compaction. A meaningful request feature that it cannot carry MUST
fail explicitly, and the system MUST NOT discard it silently.

#### Scenario: Authorized multi-step Run

- **WHEN** a model requests an available tool and continues after its result
- **THEN** llame authorizes and executes the tool under the bound owner and Run
- **AND** the continuation uses the ordered result and the prompt and history contract

#### Scenario: Cancel inference

- **WHEN** the owner cancels an active streaming Run
- **THEN** the provider stream stops, and the Run settles under the cancellation and tool-effect rules
- **AND** no replacement Run starts

#### Scenario: Compaction

- **WHEN** a Codex-backed source Run requires compaction
- **THEN** compaction uses the Codex transport and the persisted effort of the source model
- **AND** persisted usage names the model that executed it, under the compaction contract

#### Scenario: Optional title failure

- **WHEN** a configured Codex title call is not supported or fails
- **THEN** the optional title fallback and failure behavior applies, and the completed answer stays valid
- **AND** title requests carry no effort from the Run and never fall back to another provider

#### Scenario: Encrypted reasoning survives with its part

- **WHEN** a Codex-backed Run receives a reasoning summary whose Responses item carries an id and encrypted content
- **THEN** the persisted reasoning part carries them as opaque provider metadata
- **AND** a later request of the same Chat on the same model replays them with the part, and no owner-facing surface shows them

### Requirement: Contain credential and owner data

The system SHALL keep credentials, account IDs, and resolved host paths out of persisted history, message parts, Run records, receipts, errors, owner/public output, model context, logs, and telemetry. Sanitization SHALL occur before any durable write or owner-visible event. Upstream failures SHALL be sanitized without exposing raw response bodies or authorization headers. Startup diagnostics SHALL follow the existing operator interpolation error contract. System catalog visibility SHALL retain the existing authenticated instance policy; it SHALL NOT grant access to another owner's Chats, Runs, or tool data.

#### Scenario: Another owner accesses execution data

- **WHEN** an authenticated second owner attempts to read or mutate the first owner's Chat, Run, or owner-scoped tool data using the same system model
- **THEN** existing datastore authorization denies access without leaking that data

#### Scenario: Upstream error contains secrets

- **WHEN** an upstream failure echoes credential, account, or request details
- **THEN** owner events, persisted errors, logs, and telemetry contain only sanitized diagnostics

### Requirement: Manual model metadata and unknown cost

The system MUST use the operator-authored catalog without discovery or automatic API-price
substitution. When `pricingUsdPer1M` is omitted, it MUST record available token usage and latency.
The dollar cost then stays unknown under the `costUsd: null` contract. A subscription quota failure
MUST have the failure class `quota_exhausted` or `billing`, and an authentication failure MUST have
the class `auth`. A usage limit with a reset time can make the Run wait, as `quota-wait` defines. A
quota failure MUST NOT trigger a paid fallback.

#### Scenario: Unpriced subscription model

- **WHEN** a configured subscription model without pricing completes a request
- **THEN** available usage and latency are recorded and dollar cost is null rather than zero

#### Scenario: Subscription limit

- **WHEN** the provider rejects inference with `usage_limit_reached` and an `error.resets_at` one day away
- **THEN** the Run enters `awaiting_quota` with that reset time, and its diagnostic stays sanitized
- **AND** no claim of zero cost or automatic paid fallback is made

#### Scenario: A plan without the model

- **WHEN** the provider rejects inference with `usage_not_included`
- **THEN** the Run fails with the failure class `billing`, and it does not wait

### Requirement: Codex requests use the managed login

An `openai-codex` provider entry MUST take its access token and account id from its Credential at each request. That provider entry and the Credential commands MUST NOT read or write the Codex CLI `auth.json` file. A Run MUST continue past access-token expiry without a restart. A rejected access token MUST follow the Credential recovery of `credential-refresh`.

#### Scenario: The Codex CLI file is untouched

- **WHEN** the operator logs in, and llame later refreshes the Credential and serves Runs
- **THEN** llame opens no file of the Codex CLI

#### Scenario: A tool-capable Codex Run spans expiry

- **WHEN** a Codex Run calls a tool, and the access token expires before the next step
- **THEN** the next step and a title request of the same Chat send the refreshed token
- **AND** the Run completes without a restart

### Requirement: The operator logs in to Codex through the loopback redirect

The login command MUST use PKCE with `S256`, a new state, and the Codex client id. It MUST listen on `127.0.0.1` port 1455, or on port 1457 when 1455 is busy. It MUST accept a callback only on `/auth/callback` with the state of its own attempt. The attempt MUST expire after 10 minutes.

#### Scenario: A local login completes

- **WHEN** the operator runs `credential:login codex` and approves the login in a browser on the same host
- **THEN** the command stores the Credential and reports success

#### Scenario: A callback with another state is refused

- **WHEN** the loopback listener receives a callback with a state that its attempt did not create
- **THEN** the command exchanges no code, and the store does not change

#### Scenario: An expired attempt is refused

- **WHEN** a callback arrives 10 minutes after its attempt started
- **THEN** the command exchanges no code and reports that the attempt expired

### Requirement: A remote operator pastes the redirect address

While the login command waits, it MUST accept the full redirect address on standard input. The host, the bound port, the path, and the state MUST be those of its own attempt. The command MUST then exchange the code with the redirect address of the attempt, without a query.

#### Scenario: A pasted address completes a remote login

- **WHEN** the browser of the operator cannot reach the API host, and the operator pastes the redirect address from the browser
- **THEN** the command exchanges the code and stores the Credential

#### Scenario: A pasted address with another port is refused

- **WHEN** the listener is bound to port 1455, and the operator pastes a redirect address with port 1457
- **THEN** the command exchanges no code, and the store does not change

#### Scenario: A pasted address of another attempt is refused

- **WHEN** the operator pastes a redirect address whose state another attempt created
- **THEN** the command exchanges no code, and the store does not change

### Requirement: The operator can log in with a device code

With the device option, the login command MUST request a user code. It MUST show the user code and the verification address. It MUST poll at the interval of the provider for at most 15 minutes. It MUST exchange the code with the verifier of the poll answer and the device redirect address of the provider. If the provider says that device login is not enabled, the command MUST stop with that message and MUST NOT start another flow.

#### Scenario: A device login completes

- **WHEN** the operator runs `credential:login codex --device` and enters the user code at the verification address
- **THEN** the command stores the Credential

#### Scenario: Device login is not enabled

- **WHEN** the provider answers the user-code request with HTTP 404
- **THEN** the command stops and says that device login is not enabled for the account
- **AND** it opens no loopback listener

### Requirement: A Codex login stores the tokens and the account id

A successful exchange MUST store the access token, the refresh token, and the id token. The account id MUST come from the `chatgpt_account_id` claim of the id token. The expiry MUST come from the `exp` claim of the access token. An answer without them MUST fail the login and store nothing. A login MUST replace a stored Credential under the row-version rule.

#### Scenario: An answer without an account id fails the login

- **WHEN** the token answer holds an id token without the `chatgpt_account_id` claim
- **THEN** the login fails, and the store does not change

#### Scenario: A login replaces a Credential that needs login

- **WHEN** the operator logs in to a Credential with the state `needs login`
- **THEN** the stored version increments, and the state becomes `active`

### Requirement: Codex refresh uses the Codex token endpoint

A Codex refresh MUST send one JSON `refresh_token` grant with the Codex client id to `https://auth.openai.com/oauth/token`. A token that the answer omits MUST keep its stored value. HTTP 401, HTTP 400 with `invalid_grant`, `refresh_token_expired`, `refresh_token_reused`, and `refresh_token_invalidated` MUST be permanent failures.

#### Scenario: An answer without a new refresh token

- **WHEN** a refresh answer holds a new access token and no refresh token
- **THEN** the Credential keeps its stored refresh token with the new access token

#### Scenario: An invalid grant is permanent

- **WHEN** the token endpoint answers HTTP 400 with the error `invalid_grant`
- **THEN** the Credential gets the state `needs login`

### Requirement: Disconnect revokes the Codex grant

Disconnect of an `openai-codex` Credential MUST delete it, then send its refresh token to `https://auth.openai.com/oauth/revoke`. The command MUST report the revocation as confirmed only after a success answer.

#### Scenario: Revocation fails after a local delete

- **WHEN** the revoke endpoint is unreachable during disconnect
- **THEN** the command reports that the local Credential is deleted and the revocation is not confirmed
- **AND** the command exits with a failure status

### Requirement: Login material stays in the interactive command

llame MUST show the authorization address and the user code only in the output of the interactive login command. llame MUST NOT write an authorization code, a state, a verifier, a token, or an address that holds a token to a log. The store MUST keep tokens only in the encrypted payload.

#### Scenario: A failed exchange logs no login material

- **WHEN** the token endpoint rejects an authorization code
- **THEN** the failure message and the log hold no code, state, verifier, or token
