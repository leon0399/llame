# provider-api-selection

## Purpose

Provider accounts own credentials, headers, and destinations. Model entries
select a wire by explicit override, provider/kind defaults, or exact
provider/model metadata, resolved before work is accepted.

## Requirements

### Requirement: Model routing shares provider accounts

The system MUST resolve a wire for every chat, embedding, decision, and rerank
model at startup. A model's explicit `wire` MUST take precedence over the
provider-type, kind, and exact-model metadata defaults. An unsupported kind and
wire pair, or a missing default, MUST fail startup. The message MUST name that
model's `.wire` field. Routing MUST NOT infer a vendor from the `id` or the URL
host of an account.

The `openrouter` provider MUST support all four kinds through one account. The
`openai` provider MUST default to Responses for chat and to OpenAI embeddings
for embeddings. The `anthropic` provider MUST default to Messages for chat.
Explicit wire profiles MUST stay available for custom services. OpenCode Zen and
Go MUST select chat wires by an exact provider and model lookup in bundled
upstream metadata. That lookup MUST use the first API that the model declares.
An unknown model or an unsupported metadata protocol MUST require an explicit
supported wire. Routing MUST NOT infer a wire from a prefix or from the model
entry of another provider. Startup MUST use the bundled snapshot without
network discovery. Go MUST serve chat only, and Zen MUST serve chat and
decisions. The Codex subscription account MUST use only its fixed Codex
transport. Another account MUST NOT select that transport.

Wire selection MUST keep the account destination and the protected credentials.
A decision model MUST use the `system-one` wire or the `openrouter-decisions`
wire. The resolved wire MUST select the decision endpoint, and the account type
MUST NOT select it. The `openrouter` account MUST default decisions to
`openrouter-decisions`. Another account with a decision default MUST default to
`system-one`. Every account except `openai-codex` and `opencode-go` MUST accept
either decision wire as an explicit override. Startup MUST NOT probe endpoint
availability. A remote protocol rejection MUST fail the request, and the system
MUST NOT change the wire or the account. Streaming, structured generation, and
compaction MUST use the same resolved chat wire with its option and failure
contracts.

#### Scenario: One account serves four model kinds

- **WHEN** chat, embedding, decision, and rerank entries reference one OpenRouter provider
- **THEN** startup resolves Completions, OpenAI embeddings, OpenRouter Decisions, and Cohere rerank wires respectively
- **AND** each request uses that account's credentials and configured destination

#### Scenario: Explicit wire preserves account identity

- **WHEN** a model overrides a provider default with a supported wire for its kind
- **THEN** its requests use the selected wire at the same account base
- **AND** neither the provider id nor an ambient endpoint variable retargets it

#### Scenario: Unknown model requires an explicit wire

- **WHEN** an OpenCode chat model is absent from its provider's metadata and declares no wire, even if its name starts with a known vendor prefix
- **THEN** startup fails naming that model's `.wire` field

#### Scenario: Exact metadata wins over family spelling

- **WHEN** a configured Go `minimax-m3` model declares no wire
- **THEN** its Messages metadata selects the Anthropic Messages wire
- **AND** Go `minimax-m3.1-flash` selects Chat Completions from its own metadata

#### Scenario: Unsupported metadata protocol is not replaced

- **WHEN** a configured model's metadata selects an unimplemented protocol and the model declares no explicit wire
- **THEN** startup rejects the model instead of guessing a supported protocol

#### Scenario: Wrong kind fails before a request

- **WHEN** an embedding model declares the Messages wire
- **THEN** startup rejects the model instead of attempting a provider request

#### Scenario: Go keeps its destination and redirect boundary

- **WHEN** a Go model resolves Responses, Messages, or Completions
- **THEN** its requests use the fixed Go API base
- **AND** redirects are rejected without forwarding account credentials

#### Scenario: Non-chat calls have no invented Chat identity

- **WHEN** an embedding, decision, or rerank request uses shared account headers
- **THEN** static nonempty headers are forwarded
- **AND** headers containing a session placeholder are omitted

