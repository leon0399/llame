## MODIFIED Requirements

### Requirement: Fixed direct inference transport

The system MUST execute `openai-codex` models against `https://chatgpt.com/backend-api/codex/responses`. Each request MUST send the access token and the account id of the provider's Credential, as `credential-store` reads them for that request. The system MUST stream Responses with provider storage disabled. It MUST reject redirects. It MUST NOT fall back to another provider, a paid API, or a provider-owned executor.

#### Scenario: Operator-chosen provider identity

- **WHEN** a Codex model is selected under any valid provider id that the operator chose
- **THEN** execution uses the Codex transport and the model's configured provider model id
- **AND** catalog responses show only the public model metadata, never connection or account details

#### Scenario: Redirect response

- **WHEN** the endpoint returns a redirect
- **THEN** the request fails, and the system sends no credential to the redirect destination

## REMOVED Requirements

### Requirement: External credential lifecycle

**Reason**: llame now owns the Codex login, its storage, and its refresh. The startup snapshot from the Codex CLI's `auth.json` and the restart after reauthentication no longer apply.

**Migration**: Declare an `openai-codex` Credential in `credentialStore.entries`, set the provider's `credential` to its name, remove `key` and `accountId`, and run `pnpm --filter api credential:login <name>`. The requirements "Codex requests use the managed login" through "Disconnect revokes the Codex grant" replace this one.

## ADDED Requirements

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

Disconnect of an `openai-codex` Credential MUST delete it, then send its refresh token to `https://auth.openai.com/oauth/revoke`. The command MUST report the revocation as confirmed only after a success answer. A login that replaces a Credential MUST revoke the replaced refresh token in the same way.

#### Scenario: Revocation fails after a local delete

- **WHEN** the revoke endpoint is unreachable during disconnect
- **THEN** the command reports that the local Credential is deleted and the revocation is not confirmed
- **AND** the command exits with a failure status

### Requirement: Login material stays in the interactive command

llame MUST show the authorization address and the user code only in the output of the interactive login command. llame MUST NOT write an authorization code, a state, a verifier, a token, or an address that holds a token to a log. The store MUST keep tokens only in the encrypted payload.

#### Scenario: A failed exchange logs no login material

- **WHEN** the token endpoint rejects an authorization code
- **THEN** the failure message and the log hold no code, state, verifier, or token
