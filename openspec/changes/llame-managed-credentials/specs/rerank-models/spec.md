## MODIFIED Requirements

### Requirement: A cohere-rerank provider speaks the rerank wire

A `providers[]` entry of `type: "cohere-rerank"` MUST serve the Cohere v2 rerank wire. Each request MUST go to `POST {baseUrl}/rerank`. The request body MUST hold `model`, `query`, and `documents`. When the entry has a `key` or a `credential`, each request MUST carry that key as a bearer token. A keyless entry MUST send no `Authorization` header unless its operator header map sets one. Each request MUST carry the effective header map of the entry. The client MUST NOT read a credential from the process environment.

#### Scenario: A rerank provider is configured

- **WHEN** `providers[]` holds a `cohere-rerank` entry with a `key` and the `baseUrl` `https://openrouter.ai/api/v1`
- **THEN** each request goes to `https://openrouter.ai/api/v1/rerank`
- **AND** each request carries a bearer `key`

#### Scenario: A self-hosted reranker needs no key

- **WHEN** a `cohere-rerank` entry has no `key`, no `credential`, and the `baseUrl` `http://infinity:7997`
- **THEN** startup succeeds
- **AND** each request goes to `http://infinity:7997/rerank` without an `Authorization` header
- **AND** a `COHERE_API_KEY` in the process environment is not sent

#### Scenario: The default endpoint needs a key

- **WHEN** a `cohere-rerank` entry has no `baseUrl` and no `credential`, and its `key` is absent or resolves blank
- **THEN** startup fails and names the entry and the field `key`

#### Scenario: A rerank provider with a stored key at the default endpoint

- **WHEN** a `cohere-rerank` entry has no `baseUrl` and a `credential` that names a declared `api-key` Credential
- **THEN** startup succeeds, and each request carries the stored key that the store holds at that request
