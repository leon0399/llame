## MODIFIED Requirements

### Requirement: The resolved decision wire selects the endpoint

The resolved wire of a decision catalog entry MUST select its endpoint. The `system-one` wire MUST send `POST {base}/systemone`. The `openrouter-decisions` wire MUST send to the `/alpha/decisions` sibling of the API base of the account. A base that ends in `/v1` MUST have that segment replaced. Any other base MUST have `/alpha/decisions` appended. The client MUST first remove each `/` character at the end of the base. Both wires MUST send the same System One body with a bearer `key`. The account `type` MUST NOT select the endpoint. A `providers[]` entry of `type: "system-one"` MUST have the fields `id` and `baseUrl`, and a `key` or a `credential`. The optional `headers` field MUST accept the same interpolation as every other provider entry. A `key` or a `baseUrl` that resolves blank MUST fail startup. The message MUST name the entry and the field.

#### Scenario: A decision provider is configured

- **WHEN** `providers[]` holds an entry with `type: "system-one"`, a `key`, and a `baseUrl`
- **THEN** the entry serves the decision wire at `POST {baseUrl}/systemone`
- **AND** each request to that entry carries a bearer `key`

#### Scenario: A trailing slash does not duplicate the route separator

- **WHEN** `baseUrl` is `https://judge.example/v1/`
- **THEN** the request goes to `https://judge.example/v1/systemone`

#### Scenario: The key or the base URL resolves blank

- **WHEN** a `system-one` entry has a `key` or a `baseUrl` that interpolates to an empty value
- **THEN** startup fails
- **AND** the message names the entry and the field

#### Scenario: A decision provider sets headers

- **WHEN** a `system-one` entry sets `headers`
- **THEN** the entry resolves each value with the interpolation of every other provider entry

#### Scenario: An OpenRouter entry uses the default wire

- **WHEN** a decision entry names an `openrouter` account with the default base and declares no `wire`
- **THEN** each request goes to `https://openrouter.ai/api/alpha/decisions`

#### Scenario: An OpenRouter entry selects the System One route

- **WHEN** a decision entry names the same `openrouter` account and declares `wire: "system-one"`
- **THEN** each request goes to `https://openrouter.ai/api/v1/systemone`
- **AND** another entry on that account without a `wire` still goes to `https://openrouter.ai/api/alpha/decisions`

#### Scenario: Another account selects the OpenRouter route

- **WHEN** a decision entry names an `openai-completions` account with the base `https://proxy.example/v1` and declares `wire: "openrouter-decisions"`
- **THEN** each request goes to `https://proxy.example/alpha/decisions`

#### Scenario: A decision provider with a stored key

- **WHEN** a `system-one` entry has a `baseUrl` and a `credential` that names a stored `api-key` Credential
- **THEN** startup succeeds
- **AND** each request carries the stored key as its bearer token