#### Scenario: A remote protocol mismatch fails at request time

- **WHEN** a configured endpoint rejects the resolved model wire
- **THEN** the failure follows that wire's existing failure contract
- **AND** the request is not retargeted or retried on another wire

#### Scenario: Two decision models on one account use different routes

- **WHEN** two decision entries reference one `openrouter` account and only the second declares `wire: "system-one"`
- **THEN** startup resolves `openrouter-decisions` for the first and `system-one` for the second
- **AND** both use that account's key and headers

### Requirement: Model provider options are forwarded under a fixed precedence

Every language-model request Stead makes on behalf of a model entry SHALL carry that entry's retained `providerOptions` in the provider-options namespace its resolved model wire selects, so the same catalog field configures every adapter and no provider gets a field of its own. The effective options SHALL be composed from four layers, highest precedence first: invariants a client requires for correctness or for a shipped contract (for example the Codex transport's non-stored responses and its summarized-reasoning setting, the Anthropic thinking prefix-mismatch behavior, and the Anthropic reasoning-replay switch); the run's resolved effort, placed in the adapter's effort option; the entry's `providerOptions`; and the client's documented defaults. Object-valued options SHALL merge key by key across layers, recursively, and any other value SHALL replace the value below it. An operator value of `null`, at any depth, SHALL remove the client default at that key, and SHALL NOT remove an invariant. An invariant holds in the composed options; where an adapter cannot carry an invariant on a particular option shape, the capability that owns that client SHALL state the ceiling and the request SHALL NOT be rewritten around the adapter. A client's defaults MAY differ by request kind (for example a reasoning-summary default on streaming and compaction requests but not on structured generation), and an entry that declares no `providerOptions` SHALL produce exactly the request bodies its client produced before this rule.

Keys that would change what the request is rather than how the model answers are reserved: the wire's model identifier, the wire's own raw output-limit field, provider-side conversation, previous-response, or container continuation identifiers, an instructions, system-prompt, or system-message-mode override, a tool-choice override, server-side fallbacks to other models, provider-attached tool servers, and any option a client owns as an invariant. Each client SHALL strip its reserved keys from the operator's object before composition, unconditionally, and SHALL document them together with its invariants, so `providerOptions` can never retarget a request to another model, attach it to state shared with another Chat or owner, replace or remove Stead's prompt, discard Stead's tool choice, or reach tools outside Stead's gate.

A model entry's optional `maxOutputTokens` SHALL be forwarded as the `maxOutputTokens` setting of every language-model request the entry serves; when it is absent, the adapter's own default applies. The adapter derives the wire's output limit from that setting and MAY transform it as it documents — for example by adding a manual thinking budget, by lowering a value above a model ceiling it knows, or by sending it as a field a reasoning model rejects — and the client SHALL surface the adapter's warning when it emits one, SHALL record the transformations that carry no warning in the operator documentation, and SHALL NOT retry or rewrite the catalog. The system SHALL NOT validate `providerOptions` keys or values against the adapter or the provider at boot. At request time, a value the adapter recognizes but rejects SHALL fail the request explicitly under the existing failure contract; a key the adapter does not recognize is handled by the adapter alone, which MAY drop it or forward it to the endpoint, and SHALL NOT be used by Stead to retarget, rewrite, or silently downgrade the request.

#### Scenario: Operator options reach the provider namespace

- **WHEN** a model entry declares `providerOptions` and a run executes through it
- **THEN** each of its language-model requests carries those options under the namespace of the adapter the resolved model wire selects
- **AND** the same catalog field is honored by every executable type

#### Scenario: An entry without options sends the bodies it sent before

- **WHEN** a model entry declares no `providerOptions` and no `maxOutputTokens`
- **THEN** its streaming, compaction, and structured-generation requests carry exactly the options the client sent before this rule existed
- **AND** no default is added to a request kind that did not carry it before

#### Scenario: The run's effort takes precedence over an operator effort option

