---
type: Reference
title: GitHub Copilot CLI
description: Copilot Fusion chooses direct execution, conditional escalation, or read-only critique for each prompt.
tags: [coding-agents, routing, delegation]
status: stable
sources:
  - id: fusion
    resource: https://github.blog/changelog/2026-11-17-route-and-orchestrate-models-with-github-copilot-fusion/
  - id: delegation
    resource: https://github.blog/ai-and-ml/how-we-made-github-copilot-cli-more-selective-about-delegation/
---

# GitHub Copilot CLI

Copilot Fusion is a selectable execution policy in the CLI. The user picks an effort level. Fusion chooses from the organization's enabled models and decides how many need to participate.[^fusion]

- **Single:** One model uses tools and finishes the task.
- **Cascade:** An efficient model drafts the answer. A quality check accepts it or sends the task to a stronger model for a fresh attempt.
- **Critique:** A read-only critic checks the draft. The original model owns any revision.

These policies address different costs. Cascade can avoid paying for a stronger model. Critique can preserve work that a second attempt would repeat. Neither is ordinary failover: both can act on a successful response of insufficient quality.[^fusion]

The CLI also changed when it delegates repository work. The parent keeps focused edits, delegates independent investigations, and passes known facts so a child need not repeat the search. GitHub reports 23% fewer tool failures per session and 5% lower P95 user wait in a production A/B test. Those are delegation measurements, not Fusion benchmark results.[^delegation]

The [coding agent comparison](../tool-harness/2026-12-05-coding-agent-index.md) separates the tested configuration from the fixed-model control. We inspected GitHub's published descriptions, not its router or private benchmark traces.

[^fusion]: [GitHub, Copilot Fusion workflows and model policy](https://github.blog/changelog/2026-11-17-route-and-orchestrate-models-with-github-copilot-fusion/).

[^delegation]: [GitHub, smarter delegation in CLI 1.0.42](https://github.blog/ai-and-ml/how-we-made-github-copilot-cli-more-selective-about-delegation/).
