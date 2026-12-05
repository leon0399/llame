---
type: Reference
title: Muse Code
description: Meta describes parallel workers and background reviewers as the default in its terminal coding agent.
tags: [coding-agents, delegation, verification]
status: stable
sources:
  - id: muse
    resource: https://dev.meta.ai/lp/muse-code
---

# Muse Code

Meta describes workers that act in parallel and reviewers that run in the background on every task. Its description of co-training specifically names Muse Spark. Do not assume the same training recipe for Muse Wonder Full, the model in the [index comparison](../tool-harness/2026-12-05-coding-agent-index.md).[^muse]

This default provides a contrast with [Copilot's selective delegation](./github-copilot-cli.md). Independent readers may find evidence in different parts of a repository. If they all inspect the same files, the user pays for duplicated context. Compare distinct relevant files found and answer correctness against a single reader on the same questions. The published score does not tell us how many readers participated.

We read Meta's product description. We did not run Muse or inspect its scheduler.

[^muse]: [Meta, Muse Code workers, reviewers, and supported models](https://dev.meta.ai/lp/muse-code).
