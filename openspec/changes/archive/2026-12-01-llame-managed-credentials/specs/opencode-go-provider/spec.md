## MODIFIED Requirements

### Requirement: Fixed transport for a key-only entry

An `opencode-go` provider entry MUST execute the model's resolved wire under `provider-api-selection`. It MUST send each request to the endpoint that llame's code fixes, with the entry's own credential. The entry MUST accept no destination from the operator. It declares a `key` or a `credential`, and no endpoint field. A configuration that supplies an endpoint field MUST fail at boot. A `key` MUST resolve once at startup through the interpolation contract. A `credential` MUST resolve at each request, as `credential-store` defines. The credential MUST NOT appear in a log, an error, a telemetry record, model context, or owner-visible output. A `key` that resolves empty with no `credential` MUST fail startup and name the entry and the field. The gateway authenticates every request, so a keyless Go entry is not a usable configuration. The client MUST reject redirects, so neither the credential nor the session header follows a redirect off the fixed endpoint. Startup MUST contact no endpoint and MUST NOT validate the eligibility of a model. An ambient environment variable MUST NOT move or authenticate a request.

#### Scenario: An entry boots from its key alone

- **WHEN** an operator declares an `opencode-go` provider with a `key` that resolves nonblank
- **THEN** the entry loads, and its models are executable against the fixed endpoint
- **AND** no other field is necessary to construct it

#### Scenario: The fixed endpoint is used whatever the entry is named

- **WHEN** a model resolves to an `opencode-go` provider whose `id` is any value that the operator chose
- **THEN** the request goes to the endpoint that llame's code fixes
- **AND** no `id`, ambient environment variable, or configuration value moves it

#### Scenario: A destination field fails at boot

- **WHEN** an `opencode-go` entry declares a `baseUrl` or any other endpoint field
- **THEN** startup fails and names the configuration path of that field
- **AND** no request goes to a substituted destination

#### Scenario: A missing credential fails at boot

- **WHEN** an `opencode-go` entry has no `credential`, and its `key` is absent or resolves to empty through interpolation
- **THEN** startup fails, names the entry and the field, and shows no resolved value
- **AND** the entry does not load as keyless

#### Scenario: No endpoint is contacted at startup

- **WHEN** an installation with a valid `opencode-go` entry starts
- **THEN** startup completes, and llame does not contact the gateway
- **AND** an unreachable endpoint or an invalid credential shows at request time, not at boot

#### Scenario: A redirect is not followed

- **WHEN** the fixed endpoint answers a request with a redirect
- **THEN** the request fails, and llame sends neither the credential nor the session header to the redirect destination

#### Scenario: An entry with a Credential uses the stored key

- **WHEN** an `opencode-go` entry sets `credential` to a stored `api-key` Credential
- **THEN** startup succeeds without the stored key
- **AND** each request to the fixed endpoint carries the key that the store holds at that request
