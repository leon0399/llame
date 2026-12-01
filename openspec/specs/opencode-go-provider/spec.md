# opencode-go-provider

## Purpose

Execute OpenCode Go's subscription models through each model's resolved
wire under llame's existing configuration, execution, telemetry,
and failure contracts. Destination selection, the operator-owned configuration
posture, credential non-disclosure, and the transport-neutral Chat identity are
owned by `provider-api-selection` and `instance-config`; this capability
specifies only what the Go gateway adds: a fixed destination for a key-only
entry, the conversation identity every request must carry including auxiliary
calls, client self-identification, the resolved wire's cache behavior,
the failure boundary with its accepted upstream shapes, unknown cost unless
the operator declares pricing, and the operator runbook.

## Requirements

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

### Requirement: The provider identifies itself as `opencode-go` and uses the resolved wire's options

A model client built for an `opencode-go` entry SHALL report `opencode-go` as its provider identifier in run events, telemetry, and model metadata, not the name of the wire module it is composed over. The operator's `models[].providerOptions` SHALL use the resolved wire's namespace, precedence, reserved paths, defaults, and invariants under `provider-api-selection`. For Chat Completions, the adapter SHALL derive its namespace from `opencode-go`; Responses and Messages SHALL retain their existing wire namespaces.

#### Scenario: Runs record the Go provider identifier

- **WHEN** a run executes through an `opencode-go` model
- **THEN** its run events and telemetry name the provider `opencode-go`
- **AND** the wire module's own name does not appear as the provider

#### Scenario: Operator options reach the adapter under the Go namespace

- **WHEN** an `opencode-go` Chat Completions model entry declares `providerOptions`
- **THEN** the request carries them under the namespace the adapter derives from `opencode-go`
- **AND** a reserved Chat Completions path in that object is stripped before composition

### Requirement: Every request for a Chat carries its session identity

The client SHALL send the Chat's identity as the gateway's session header on
every language-model request it makes, including requests that are not the
conversation's main turn: the Chat's own identifier, sent verbatim, for the
main turn and for compaction, and the Chat's identifier under a `title:` prefix
for title generation. The value SHALL be the same for every request that
belongs to the same lane of the same Chat, and SHALL remain stable across
retries, worker restarts, compaction, and model switches within that Chat.
Because the identity is required on the model-client input contract, no
fallback value exists and no request can be made without it. The identity SHALL
NOT be treated as a secret; it is the Chat's own identifier, which llame already
records, and it SHALL NOT reach model context or persisted message parts and
SHALL add nothing to owner-visible output.
An operator header map value for the session header replaces this value for
that entry's requests (`provider-request-headers`).

#### Scenario: The main turn carries the Chat identity

- **WHEN** a run streams its main turn through an `opencode-go` provider whose header map does not override the session header
- **THEN** the request carries the Chat's identifier in the session header
- **AND** the gateway accepts the request without a missing-session rejection

#### Scenario: Compaction carries the conversation's own identity

- **WHEN** a source-model compaction request is made for a Chat on the same provider whose header map does not override the session header
- **THEN** it carries the same session value as that Chat's main turn
- **AND** the summarization request can reuse the conversation's prefix identity

#### Scenario: Title generation carries the title lane

- **WHEN** the title service generates a title through an `opencode-go` provider whose header map does not override the session header
- **THEN** the request carries the Chat's identifier under the `title:` prefix
- **AND** a title failure leaves the completed answer unaffected under the existing title contract

#### Scenario: The identity survives a retry, a restart, and a compaction

- **WHEN** the same Chat's turn is retried, executed by a restarted worker, or preceded by a compaction through an entry whose header map does not override the session header
- **THEN** each request carries the same session value for that lane
- **AND** no request mints a new identity for an existing Chat

### Requirement: Requests identify llame as the client

The client SHALL send llame's product `User-Agent` as `provider-api-selection`
requires of every provider, and SHALL additionally send the gateway's client
header naming llame. It SHALL NOT send the gateway's request-identifier or
project headers unless the entry's operator header map adds them, and llame's
own values SHALL NOT claim another product's client identity. An operator
header map value replaces either identity header for that entry's requests.
Neither default value is a credential and neither carries owner, Chat, tenant,
or credential data.

