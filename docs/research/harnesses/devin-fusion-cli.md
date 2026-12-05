---
type: Reference
title: Devin Fusion CLI
description: A lead model plans and reviews while a second model works from a brief in its own persistent context.
tags: [coding-agents, delegation, caching]
status: stable
resource: https://github.com/CognitionAI/devin-cli/tree/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9
observed:
  date: "2026-12-05"
  revision: "eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9"
sources:
  - id: cognition
    resource: https://cognition.com/blog/local-fusion
  - id: release
    resource: "https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/DEVELOPMENT.md#L1-L21"
    title: "Release automation scope and package ordering"
  - id: launcher
    resource: "https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/npm/bin/devin.js#L25-L89"
    title: "Platform package, child signals and exit"
  - id: sessions
    resource: "https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/README.md#L30-L67"
    title: "Resume, fork and Fusion controls"
  - id: handoff
    resource: "https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/README.md#L82-L114"
    title: "Headless, cloud handoff and SSH"
---

# Devin Fusion CLI

Cognition's Fusion uses a different contract from [Copilot Fusion](./github-copilot-cli.md). The user picks two models. The lead interprets the task and writes a brief with constraints and success criteria. The sidekick explores, edits, tests and reports back. The lead reviews the result and can take over.[^cognition]

Each agent keeps its own tools and persistent context. Briefs, results and feedback cross the boundary instead of entire tool histories. This preserves cacheable prefixes and keeps routine execution out of the expensive lead's context. A poor brief can erase the saving if the lead repeats the work. Cognition reports tuning how much exploration to delegate for each model pair.[^cognition]

For Stead, count both agents' work and the cost of corrections before comparing delegation with direct execution. The [index study](../tool-harness/2026-12-05-coding-agent-index.md) uses evaluator results rather than Cognition's older benchmark comparisons. We did not execute Devin.

## Follow the executable, not the package name

Cognition explicitly identifies this repository as release automation rather than the CLI source. Its publisher checks a native archive against the manifest, publishes platform packages first, then the common launcher. The JavaScript entrypoint resolves an optional platform package and passes the original arguments and standard streams to its native child.[^release][^launcher] Running the launcher without that package on Linux ARM64 produced the missing-package diagnostic and exit 1. This was an offline negative-path check, not a Fusion run.

The launcher distinguishes terminal signals already delivered to the foreground process group from a signal sent to a headless parent alone. It forwards the latter and propagates the child's signal or exit code. This gives a host evidence about the local process. It says nothing about whether a cloud task has stopped.[^launcher]

## What moves when work changes machine?

The CLI documents separate commands for continuing the last session, resuming a selected session, forking, and reverting the conversation. Headless `-p` prints a response and exits. Cloud mode places work elsewhere. `/handoff` moves a session between local and cloud, and SSH opens a shell on the cloud machine.[^sessions][^handoff] Neither the launcher nor these commands document an atomic transfer of uncommitted changes or pending tool calls. Do not equate conversation rollback with repository rollback.

Cognition's [permission reference](https://docs.devin.ai/cli/reference/permissions) distinguishes direct file edits from shell writes. In Autonomous mode an OS sandbox bounds shell commands, while direct edit tools operate outside that sandbox and still prompt. In Smart mode an uncertain or unavailable judge falls back to asking. The execution mechanism, not the label on a whole session, determines which actions the host can delegate safely.

## Evidence for choosing two models

Cognition reports that a better sidekick can reduce the lead's correction work. Its own FrontierCode example changes the sidekick, keeps the lead, and reports a lower cost per task despite the new sidekick's higher token price.[^cognition] Test this with the lead fixed and count repeated exploration, review rounds and rejected patches. The AA row alone cannot separate model choice, cache reuse, and brief quality. It even spans CLI builds: `3000.11.34` on FrontierCode and `3000.11.31` on the other two components. The routing loop itself is not in the inspected checkout.

The [versioned vendor excerpts](../tool-harness/2026-12-05-coding-agent-vendor-evidence.json) preserve the passages cited here under `cognition`, `devin-permissions`. The `observed.revision` identifies the checkout, not those pages.

[^cognition]: [Cognition, Fusion architecture and model-pair tuning](https://cognition.com/blog/local-fusion).

[^release]: [Release automation scope and package ordering](https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/DEVELOPMENT.md#L1-L21).

[^launcher]: [Platform package, child signals and exit](https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/npm/bin/devin.js#L25-L89).

[^sessions]: [Resume, fork and Fusion controls](https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/README.md#L30-L67).

[^handoff]: [Headless, cloud handoff and SSH](https://github.com/CognitionAI/devin-cli/blob/eb11ea01cfa276b37cf1ffb00cca7dd097fdb5f9/README.md#L82-L114).
