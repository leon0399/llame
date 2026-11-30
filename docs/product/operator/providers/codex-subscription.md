---
summary: "Use a stored Codex login with manually declared models"
read_when:
  - you are configuring an openai-codex provider entry and its models
  - you are logging in, checking status, disconnecting, or matching a quota failure
---

# Codex subscription provider

`openai-codex` lets one trusted personal llame instance use an operator's
ChatGPT/Codex subscription for manually declared system models. It does not
add per-user account linking, automatic model discovery, embeddings, or Claude
subscription support.

## Configure a provider

Add a provider and at least one model to the instance configuration named in
the [operator index](../index.md#operator):

```jsonc
{
  "providers": [
    {
      "id": "personal-codex",
      "type": "openai-codex",
      "credential": "personal-codex",
      "billing": "subscription",
      // Codex has no default provider headers; opt in when a gateway needs it:
      // "headers": { "X-Session-Id": "{session:id}" },
    },
  ],
  "models": [
    {
      "id": "system:codex:gpt-5.4",
      "provider": "personal-codex",
      "providerModelId": "gpt-5.4",
      "name": "Personal Codex",
      "contextWindowTokens": 400000,
    },
  ],
}
```

Codex requires a stored login. Set `credential` to the name that the login
command uses. `baseUrl` is rejected. Codex sends no default provider headers.
Add `"headers": { "X-Session-Id": "{session:id}" }` when a gateway needs session
affinity. The fixed transport uses the Codex Responses endpoint.

## Log in and check status

Run the login command and follow its instructions:

```bash
pnpm --filter api credential:login personal-codex
```

The command can open a loopback login, accept a pasted redirect address, or use
the device-code flow with `--device`. The login is stored in the encrypted
Credential store. See the [Credential store guide](../credential-store.md).

Check the state, account label, and expiry without exposing tokens:

```bash
pnpm --filter api credential:status personal-codex
```

llame refreshes the login before its access token expires. If refresh cannot
complete safely, the Credential needs a new login. The owner sees:
`Credential personal-codex needs a new login by the operator.`
The operator log names `pnpm --filter api credential:login personal-codex`.
Complete the login before the owner retries the failed request.

## Disconnect

Remove the provider and its model entries, restore any affected defaults, and
run:

```bash
pnpm --filter api credential:disconnect personal-codex
```

The command tries to revoke the Codex grant when its encryption key is
available, then deletes the stored login. If the key is missing, it deletes
the row without attempting revocation. Existing Chats and Run history remain.

## Quota failures

Quota failures follow the bounded retry policy. A step request with an
authoritative usage reset more than 60 seconds away waits durably, up to the
operator's eight-day default cap. The worker is released and Stop cancels the
wait. Authentication failures end the Run. llame does not select a paid
fallback, and disables the SDK's hidden retries. See
[provider routing](routing.md#diagnosing-failed-model-requests) for the retry
policy.

## Billing

Omit `pricingUsdPer1M` when the cost is unknown. Completed Run telemetry retains
token counts and latency with `costUsd: null`.

`billing` accepts `"usage"`, `"subscription"`, or `"free"` on a provider or
model. The model setting wins, then the provider setting, then the
provider-type default (`"subscription"` for Codex). Each usage record stamps its
resolved `billing` value at write time. A record stamped
`billing: "subscription"` or `billing: "free"` marks any declared-price cost as
notional, not billed per token. Billing never changes cost calculation.

## Live verification

On 2026-09-11, a file-backed ChatGPT login on the operator machine completed a
bounded proof with `codex-cli 0.154.0`, Node `v22.23.2`, `ai 6.0.256`, and
`@ai-sdk/openai 3.0.97`. The manually configured `gpt-5.6-terra` model passed
streaming, an authorized tool continuation, cancellation, compaction, and
text-based title generation. The entitlement accepted these requests; no quota
limit was observed. Synthetic 401/403/429 fixtures cover revocation, re-login,
restart, and manual retry behavior because deliberately revoking a live
operator credential would disrupt normal access.

Automatic model discovery, per-user account selection, and Claude subscription
acceptance remain follow-ups. This alpha serves #753 and the OpenAI portion of #752;
it does not close either issue.
