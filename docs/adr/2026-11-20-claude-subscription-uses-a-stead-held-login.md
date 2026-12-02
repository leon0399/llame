---
status: accepted
---

# A Claude subscription reaches Stead through a login Stead holds

An owner who wants their Claude subscription in Stead signs in through the
Claude Code OAuth flow, and Stead stores and refreshes the resulting Credential
like any other. Stead calls Anthropic's API itself with that Credential, so the
Run keeps Stead's own tool loop, history, and failure classes.

We chose this knowing it conflicts with Anthropic's stated terms. The
[legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use),
read on 2026-11-20, says developers "may not collect, store, or intermediate
Claude.ai credentials or session tokens", and enforcement may come without
notice. Leo chose this path because reference harnesses, oh-my-pi first among
them, ship the same login, and he accepted the enforcement risk for his own
subscription.

## Considered options

- Run the unmodified Claude Code binary as a model wire, as pi-claude-code and
  OpenCode's Claude Agent do. Claude Code only talks to the model, the harness
  keeps its tools and history, and Stead never sees a token. Anthropic's terms
  allow an end user to sign in to unmodified Claude Code on a hosting platform.
  Stead would depend on a CLI on every executor, and on Claude Code's own
  request shape.
- Leave Claude subscriptions out and offer only the shipped API-key adapter.
  The subscription tracker's Claude gate would stay unowned.

## Consequences

- The endpoint accepts the Credential only with Claude Code's request identity,
  and that identity has no contract. Whether Stead sends it, and how drift is
  detected, is decided in
  [Claude request identity](https://github.com/usestead/stead/issues/1855).
- Third-party use of the Credential may bill as extra usage per token rather
  than against the plan's included limits. Stead cannot predict the billing path
  before a request
  ([research](../research/credentials/2026-11-20-claude-subscription-oauth.md)).
- An operator-configured Claude Credential is available at installation scope.
  Sharing one Claude login across owners adds provider terms risk
  ([research](../research/credentials/2026-11-20-subscription-sharing.md)).

This was decided while charting
[the way to Stead-managed credentials](https://github.com/usestead/stead/issues/1845#issuecomment-7052477684),
for
[use Claude subscription through a provider-owned execution path](https://github.com/usestead/stead/issues/754).
