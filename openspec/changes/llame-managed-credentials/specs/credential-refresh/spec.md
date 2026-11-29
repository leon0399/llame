## Purpose

A refreshable Credential stays usable past access-token expiry in every API and worker process. llame never sends one rotating refresh token twice, and a refresh result never overwrites a newer login.

## ADDED Requirements

### Requirement: A request refreshes a Credential that expires soon

Before a request uses a refreshable Credential, llame MUST read it from the store. If its access token expires within 5 minutes, llame MUST refresh it before the request. llame MUST NOT refresh a Credential that no request needs. A scheduled job MUST NOT refresh a Credential.

#### Scenario: A Run spans the expiry of an access token

- **WHEN** a tool-capable Run continues after the access token of its Credential expires
- **THEN** the next step refreshes the Credential and sends the new access token
- **AND** the Run completes, and no process restarts

#### Scenario: An idle Credential is not refreshed

- **WHEN** no request uses a Credential for longer than its access-token lifetime
- **THEN** the token endpoint receives no refresh request for it

### Requirement: One process exchanges a refresh token at a time

Requests in one process MUST share one refresh of a Credential. A process without the refresh lease MUST NOT send the refresh request. It MUST wait at most 60 seconds and MUST then read the store again. llame MUST NOT hold a database transaction during the exchange.

#### Scenario: Two processes need a refresh at the same time

- **WHEN** an API process and a worker process each start a request with a Credential that expires within 5 minutes
- **THEN** the token endpoint receives one refresh request
- **AND** both requests send the new access token

#### Scenario: A waiter finds no new token

- **WHEN** a process waits 60 seconds for the refresh of a peer, and the stored access token has expired
- **THEN** its request fails with the failure class `unreachable` and gets the normal request retries

#### Scenario: A waiter uses a token that is still valid

- **WHEN** a process waits 60 seconds for the refresh of a peer, and the stored access token expires in 2 minutes
- **THEN** its request sends the stored access token

### Requirement: The start of an exchange is durable before the send

Before llame sends a refresh token, it MUST durably record that an exchange started for that Credential version. A failure that llame proves came before the send can retry, at most 3 times. After a possible send, llame MUST NOT send that refresh token again. This rule MUST also apply after a lease expiry and after a restart.

#### Scenario: The process stops after the send

- **WHEN** the lease holder stops after it sent the refresh request, and a peer later needs the Credential
- **THEN** the peer sends no refresh request for that version
- **AND** that version gets the state `needs login`

#### Scenario: A refused connection retries

- **WHEN** the first connection to the token endpoint is refused before llame sends the request, and the second connection succeeds
- **THEN** llame sends the refresh request on the second connection
- **AND** the token endpoint receives one refresh request

#### Scenario: A cancelled request does not force a login

- **WHEN** the owner cancels a Run while its request waits for a refresh that the process already sent
- **THEN** the refresh continues to its own timeout, and the Credential stores the replacement
- **AND** the state stays `active`

#### Scenario: A lease expires during a slow exchange

- **WHEN** the refresh lease expires while the holder still waits for the token endpoint
- **THEN** no other process sends that refresh token

### Requirement: An exchange with an unknown outcome needs login

llame MUST write a received replacement under the row-version rule. That write can retry for at most 60 seconds. If no replacement is written, that Credential version MUST get the state `needs login`. A peer MUST mark it only after the lease expired and 105 seconds passed since the exchange started. A timeout, a reset connection, or an HTTP 5xx answer after a possible send MUST have the same result.

#### Scenario: A server error after the send needs login

- **WHEN** the token endpoint answers a refresh request with HTTP 503
- **THEN** llame does not send that refresh token again
- **AND** the Credential version gets the state `needs login`

#### Scenario: A busy write recovers

- **WHEN** the database refuses the write of a received replacement two times and accepts the third write within 60 seconds
- **THEN** the Credential holds the replacement, and its state stays `active`

#### Scenario: A write that fails for 60 seconds needs login

- **WHEN** each write of a received replacement fails for 60 seconds
- **THEN** the Credential version gets the state `needs login`

### Requirement: A permanent refresh failure needs login

An answer that the provider defines as a permanent refresh failure MUST give the Credential version the state `needs login`. llame MUST then stop refresh of that version. Each later request MUST fail as `auth` until the operator logs in again. A new login MUST make the Credential usable without a restart.

#### Scenario: A reused refresh token needs login

- **WHEN** the token endpoint answers a refresh request with `refresh_token_reused`
- **THEN** the Credential gets the state `needs login`, and the request fails as `auth`
- **AND** a later request sends no refresh request

#### Scenario: A login after needs login

- **WHEN** the operator logs in again to a Credential with the state `needs login`
- **THEN** the next request uses the new login, and no process restarts

### Requirement: A newer stored version wins

A refresh result MUST NOT overwrite a version that another process, a login, or a disconnect wrote. The process MUST then use the stored version, or fail as `auth` when no Credential is stored. A `needs login` mark MUST NOT overwrite a newer version.

#### Scenario: A login replaces the Credential during a refresh

- **WHEN** the operator logs in while a refresh of the old version waits for the token endpoint
- **THEN** the refresh result does not overwrite the new login
- **AND** the next request uses the new login

#### Scenario: An unknown outcome does not mark a new login

- **WHEN** an exchange of version 3 has an unknown outcome after a login wrote version 4
- **THEN** version 4 keeps the state `active`

### Requirement: An authentication rejection gets one Credential recovery

When a language-model request with a stored Credential fails with HTTP 401, llame MUST read the Credential again. If its value differs from the rejected value, llame MUST send the request again with it. Else, for a refreshable Credential, llame MUST refresh once and send again. A request MUST get at most one recovery.

#### Scenario: A peer already refreshed

- **WHEN** a request fails with HTTP 401, and the store holds an access token that a peer refreshed
- **THEN** llame sends the request again with the stored token and sends no refresh request

#### Scenario: A refresh after the rejection

- **WHEN** a request fails with HTTP 401, and the store still holds the rejected access token
- **THEN** llame refreshes the Credential once and sends the request again with the new token

#### Scenario: A second rejection fails as auth

- **WHEN** the request after a recovery also fails with HTTP 401
- **THEN** the request fails with the failure class `auth`

#### Scenario: A static key with no newer value fails at once

- **WHEN** a request with an `api-key` Credential fails with HTTP 401, and the stored key is the rejected key
- **THEN** the request fails with the failure class `auth` and is not sent again

### Requirement: A recovery never repeats output or a tool call

llame MUST recover a request only when that send delivered no output and started no tool call. Otherwise the request MUST fail as `auth`. The recovery MUST NOT count as a request retry.

#### Scenario: A rejection after output fails as auth

- **WHEN** a streamed request fails with HTTP 401 after its first text delta
- **THEN** the request fails with the failure class `auth`
- **AND** llame does not refresh or send it again

### Requirement: A refresh runs apart from the request that needs it

A refresh MUST NOT stop when the request that started it stops. A cancelled Run, a first-token deadline, or another request abort MUST end only the wait of that request. The exchange MUST end only at its own timeout of 45 seconds.

#### Scenario: A first-token deadline during a refresh

- **WHEN** a request reaches its first-token deadline while the refresh that it started waits for the token endpoint
- **THEN** the request fails under its own rules, and the refresh stores its replacement
