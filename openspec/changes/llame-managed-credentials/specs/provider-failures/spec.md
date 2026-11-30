## MODIFIED Requirements

### Requirement: A request that a wait cannot help fails at once

A send that fails as `billing`, `model_not_found`, `auth`, `context_overflow`, `invalid_request`, `content_policy`, or `unknown` MUST NOT get a request retry. A `quota_exhausted` failure without a reset time MUST NOT get one either. An `auth` failure of a request with a stored Credential can get the one Credential recovery of `credential-refresh`. That recovery MUST NOT count as a request retry.

#### Scenario: An authentication failure is not sent again

- **WHEN** an endpoint answers a request of a provider with a configured `key` with HTTP 401
- **THEN** the request fails at once with the failure class `auth`

#### Scenario: A Credential recovery is not a request retry

- **WHEN** a request with a stored Credential fails with HTTP 401, recovers, and then fails with HTTP 503 eleven times
- **THEN** the request fails with the failure class `overloaded` after 12 sends
