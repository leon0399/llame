## MODIFIED Requirements

### Requirement: Provider failures never carry a configured credential

A failure message MUST NOT contain a member of the configured credential set (`instance-config`) on any provider wire or request kind. This rule applies when llame records the message, shows it, emits it on a run event, or logs it. It also applies to the messages on a cause chain and to a caller with no error handler. Where a wire forwards upstream text, the member MUST become `[REDACTED]`. Redaction MUST NOT change how llame classifies a failure.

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
- **AND** a failure with a credential in a message that llame cannot change on the original error reaches the run through a replacement. That replacement still classifies as the original

#### Scenario: A failure without a credential is unchanged

- **WHEN** an `openai-completions` upstream fails once, without retry, with the envelope message `Invalid API key.` and no configured credential occurs in it
- **THEN** the reported message is exactly `Invalid API key.`