- **WHEN** a model entry's `providerOptions` sets the adapter's effort option and the run resolves an effort from the entry's declared vocabulary
- **THEN** the request carries the run's resolved effort in that option

#### Scenario: An invariant cannot be overridden

- **WHEN** a model entry's `providerOptions` sets, or sets to `null`, an option a client requires for correctness or for a shipped contract
- **THEN** the composed options carry the client's invariant value
- **AND** the operator value at that key is not sent
- **AND** where the adapter cannot carry that invariant on the option shape in use, the owning capability's stated ceiling applies instead of a rewrite around the adapter

#### Scenario: A reserved key is never sent

- **WHEN** a model entry's `providerOptions` names a reserved key (e.g. the wire model identifier or the raw `max_tokens` field on the Chat Completions wire; a previous-response or conversation identifier, an instructions override, the system-message mode, or an allowed-tools override on the Responses wire; a server-side fallback list, provider-attached tool servers, a container identifier, or the thinking block binding on the Messages wire)
- **THEN** the key is stripped before the request is composed
- **AND** the request executes against the entry's configured model, endpoint, prompt, output limit, and tools

#### Scenario: A null removes a client default at any depth

- **WHEN** a model entry's `providerOptions` sets a key the client would otherwise default to `null`, at the top level or inside an object-valued option (e.g. `{ "thinking": { "display": null } }`)
- **THEN** the request omits that key entirely
- **AND** no default is substituted

#### Scenario: Object-valued options merge with defaults

- **WHEN** a client defaults an object-valued option and the entry's `providerOptions` sets a subset of that object's keys
- **THEN** the request carries the operator's keys with the client's remaining keys
- **AND** an invariant key inside that object keeps its invariant value in the composed options

#### Scenario: The output-token limit is forwarded

- **WHEN** a model entry declares `maxOutputTokens`
- **THEN** every language-model request the entry serves carries that value as its `maxOutputTokens` setting
- **AND** the adapter derives the wire limit from it, with any warning it emits surfaced and any silent transformation documented, never a rewrite of the catalog
- **AND** an entry without it leaves the limit to the adapter's default

#### Scenario: An invalid option value fails at request time

- **WHEN** a model entry's `providerOptions` carries a value the adapter recognizes and rejects
- **THEN** startup succeeded earlier without validating it
- **AND** the request fails explicitly under the existing failure contract rather than being sent without the option

#### Scenario: An unknown option key does not fail boot or retarget the request

- **WHEN** a model entry's `providerOptions` carries a key the adapter does not recognize
- **THEN** startup succeeds
- **AND** the adapter alone decides whether the key is dropped or forwarded, and Stead neither rewrites nor retargets the request because of it

### Requirement: Every provider request identifies Stead

Every language-model request Stead makes on behalf of any provider entry SHALL carry, unless that entry's operator header map names `User-Agent`, a `User-Agent` whose value names Stead and Stead's version, taken from the API package's own version and read at startup under the instance configuration contract. The value SHALL be carried on the request itself, on streaming and structured requests alike, so that the SDK's own token follows Stead's rather than replacing it. The value SHALL NOT be the adapter's or SDK's identifier alone: a provider that inspects the header SHALL see Stead's product token first, not a bare HTTP library or SDK name. Stead's own value SHALL NOT claim another product's client identity, and a model entry's `providerOptions` SHALL NOT override it; only a `User-Agent` value in the provider entry's operator header map (`provider-request-headers`) SHALL replace it, for that entry's requests. Stead's own identity is a product token, never a credential: it carries no key, account, owner, Chat, or tenant value, and it SHALL NOT be derived from any of them. Tokens the SDK or an adapter appends after Stead's are out of Stead's control and do not violate this requirement. Embedding requests are exempt.

#### Scenario: A request from any provider type carries the identity

- **WHEN** a language-model request is made through an entry of any executable provider type whose header map does not name `User-Agent`
- **THEN** the request carries the Stead identity header
- **AND** the same Stead token leads the value whichever type, wire, or endpoint served the request

#### Scenario: The identity names Stead and its version

