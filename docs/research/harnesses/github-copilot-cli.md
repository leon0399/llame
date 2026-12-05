---
type: Reference
title: GitHub Copilot CLI
description: Copilot Fusion chooses direct execution, conditional escalation, or read-only critique for each prompt.
tags: [coding-agents, routing, delegation]
status: stable
resource: https://github.com/github/copilot-cli/tree/cacfc26a2e3196a4ac29c713859a020c8b9de518
observed:
  date: "2026-12-05"
  revision: "cacfc26a2e3196a4ac29c713859a020c8b9de518"
sources:
  - id: fusion
    resource: https://github.blog/changelog/2026-11-17-route-and-orchestrate-models-with-github-copilot-fusion/
  - id: delegation
    resource: https://github.blog/ai-and-ml/how-we-made-github-copilot-cli-more-selective-about-delegation/
  - id: image
    resource: "https://github.com/github/copilot-cli/blob/cacfc26a2e3196a4ac29c713859a020c8b9de518/container/Dockerfile#L28-L67"
    title: "Release download and runtime image"
  - id: start
    resource: "https://github.com/github/copilot-cli/blob/cacfc26a2e3196a4ac29c713859a020c8b9de518/container/entrypoint.sh#L6-L47"
    title: "Server startup checks"
  - id: wait
    resource: "https://github.com/github/copilot-sdk/blob/64f2369f9bceed99e86f0e97bafe58cb43813f49/nodejs/src/session.ts#L1107-L1128"
    title: "Which message completes a wait"
  - id: permission
    resource: "https://github.com/github/copilot-sdk/blob/64f2369f9bceed99e86f0e97bafe58cb43813f49/nodejs/src/session.ts#L2132-L2186"
    title: "Request-bound permission reply"
  - id: release
    resource: "https://github.com/github/copilot-cli/blob/6bf6e8df26da5409e0b4dd779528900770e86edc/changelog.md#L1-L15"
    title: "Changelog present at the evaluated CLI tag"
---

# GitHub Copilot CLI

Copilot Fusion is a selectable execution policy in the CLI. The user picks an effort level. Fusion chooses from the organization's enabled models and decides how many need to participate.[^fusion]

- **Single:** One model uses tools and finishes the task.
- **Cascade:** An efficient model drafts the answer. A quality check accepts it or sends the task to a stronger model for a fresh attempt.
- **Critique:** A read-only critic checks the draft. The original model owns any revision.

These policies address different costs. Cascade can avoid paying for a stronger model. Critique can preserve work that a second attempt would repeat. Neither is ordinary failover: both can act on a successful response of insufficient quality.[^fusion]

The CLI also changed when it delegates repository work. The parent keeps focused edits, delegates independent investigations, and passes known facts so a child need not repeat the search. GitHub reports 23% fewer tool failures per session and 5% lower P95 user wait in a production A/B test. Those are delegation measurements, not Fusion benchmark results.[^delegation]

The [coding agent comparison](../tool-harness/2026-12-05-coding-agent-index.md) separates the tested configuration from the fixed-model control. GitHub documents the router. The public SDK and distribution provide independent evidence about the execution boundary, not the private benchmark traces.

## What runs where

The CLI distribution and SDK are separate checkouts. The image downloads a versioned release archive, checks its SHA-256, installs `copilot` and runs it as UID 10001 with self-update disabled. The image does not build Fusion from source.[^image] The benchmark used CLI 1.0.117. Its Git tag resolves, but the changelog at that tag starts at 1.0.116. Neither the tag nor today's SDK identifies the service-side router revision.[^release]

The container entrypoint requires a connection secret before opening its TCP listener. We ran the entrypoint with an empty environment and no server binary. It printed the missing-secret diagnostic and exited 1 before launch. The optional generated-secret mode writes the generated value to stderr. A host should not forward that startup stream into Chat history.[^start]

## Whose answer ends the turn?

The Node SDK distinguishes a response to this send from general session activity. In supported runtimes `sendAndWait` correlates the response to the message. A child agent's message cannot supply the root reply. Older runtimes use a session-idle or Autopilot-stop event instead. A timeout ends the caller's wait without aborting the work. Even Autopilot completion does not terminate attached shells.[^wait]

Permission delivery has its own identity. The SDK calls the handler with session and request IDs. It sends the decision against the pending request, does nothing after disconnect, and attempts a `user-not-available` reply if handling fails. None of those outcomes proves a shell action finished.[^permission]

## What to test in Stead

GitHub's [HydraFusion engineering account](https://github.blog/ai-and-ml/github-copilot/project-hydrafusion-frontier-quality-via-multi-model-orchestration/) describes a tool-less critic from another model family, one revision, and accounting for retries as well as successful legs. It reports no patch application after cancellation or failed validation. This describes the research preview, not a recovered trace of the measured Fusion Max release.

A useful experiment gives the critic a patch and test output, but no write tool. Have one solver own revisions. Check the final tree independently, and record whether a timeout merely ended the wait or actually stopped the solver. Otherwise an apparent cost saving can be unfinished work running outside the measurement.

The [versioned vendor excerpts](../tool-harness/2026-12-05-coding-agent-vendor-evidence.json) preserve the passages cited here under `fusion`, `delegation`, `hydrafusion`. The `observed.revision` identifies the checkout, not those pages.

[^fusion]: [GitHub, Copilot Fusion workflows and model policy](https://github.blog/changelog/2026-11-17-route-and-orchestrate-models-with-github-copilot-fusion/).

[^delegation]: [GitHub, smarter delegation in CLI 1.0.42](https://github.blog/ai-and-ml/how-we-made-github-copilot-cli-more-selective-about-delegation/).

[^image]: [Release download and runtime image](https://github.com/github/copilot-cli/blob/cacfc26a2e3196a4ac29c713859a020c8b9de518/container/Dockerfile#L28-L67).

[^start]: [Server startup checks](https://github.com/github/copilot-cli/blob/cacfc26a2e3196a4ac29c713859a020c8b9de518/container/entrypoint.sh#L6-L47).

[^wait]: [Which message completes a wait](https://github.com/github/copilot-sdk/blob/64f2369f9bceed99e86f0e97bafe58cb43813f49/nodejs/src/session.ts#L1107-L1128).

[^permission]: [Request-bound permission reply](https://github.com/github/copilot-sdk/blob/64f2369f9bceed99e86f0e97bafe58cb43813f49/nodejs/src/session.ts#L2132-L2186).

[^release]: [Changelog present at the evaluated CLI tag](https://github.com/github/copilot-cli/blob/6bf6e8df26da5409e0b4dd779528900770e86edc/changelog.md#L1-L15).
