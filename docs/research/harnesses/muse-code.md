---
type: Reference
title: Muse Code
description: Meta describes parallel workers and background reviewers as the default in its terminal coding agent.
tags: [coding-agents, delegation, verification]
status: stable
resource: https://github.com/meta-models/muse-code-sdk/tree/e6ef4a64473d9865d3dfb385688ec2caab09e5dc
observed:
  date: "2026-12-05"
  revision: "e6ef4a64473d9865d3dfb385688ec2caab09e5dc"
sources:
  - id: muse
    resource: https://dev.meta.ai/lp/muse-code
  - id: profile
    resource: "https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-ts/src/facade/host-death.ts#L40-L71"
    title: "Durability negotiation and survival predicate"
  - id: intent
    resource: "https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-ts/src/pending/pending-command-set.ts#L1-L19"
    title: "Client intent versus durable server records"
  - id: replay
    resource: "https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-cookbook/src/recipes/retry-without-double-submitting.ts#L4-L39"
    title: "Recorded command replay and rejection scenarios"
  - id: death
    resource: "https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-cookbook/src/recipes/survive-the-host-dying.ts#L8-L49"
    title: "Real-host and synthetic recovery scenarios"
  - id: tests
    resource: "https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-ts/test/pending-command-set.test.ts#L50-L94"
    title: "Queued command launch versus rejection tests"
---

# Muse Code

Meta describes workers that act in parallel and reviewers that run in the background on every task. Its description of co-training specifically names Muse Spark. Do not assume the same training recipe for Muse Wonder Full, the model in the [index comparison](../tool-harness/2026-12-05-coding-agent-index.md).[^muse]

This default provides a contrast with [Copilot's selective delegation](./github-copilot-cli.md). Independent readers may find evidence in different parts of a repository. If they all inspect the same files, the user pays for duplicated context. Compare distinct relevant files found and answer correctness against a single reader on the same questions. The published score does not tell us how many readers participated.

## The public SDK and the measured host

The evaluator ran Wonder Full in Muse Code `1.4.5-R5426.1`. Meta's SDK repository provides protocol types, clients, tests and a cookbook for embedding `muse serve`. We inspected the TypeScript client's session bookkeeping, not the worker scheduler. Nothing in that code establishes which reviewers the measured host used on a repository question.

## Submission is not execution

`PendingCommandSet` represents a local intention to submit. It does not create a durable server record. A queued acknowledgement assigns a turn ID, but the SDK does not display that as completed work. A user-message item carrying the command ID can materialize it. A durable rejection instead retires the pending entry and restores the user's input.[^intent][^tests]

The cookbook's replay scenario uses one command ID and one payload. After a lost acknowledgement the client can ask again with that identity, rather than starting a second turn. Reusing the ID with different content is an error. The fixture replays recorded server messages: it tests what a client must do, not crash safety of an arbitrary server implementation.[^replay] For Stead, a peer that lacks an equivalent contract must not get an automatic resend after an ambiguous disconnect.

## What survives a host crash?

The SDK reads the handshake's `sessionDurability` before it needs recovery. Its protocol treats an absent field as durable for older hosts, but it does not extend that promise to a new value it cannot interpret.[^profile] We imported `readSessionDurability` and `survivesHostDeath` from the pinned file under Node 22.23.1. Omitted and `durable` returned true for survival. `ephemeral` and an unrecognized `future` returned false. No host process or model participated.

The upstream cookbook distinguishes a release-binary crash scenario from a synthetic ephemeral session. For a durable host, it writes a fact after session creation and checks that fact after resuming on a fresh process. For an ephemeral host it marks unfinished items terminal-unknown and gives pending inputs back without automatic resubmission. A bare session ID is a poor recovery test: the host can reclaim a session containing only its start records.[^death] We read those scenarios rather than executing them. For Stead, the useful acceptance condition is recovering a known fact, not obtaining an ID again.

The [versioned vendor excerpts](../tool-harness/2026-12-05-coding-agent-vendor-evidence.json) preserve the passages cited here under `muse`. The `observed.revision` identifies the checkout, not those pages.

[^muse]: [Meta, Muse Code workers, reviewers, and supported models](https://dev.meta.ai/lp/muse-code).

[^profile]: [Durability negotiation and survival predicate](https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-ts/src/facade/host-death.ts#L40-L71).

[^intent]: [Client intent versus durable server records](https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-ts/src/pending/pending-command-set.ts#L1-L19).

[^replay]: [Recorded command replay and rejection scenarios](https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-cookbook/src/recipes/retry-without-double-submitting.ts#L4-L39).

[^death]: [Real-host and synthetic recovery scenarios](https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-cookbook/src/recipes/survive-the-host-dying.ts#L8-L49).

[^tests]: [Queued command launch versus rejection tests](https://github.com/meta-models/muse-code-sdk/blob/e6ef4a64473d9865d3dfb385688ec2caab09e5dc/clients/sdk-ts/test/pending-command-set.test.ts#L50-L94).