- **WHEN** a request's `User-Agent` value is inspected on an entry whose header map does not name `User-Agent`
- **THEN** it begins with Stead's product token and the API package's version
- **AND** it is never the adapter's or SDK's identifier alone

### Requirement: Language-model requests carry the Chat identity

Both model-client input contracts — the streaming input and the structured-generation input — SHALL carry a required, transport-neutral Chat identity: the Chat's identifier and the lane the request belongs to, where the lane is `main`, `title`, or `search`. The field SHALL be required, so every call site supplies it and the type checker enumerates every construction site rather than allowing a default. Call sites SHALL supply facts only, never a rendered header value or a transport name: each client renders the identity in the form its own provider requires and through the request-time variable of its entry's header map (`provider-request-headers`), and sends nothing derived from it when neither applies. The main turn and every compaction path SHALL send the `main` lane, because compaction reuses the conversation's own prefix; title generation SHALL send the `title` lane; and the hosted-search sub-request of a `web-search` model-hosted engine SHALL send the `search` lane, because it shares no prefix with the conversation. The value SHALL be stable across retries, worker restarts, compaction, and model switches within the same Chat. The identity is not a credential: it is the Chat's own identifier, which Stead already records, and it SHALL NOT reach model context or persisted message parts and SHALL add nothing to owner-visible output.

#### Scenario: The main turn and compaction carry the main lane

- **WHEN** a run's streaming request and a compaction request for the same Chat are made
- **THEN** both carry that Chat's identifier under the `main` lane
- **AND** the value is the same for both, so the compaction request can reuse the conversation's prefix identity

#### Scenario: Title generation carries the title lane

- **WHEN** the title service generates a title for a Chat
- **THEN** its request carries that Chat's identifier under the `title` lane
- **AND** a client that renders the lane distinguishes it from the Chat's main-lane requests

#### Scenario: A client with no consumer sends nothing extra

- **WHEN** a request is made through a client whose provider renders no identity of its own and whose entry's effective header map is empty
- **THEN** the request carries no additional header or body field derived from the identity
- **AND** the request is otherwise unchanged from the same request made before this field existed

#### Scenario: The identity is not a credential

- **WHEN** the identity is supplied to a client and the request is inspected
- **THEN** the identity value appears only in the provider-bound headers the client renders
- **AND** it appears in no model context or persisted part, and adds nothing to owner-visible output

#### Scenario: A hosted web search carries the search lane

- **WHEN** a model-hosted web search engine makes its sub-request during a Run in a Chat
- **THEN** the request carries that Chat's identifier under the `search` lane
- **AND** a client that renders the lane distinguishes it from the Chat's main-lane and title-lane requests

### Requirement: Chat Completions failures reach the run as bounded messages

Every language-model request with a response stream on the Chat Completions
wire MUST report a failure from the endpoint's response. The failure MUST fall
under one of these message cases. This rule covers any account whose model resolves
the Chat Completions wire, and Go is one of them. The cases apply in this order:

1. Stead MUST report a response with a redirect status (301, 302, 303, 307, or 308) as a fixed text. The transport hands that response back to the client
   unfollowed, whatever its body. The text MUST state that the provider
   answered with a redirect that Stead does not follow, and it MUST name the
   status code. This contract does not change which transports follow
   redirects. An `opencode-go` entry's transport refuses every redirect, so
   each redirect reaches this case. An `openai-completions` entry's transport
   follows redirects as it does today, and Stead reports its request by the
   response where its redirects end.

2. Stead MUST report a fixed text for a stream event that is not JSON or that
   does not match the wire's chunk shape. The text
   MUST state that the provider sent a stream event that Stead cannot read.
   The same rule applies to an event that carries an error value without a
   string message.

3. Stead MUST report an event that carries the wire's error envelope (an
   `error` object with a string `message`) as the parsed message. Stead MUST
   apply configured-credential redaction to that message.

4. For any other failure response, Stead MUST report the parsed envelope
   message when the body is the envelope. Otherwise Stead MUST report the HTTP
   status text. Stead MUST apply configured-credential redaction to that
   message.

