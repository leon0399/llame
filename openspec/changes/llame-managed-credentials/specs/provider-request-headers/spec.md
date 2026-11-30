## MODIFIED Requirements

### Requirement: Header values are templates resolved at startup

A header string MUST resolve `{env:…}` and `{path:…}` once at startup under the interpolation rules of `instance-config`. It MUST render `{session:id}` per request, except for `system-one` and `cohere-rerank`. For those two types, an authored `{session:id}` MUST fail startup and name the provider id and the header. A provider header MUST render `{credential:<name>}` per request with the stored key of that `api-key` Credential. Any other `{name:…}` token MUST fail startup and name the path. An empty render MUST send no operator value or default value for that header. The system MUST NOT scan interpolated output again for `{session:id}` or `{credential:…}`.

#### Scenario: Interpolation and the variable combine

- **WHEN** a value is `"{env:DEPLOY}:{session:id}"` on a chat provider and `DEPLOY` is `prod`
- **THEN** a main-lane request for Chat `c1` carries the value `prod:c1`

#### Scenario: Interpolated text is not rescanned

- **WHEN** a value is `"{env:TAG}"` and `TAG` resolves to `{session:id}`
- **THEN** requests carry that literal text

#### Scenario: An unknown variable fails startup

- **WHEN** a value contains `{sesion:id}`
- **THEN** startup fails and names the header path
- **AND** the system never sends the token without a change

#### Scenario: An empty value omits the header

- **WHEN** `TAG` is unset and `"{env:TAG:-}"` defines a header that the client does not set
- **THEN** requests carry no header of that name

#### Scenario: A Credential placeholder renders the current key

- **WHEN** a provider header is `"X-Api-Key": "{credential:gw}"`, and the operator imports a new key for `gw` between two requests
- **THEN** the first request carries the old key, and the second request carries the new key
- **AND** no process restarts

#### Scenario: A Credential placeholder without a stored key

- **WHEN** a provider header is `"X-Api-Key": "{credential:gw}"`, and the store holds no `gw` Credential
- **THEN** the request fails with the failure class `auth` and is not sent

### Requirement: Every language-model request carries the rendered headers

Every language-model request of a provider client MUST carry the effective header map of the entry, rendered for that request. This rule covers streaming requests and structured-generation requests, and also compaction and title generation. llame MUST NOT put rendered headers in model context, persisted message parts, or owner-visible output. Embedding, decision, and rerank requests MUST carry the nonempty headers of the same account map. They MUST render `{credential:…}` per request and MUST omit each header with a session placeholder, because those calls have no Chat identity.

#### Scenario: A configured custom header reaches the provider

- **WHEN** an `openai-completions` entry declares `"headers": { "x-litellm-tags": "llame" }`
- **THEN** its streaming and structured requests both carry `x-litellm-tags: llame`

#### Scenario: A rerank request renders a Credential header

- **WHEN** a `cohere-rerank` entry declares `"headers": { "X-Api-Key": "{credential:gw}" }`, and the operator imports a new key for `gw` after startup
- **THEN** the next rerank request carries the new key in `X-Api-Key`
