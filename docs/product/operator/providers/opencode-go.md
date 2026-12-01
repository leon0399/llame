---
summary: "Serving an OpenCode Go subscription through per-model wire selection"
read_when:
  - you are configuring an opencode-go provider entry and its models
  - you are matching a gateway failure message on a Go request
---

# OpenCode Go provider

`opencode-go` lets one llame instance use an OpenCode Go subscription: a
key-only provider entry whose endpoint is fixed in llame's code. Models select
Responses, Messages, or Chat Completions through exact model metadata or an explicit
`wire`. It adds no per-user account linking, model discovery, or embeddings.

## Obtaining and configuring the key

OpenCode Go is a monthly subscription sold in the OpenCode console, which is
the only issuer of a Go credential; the console's catalogue and usage windows
are visible once you are signed in. Create a subscription key there, then
store it for llame like any other provider credential.

Add one provider entry and one model entry per model to the instance
configuration named in the [operator index](../index.md#operator):

```jsonc
{
  "providers": [
    {
      "id": "opencode-go",
      "type": "opencode-go",
      "key": "{env:OPENCODE_GO_API_KEY}",
      "billing": "subscription",
    },
  ],
}
```

The required entry is `{ id, type, key }`, with optional `billing`. `id` is
the operator-chosen name model entries reference; each model selects its wire;
`key` accepts the same `{env:...}` and `{path:...}` interpolation as every
other credential and is resolved once at startup. The resolved value never
reaches a log, error, telemetry record, model context, or owner-visible
output, and an error about the entry names its `id` and field, never a
resolved value.

An absent `key`, or one that resolves empty through interpolation, fails
startup naming the entry and the `key` field: the gateway authenticates every
request, so a keyless Go entry is not a usable configuration and is never
loaded as one. `baseUrl` and `accountId` are rejected at boot, because no
configuration value moves or authenticates the request. Startup contacts no
endpoint and validates no model's eligibility; an unreachable gateway or an
invalid credential surfaces at request time, not at boot.

`apps/api/llame.config.jsonc.example` ships the provider and two model entries,
`system:opencode-go:glm-5.3-flash` and
`system:opencode-go:deepseek-v4.1-flash`, with `reasoning` declared where the
model reasons. They ship commented out as a marked block, because a required
key that is not yet configured cannot boot: uncomment the block, set
`OPENCODE_GO_API_KEY`, and restart. A model entry is an ordinary `models[]`
entry that names this provider; llame compiles in no Go model list, and the
gateway's own list is ids alone — `GET /zen/go/v1/models` returns each model's
`{ id, object, created, owned_by }` with no context window and no pricing — so
`contextWindowTokens` and any `pricingUsdPer1M` are values you declare. A
fetched catalogue is #903.

## The endpoint and the route ceiling

Every `opencode-go` request uses the fixed API base
`https://opencode.ai/zen/go/v1`, authenticated with the entry's resolved key.
The selected wire appends `/responses`, `/messages`, or `/chat/completions`.
No entry name, ambient environment variable, or configuration value can move
the base, and redirects are rejected before credentials can reach another
destination.

Bundled provider-specific model metadata selects a native wire; unknown models require an explicit
`wire` at startup. See [provider routing](routing.md) for the selection table.
The gateway still decides model eligibility at request time. Selecting a wire
does not promise that the subscription includes the model.

Do not point an `openai-completions` entry at the Go endpoint as a substitute.
That client requests `stream_options.include_usage`, which Go answers with a
broken stream, so Runs fail. Use `type: "opencode-go"` for this endpoint.

## Requests llame sends

Every language-model request llame makes for a Chat carries the gateway's
session header, `x-opencode-session`, rendered from the Chat's identity: the
Chat's own id verbatim for the main turn and the compaction summary request,
and `title:<id>` for title generation, so a summarization request reuses the
conversation's prefix identity while a title request gets its own. The value
is stable across retries, worker restarts, compaction, and model switches
within the Chat. It is the Chat's own identifier, not a credential; it never
reaches model context or persisted message parts and adds nothing to
owner-visible output. Because the gateway reads it, treat a Chat id as visible
to the provider: nothing in llame relies on its secrecy.

llame also sends `x-opencode-client: llame` and its own `User-Agent`
(`llame/<version>`) on every provider request. By default it also sends
`X-Session-Id`, rendered from the same Chat lane identity. The Go gateway does
not read that generic header; it forwards it unchanged to the upstream model,
as OpenCode's own client does. An operator `headers` value can replace
`X-Session-Id`, `x-opencode-session`, `x-opencode-client`, `User-Agent`, or a
credential header; `null` or an empty rendered value withdraws only the
operator/default value. That override is the operator's responsibility, and
secret header values should use `{env:...}` or `{path:...}`. llame does not send
`x-opencode-request`, `x-opencode-project`, or `x-session-affinity` by default,
and it never claims another product's client identity.

Caching follows the selected wire's client defaults: Messages requests use
ephemeral cache control, while Responses and Chat Completions retain their
existing behavior. The gateway reports usage; llame does not promise cache
reuse.

The operator's
[follow-up probes](https://github.com/leon0399/llame/issues/919#issuecomment-5769256168),
reported for 2026-09-22, demonstrated cache reuse under one session identity.
A repeated prefix of about 200,000 tokens reported
`prompt_cache_hit_tokens: 89984` and
`prompt_tokens_details.cached_tokens: 89984`.
The earlier live proof's prefix of about 860 tokens was below the cache floor.
Its `cached_tokens: 0` result did not establish that session-keyed reuse was
unavailable. The follow-up also verified acceptance of a 200,000-token prompt
by `deepseek-v4.1-flash`. That measurement supports the example's declared
context window, not a promise about the gateway's current limits.

## Accepted upstream failures

Failures surface under the selected wire's existing failure contract. llame
disables the SDK's internal retries and applies its own bounded request retries:
after the initial send, up to 10 retries with full jitter (500 ms exponential
base, capped at 8 s). Short delay hints and authoritative resets up to 60 s are
honored; a long rate-limit hint fails this layer instead of parking the Run.
The parsed gateway error message, whether it arrives on a failure response or
inside the stream, remains the Run's failure if retries are exhausted. A
completed tool call is never replayed; no retry switches provider, wire, or
model. See [provider routing](routing.md#diagnosing-failed-model-requests) for
the retry and stream-timeout policy. The failure response's body and headers,
the request body, and the credential reach no owner output, persisted Run, log,
or telemetry; a non-redirect failure body that is not the gateway's envelope
surfaces as the HTTP status text. Two failures surface as fixed texts that
quote nothing from the response: a redirect, which is never followed, names
only its status code, and a stream event the adapter cannot read is reported
as unreadable without its content. The parsed message may echo request values
the gateway chose to name, except a configured credential: a value llame knows
to be a credential, such as the entry's `key` or a resolved header
substitution, is replaced with `[REDACTED]` before the failure reaches the
Run's stored error, its terminal event, or its log line, and a caller that
supplies no error handler logs only the redacted failure. llame adds no
Go-specific error type or sanitizer and keeps no quota ledger. It does not
retry against or fall back to another provider, wire, or model.

These shapes were observed by driving the shipped client against the live
gateway on 2026-09-22, except where noted:

- **A model this route does not serve.** The gateway's own handler documents a
  format-gate rejection with HTTP 401 and the body
  `{"type":"error","error":{"type":"ModelError","message":"Model <id> is not supported for format oa-compat"}}`
  (or `"Model <id> is not supported"`). The deployed gateway did not return
  that text for `grok-4.6` on `/chat/completions` in the 2026-09-22 live proof.
  The recorded failure message was
  `Failed after 3 attempts. Last error: Upstream request failed: Endpoint is unavailable.`
  Its error class was `RetryError`, not part of the message to match.
  The three attempts were the initial request plus two SDK retries.
  This count describes the historical client, not current llame behavior.
  For that observed route rejection, match the observed message rather than
  the documented format-gate text. The probe did not disprove that separate
  format-gate rejection or establish a fixed message for future failures.
  Choose a model the selected route accepts, or set the model's `wire` to the
  protocol the gateway documents for it, such as `openai-responses` for
  `/responses`.
- **An invalid credential.** HTTP 401 with the gateway's envelope
  (`{"type":"error","error":{"type":"AuthError","message":"Invalid API key."}}`);
  the Run's failure is exactly `Invalid API key.`, and nothing else — no
  response body, response header, request body, or credential accompanies it.
- **An undeclared model id.** HTTP 400 with the message
  `Upstream request failed: Model is unavailable.`, surfaced the same way, as
  the parsed message alone.
- **An exhausted usage limit (the gateway's documented behavior, not observed
  in llame's live proof).** Quota exhaustion is documented as HTTP 429 with
  `retry-after` and body type `GoUsageLimitError`. llame uses its own bounded
  retry policy rather than SDK status retries. A classified usage limit with
  `Retry-After` more than 60 seconds away makes an eligible step request wait
  durably within `runs.quotaWaitMaxSeconds`; without a reset it fails. llame
  stores only the reported reset and wake instants, not inferred quota
  balances, and claims no cost. No paid fallback is attempted. No usage-limit
  rejection occurred during llame's live proof on 2026-09-22, so this remains
  the gateway's documented behavior rather than something llame has seen.
  Whether an exhausted monthly window returns that class or a 401
  `MonthlyLimitError` is unverified, and the body's `metadata`, which names
  the workspace and the limit, is stripped from the message before it reaches
  any surface; whether the message text itself names a workspace is unverified.
- **A missing session header in a hand-made request.** The operator's
  [follow-up probes](https://github.com/leon0399/llame/issues/919#issuecomment-5769256168),
  reported for 2026-09-22, verified HTTP 400 without `x-opencode-session`.
  The envelope was
  `{"type":"error","error":{"type":"MissingSessionID","message":"Request is missing x-opencode-session and cannot be routed efficiently. Please see https://opencode.ai/docs/go/#where-can-i-use-it"}}`.
  Normal llame requests have a Chat identity required by the model-client
  input contract, so the client has a value for `x-opencode-session`.
  An operator can override or remove that header through `providers[].headers`.
  The separate `X-Session-Id` header does not replace it.

The same follow-up probes found that `deepseek-v4.1-flash` rejected structured
generation on the Chat Completions route at every tested reasoning effort,
including `none`. The forced tool choice failed with
`Upstream request failed: [invalid_request_error] Thinking mode does not support this tool_choice`.
Ordinary tool calling with thinking enabled succeeded.
For that model and route, do not set `titleGenerationModelId` to this model.
Title generation used the existing text fallback in the probe, not structured
output. These are dated observations, not a new probe of current gateway behavior.

## Model privacy terms differ

Retention and training terms differ between this provider's models, and llame
models neither: models are operator-declared, with no per-model privacy or
consent field. Most Go models are 0-day retention, while `grok-4.6` and
`gpt-5.6-luna` retain requests for 30 days for abuse monitoring, and the Muse
Spark Contributor models train on prompts and are not zero-retention. The
shipped example configuration declares `glm-5.3-flash` and
`deepseek-v4.1-flash` and excludes the Muse Spark Contributor models: a
warning is not a consent gate, and llame has no catalogue field to record
training consent. Check the current terms in the console before declaring a
model whose prompts you would not send.

## Usage windows

The subscription meters per model across three windows: a five-hour window, a
weekly window, and a monthly window. The gateway applies them per model and
does not return window state in response headers. llame does not infer a quota
balance: it can wait only when a classified usage-limit rejection supplies an
authoritative reset, including the documented `Retry-After` shape above.
Model caps are set upstream and change; a promotional
monthly cap on `deepseek-v4.1-flash` ended on 2026-09-20 — so read the console
for the cap you are planning against rather than any published table.

## Cost accounting

`pricingUsdPer1M` is optional here, and the shipped example declares none, so
completed Runs record provider-reported usage and latency with `costUsd: null`.
When declared, llame calculates cost from provider-reported usage at those
rates. Each usage record stamps its resolved `billing` value at write time; a
record stamped `billing: "subscription"` or `billing: "free"` marks the
calculated cost as notional, not billed per token. Billing mode never changes
the calculation.

`opencode-go` defaults to `billing: "subscription"`. `billing` accepts
`"usage"`, `"subscription"`, or `"free"` on the provider or model, resolved
model first, then provider, then provider-type default.

## Upstream overage

The console's "Use balance" toggle is what decides upstream overage — whether
the gateway keeps serving past the subscription's windows. llame can neither
observe its state nor set it: the gateway exposes the toggle nowhere in a
request or response llame reads, llame sends no field for it, and a Run's
failure surface carries only the gateway's message. Read and change it in the
console if you need to.
