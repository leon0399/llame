---
type: Reference
title: Devin Fusion CLI
description: A lead model plans and reviews while a second model works from a brief in its own persistent context.
tags: [coding-agents, delegation, caching]
status: stable
sources:
  - id: cognition
    resource: https://cognition.com/blog/local-fusion
---

# Devin Fusion CLI

Cognition's Fusion uses a different contract from [Copilot Fusion](./github-copilot-cli.md). The user picks two models. The lead interprets the task and writes a brief with constraints and success criteria. The sidekick explores, edits, tests and reports back. The lead reviews the result and can take over.[^cognition]

Each agent keeps its own tools and persistent context. Briefs, results and feedback cross the boundary instead of entire tool histories. This preserves cacheable prefixes and keeps routine execution out of the expensive lead's context. A poor brief can erase the saving if the lead repeats the work. Cognition reports tuning how much exploration to delegate for each model pair.[^cognition]

For Stead, count both agents' work and the cost of corrections before comparing delegation with direct execution. The [index study](../tool-harness/2026-12-05-coding-agent-index.md) uses evaluator results rather than Cognition's older benchmark comparisons. We did not execute Devin.

[^cognition]: [Cognition, Fusion architecture and model-pair tuning](https://cognition.com/blog/local-fusion).