#### Scenario: Both identity headers are sent

- **WHEN** a language-model request is made through an `opencode-go` provider whose header map names neither identity header
- **THEN** it carries llame's `User-Agent` and the gateway client header naming llame
- **AND** the gateway can attribute the request to llame

#### Scenario: No other gateway header is invented

- **WHEN** the request headers llame sends to the gateway for an entry that declares no `headers` map are inspected
- **THEN** no request-identifier, project, or `x-session-affinity` header is present
- **AND** the only Chat-derived headers are the gateway session header and the default `X-Session-Id`
- **AND** no header value names a different product

### Requirement: Cache behavior follows the resolved wire

The client SHALL retain the resolved wire's cache defaults and operator
overrides under `provider-api-selection`. The Go wrapper SHALL add no
cache-breakpoint markers or cache controls of its own. Messages requests SHALL
therefore retain the Messages wire's default ephemeral cache control unless
the operator removes it. A request that observes no cache hit SHALL remain
a successful request.

#### Scenario: A request carries no cache control

- **WHEN** a language-model request is rendered for an `opencode-go` Chat Completions model without operator cache options
- **THEN** it carries no cache-control field and no cache-breakpoint marker authored by llame

#### Scenario: Messages retains its cache default

- **WHEN** a Go model selects Messages without an operator cache override
- **THEN** its requests carry the Messages wire's default ephemeral cache control
- **AND** an operator `cacheControl: null` removes that default

#### Scenario: A reused prefix is served from the gateway's cache

- **WHEN** a Chat repeats a stable prefix within the gateway's cache window under the same session identity
- **THEN** the gateway reports the reuse in the usage it returns, where it exposes such a count
- **AND** llame records the reported usage as it does for any other provider

#### Scenario: No cache hit is not a failure

- **WHEN** a request is not served from the gateway's cache
- **THEN** the run completes normally
- **AND** the absence of a cache hit is not reported as an error

### Requirement: Upstream failures are mirrored under the existing contract

The provider MUST surface gateway failures under the resolved wire's existing
failure contract in `provider-api-selection`, with credential redaction and
no fallback to another route.

For Chat Completions, the request's failure message MUST be the gateway's parsed error message. That
message applies whether the message arrives on a failure response or inside
the response stream. The request retries of `provider-failures` apply
first, and the SDK makes no retry. The run MUST show that message to the owner whose run failed and record
it.

The failure response's body and headers, the request body, and the credential
MUST NOT reach owner output, the persisted run, logs, or telemetry. A
non-redirect failure body that is not the gateway's envelope MUST surface as
the HTTP status text. A redirect response MUST surface as that contract's fixed
redirect text. A stream event that is not JSON or does not match the wire's
chunk shape MUST surface as that contract's fixed unreadable-event text. The
same rule applies to an event that carries an error value without a string
message. Those texts MUST NOT contain the redirect's `Location` value or the
event's content.

