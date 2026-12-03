# Development

Contributor documentation. Not served to the assistant.

- [Testing](testing.md): test layers, placement rules, mutation testing, and
  the CI job graph.
- [Compaction eval](compaction-eval.md): provider-backed model eval and
  fixture runbook for the production compaction request.
- [Code quality gates](code-quality-targets.md): enforced ceilings, the
  command that owns each, and how their findings are handled.
- [Internal tool SDK](tool-sdk.md): how tools and features register, the
  target shape, and what has shipped.
- [Runtime and package manager](runtime-and-package-manager.md): why Node and
  pnpm, and the pnpm workspace contracts.
- [Mutation gate redesign](mutation-gate-redesign.md): design record for the
  changed-lines mutation gate.
- [Feature delivery](feature-delivery.md): the phases of one feature from
  issue to finalize, and what `tasks.md` must contain.
- [Issues and handoff](issues.md): issue hierarchy, brief sections, handoff
  labels, and pickup/release markers.
- [Project tracking](project-tracking.md): how delivery Project fields follow
  published PR state.
- [Wayfinding](wayfinding.md): how planning maps and decision tickets
  are expressed on GitHub issues.

## Harness comparison

How Stead's tools compare with other agent harnesses, one page per tool.

- [`read` for web URLs](harness-comparison/read.md): Stead against omp,
  Claude Code, OpenCode, OpenClaw, and Gemini CLI, with a per-site adapter
  table.
- [`grep`](harness-comparison/grep.md): search deadlines, scan and response
  budgets, ignore rules, configuration, and incomplete results across seven harnesses.