The SDK MUST make no retry. When the request retries of `provider-failures`
send the request again, Stead MUST report the message of the last failure. A
redirect that answers a request retry MUST fall under case 1. The run MUST record that message, show it to the owner whose run
failed, and emit it on its terminal run event. The run MUST also write that
message to its failure log line.

The unreadable-event text MUST be identical for every event. The redirect text
MUST be identical for every response with the same status code. The
unreadable-event text MUST NOT contain any content of the event or a response
header. The redirect text MUST NOT contain the redirect's `Location` value,
any content of the event, or a response header.

A failure MUST NOT expose the failure response's body or headers on the run's
surfaces. It MUST NOT expose the content of a stream event other than a parsed
envelope message. It MUST NOT expose the request body or the credential.

The error that Stead reports for cases 1 and 2 MUST carry no reference to
the event or response that caused it. Suppose a request's caller supplies no
error handler, such as compaction or text-path title generation. That request
MUST report case 1 and 2 failures through that same bounded error.

A failure that did not come from the endpoint's response, such as a transport
failure, MUST keep the message it has today, after configured-credential
redaction. A failure in this contract MUST NOT cause a retry beyond the request retries
of `provider-failures`. Each failure MUST also carry its failure class. It MUST NOT cause a fallback to another provider, wire, or model,
or a rewritten request.

#### Scenario: An unreadable stream event is reported without its content

- **WHEN** a response stream delivers some text and then an event that is not JSON and holds a canary value
- **THEN** the run fails with the fixed unreadable-event text
- **AND** the run's failure message, its persisted error, its terminal run event, and its failure log line do not contain the canary

#### Scenario: A schema-mismatched stream event is reported like an unparseable one

- **WHEN** a response stream delivers an event that is valid JSON but does not match the wire's chunk shape. The event holds a canary value
- **THEN** the run fails with the same fixed text as for an event that is not JSON
- **AND** no surface the run writes contains the canary

#### Scenario: An error value without a message is reported as unreadable

- **WHEN** a response stream delivers an event whose `error` value is a string or an object without a string `message`. That value holds a canary
- **THEN** the run fails with the fixed unreadable-event text
- **AND** its failure message is neither the canary nor a text form of the object such as `[object Object]`

#### Scenario: The fixed text does not vary with the event

- **WHEN** two runs fail on two different unreadable stream events
- **THEN** both runs record the identical failure message

#### Scenario: An error envelope inside the stream keeps its parsed message

- **WHEN** a response stream delivers an event with the error envelope and a message
- **THEN** the run's failure message is that parsed message
- **AND** it is not a text form of the envelope object, such as `[object Object]`, and carries no other envelope field

#### Scenario: An HTTP failure keeps its current message

- **WHEN** the endpoint answers with a non-redirect failure status whose body is the error envelope, or whose body is not the envelope
- **THEN** the run's failure message is the parsed message, or the HTTP status text, respectively, of the last failed request
- **AND** no response body, response header, request body, or credential appears in any surface the run writes

#### Scenario: A refused redirect is described without its target

- **WHEN** a client that does not follow redirects receives a redirect response with a `Location` header
- **THEN** the run fails with the fixed redirect text and that text names the status code
- **AND** no surface the run writes contains the `Location` value, and no second request is made

#### Scenario: A redirect after a retried failure is still described as a redirect

- **WHEN** a retryable failure status is followed, on a request retry, by a redirect response
- **THEN** the run's failure message is the fixed redirect text. That text names the redirect's status code
- **AND** it contains neither the `Location` value nor the redirect's bare status text

#### Scenario: A transport failure keeps its message

- **WHEN** the request cannot reach the endpoint and the transport rejects
- **THEN** the run's failure message is the one the SDK reports for a transport failure today, and its failure class is `unreachable`

#### Scenario: A caller without an error handler logs the bounded error

- **WHEN** a request without a caller-supplied error handler, such as a compaction summary, receives an unreadable stream event. The event holds a canary value
- **THEN** the error logged for that request is the bounded unreadable-event error
- **AND** the log output does not contain the canary