The parsed message can name request values that the gateway chose to echo,
except a configured credential. llame MUST redact that credential
(`provider-api-selection`, "Provider failures never carry a configured
credential").

The system MUST NOT probe a model's eligibility or route at boot. It MUST
resolve model wires from bundled provider-specific metadata or an explicit
override under `provider-api-selection`. It MUST classify each Go failure
under `provider-failures`. It MUST NOT replace the gateway's parsed message
with a fixed one, other than for a redirect response. It MUST NOT introduce a
quota ledger. It MUST NOT send a failed request to another provider, wire, or
model.

The operator runbook MUST record the accepted upstream shapes and the remedy
for a rejected model. It MUST distinguish the documented "not supported for
format" message from a different route-rejection message observed in a live
probe. It MUST date that observation and identify the observed message to
match, without an error-class prefix. The observation does not disprove the
documented format-gate rejection. A `GoUsageLimitError` with a `Retry-After`
can make the Run wait, as `quota-wait` defines. The runbook MUST state this,
and it MUST state that llame tracks no quota of its own.

#### Scenario: A rejected model surfaces at request time

- **WHEN** the gateway's format gate does not accept a configured model for the Chat Completions route llame uses
- **THEN** startup succeeded earlier and did not check eligibility
- **AND** the request fails at request time with the gateway's own message as the failure
- **AND** no other provider, wire, or model is tried in its place

#### Scenario: A quota rejection is reported without inventing state

- **WHEN** the gateway rejects a Run request with HTTP 429, `GoUsageLimitError`, a `metadata.limitName`, and `Retry-After: 3600`
- **THEN** the Run enters `awaiting_quota` with a reset time 3,600 seconds after receipt
- **AND** llame reports no quota state of its own and claims no cost
- **AND** no paid fallback is attempted

#### Scenario: A usage limit without Retry-After fails

- **WHEN** the gateway rejects a Run request with `GoUsageLimitError` and no `Retry-After`
- **THEN** the Run fails with `error.code` `quota_exhausted` and the gateway's parsed message

#### Scenario: Raw upstream details stay out of every surface

- **WHEN** the gateway's Chat Completions failure response carries a body, headers, or metadata beyond its message
- **THEN** owner events, persisted errors, logs, and telemetry carry the parsed message (or the status text when the body is not the envelope)
- **AND** no credential, response body, response header, or request body appears in any of them

#### Scenario: An unreadable stream event from the gateway is not quoted

- **WHEN** the gateway's Chat Completions stream delivers an event that is not JSON or does not match the wire's chunk shape. The event can also carry an error value without a string message
- **THEN** the run fails with the Chat Completions wire's fixed unreadable-event text
- **AND** none of that event's content appears in owner events, persisted errors, or the run's failure log line

#### Scenario: The runbook names the accepted upstream shapes

- **WHEN** the operator runbook for this provider is read
- **THEN** it distinguishes the documented format-gate message from the observed route-rejection message and names the remedy
- **AND** it dates the observation and identifies the observed message to match without an error-class prefix
- **AND** it states that a usage-limit rejection with a `Retry-After` waits for that reset, and that llame tracks no quota of its own

### Requirement: Cost is unknown unless the operator declares pricing

When a model entry for this provider declares no `pricingUsdPer1M`, the system
SHALL record the usage and latency the provider reports with an unknown dollar
cost under the existing `costUsd: null` contract. When an operator declares
pricing, the system SHALL price the recorded usage at those declared rates,
which are llame's own accounting of a subscription quota rather than money paid
per token. The system SHALL NOT invent quota consumption or estimate cost from a
provider-side price table.

#### Scenario: An unpriced Go model records unknown cost

- **WHEN** a configured `opencode-go` model without declared pricing completes a request
- **THEN** the available usage and latency are recorded
- **AND** the dollar cost is null rather than zero or an estimate

#### Scenario: A declared price is used as authored

- **WHEN** an operator declares `pricingUsdPer1M` on an `opencode-go` model
- **THEN** the recorded cost uses those rates against the provider-reported usage
- **AND** the operator documentation states that the figure accounts for a subscription quota rather than a per-token bill

### Requirement: The operator runbook records the provider's ceiling and its divergence

An operator runbook SHALL document this provider: how to obtain and configure
the subscription credential, the fixed endpoint and the route ceiling of this
slice (the one model reachable only through a route llame does not yet use, and
the follow-up issue that owns it), the accepted upstream failure shapes, the
per-model privacy divergence inside the provider (retention and training terms
that differ between its models, with the models the example configuration
excludes), the subscription's usage windows, and the upstream overage toggle
llame can neither observe nor set.

#### Scenario: The runbook names the route ceiling

- **WHEN** the runbook is read
- **THEN** it names the route this slice uses, the model that route cannot reach, and the issue that owns per-model routing

#### Scenario: The runbook records the privacy divergence

- **WHEN** the runbook is read
- **THEN** it states that retention and training terms differ between models of this provider
- **AND** it names the models the shipped example configuration excludes and why

#### Scenario: The runbook records the quota and overage boundary

- **WHEN** the runbook is read
- **THEN** it describes the subscription's usage windows
- **AND** it states that the upstream overage toggle is outside llame's control