### Requirement: The Responses wire stores no response and carries encrypted reasoning

Each `openai-responses` request MUST send `store: false`. A request for a model
entry that declares `reasoning` MUST also ask for the encrypted content of
reasoning items, whatever its model id. For another entry, the adapter decides
from its model id, as today. `store: false` is a client invariant under the
precedence rule, so the `providerOptions` of an operator cannot change it. A replayed reasoning part MUST go back with its
encrypted content, not as a reference to a stored item.

#### Scenario: A reasoning entry stores nothing and asks for encrypted reasoning

- **WHEN** a Run executes on an `openai-responses` model entry that declares `reasoning`
- **THEN** each request carries `store: false` and asks for `reasoning.encrypted_content`

#### Scenario: A reasoning entry under another id asks too

- **WHEN** a model entry declares `reasoning` and names its model `proxy-reasoner`, an id that the adapter does not know
- **THEN** each request asks for `reasoning.encrypted_content`

#### Scenario: A non-reasoning entry keeps the adapter default

- **WHEN** a Run executes on an `openai-responses` model entry `gpt-4.1` that declares no `reasoning`
- **THEN** each request carries `store: false`
- **AND** the adapter asks for no `reasoning.encrypted_content`, as for that id today

#### Scenario: An operator cannot turn storage on

- **WHEN** the `providerOptions` of an `openai-responses` model entry set `store: true`
- **THEN** the request carries `store: false`
- **AND** the operator value is not sent

#### Scenario: Earlier reasoning replays as encrypted content

- **WHEN** a later turn on the same model replays a reasoning part that carries encrypted content
- **THEN** the request carries a reasoning item with that encrypted content
- **AND** the request carries no `item_reference`

#### Scenario: A part with only an item id is omitted

- **WHEN** a reasoning part persisted before this change carries an item id and no encrypted content
- **THEN** the request does not carry that part
- **AND** the request succeeds

### Requirement: Provider failures never carry a configured credential

A failure message MUST NOT contain a member of the configured credential set (`instance-config`) on any provider wire or request kind. This rule applies when Stead records the message, shows it, emits it on a run event, or logs it. It also applies to the messages on a cause chain and to a caller with no error handler. Where a wire forwards upstream text, the member MUST become `[REDACTED]`. Redaction MUST NOT change how Stead classifies a failure.

#### Scenario: An echoed credential is redacted where upstream text is forwarded

- **WHEN** a stubbed upstream for an `openai-responses`, `openai-completions`, or `opencode-go` entry fails with a message that holds the resolved `key` of that entry
- **THEN** the failure message of the run and its terminal run event contain `[REDACTED]` and not the key
- **AND** the failure log line of the run contains no key

#### Scenario: No wire reports an echoed credential

- **WHEN** a stubbed upstream for an `anthropic-messages` entry fails with a message that holds its resolved `key`
- **AND** a stubbed upstream for an `openai-codex` entry fails with a message that holds the access token of its Credential
- **THEN** the failure message of the run, its terminal run event, and its failure log line contain no key and no token

#### Scenario: Every request kind is covered

- **WHEN** compaction, title generation, hosted web search, or structured generation fails
- **AND** upstream text contains a header substitution that is a member of the configured credential set
- **THEN** no recorded, emitted, or logged message contains the substitution. This rule also covers the log line for a request that supplies no error handler

#### Scenario: Classification survives redaction

- **WHEN** a failure that contains a configured credential is a stalled stream, a retried rate limit, or an authentication rejection
- **THEN** the run and a hosted web search classify it exactly as they classify the same failure without the credential
- **AND** a failure with a credential in a message that Stead cannot change on the original error reaches the run through a replacement. That replacement still classifies as the original

#### Scenario: A failure without a credential is unchanged

- **WHEN** an `openai-completions` upstream fails once, without retry, with the envelope message `Invalid API key.` and no configured credential occurs in it
- **THEN** the reported message is exactly `Invalid API key.`
