# Tasks

Track [#2016](https://github.com/leon0399/llame/issues/2016) and cutovers
[#2017](https://github.com/leon0399/llame/issues/2017) and
[#2018](https://github.com/leon0399/llame/issues/2018). Wait for approval of
`machine-instructions/proposal` before starting implementation. Create each
layer with `$gh-stack` and implement it with `$openspec-apply-change`.

```text
master <- machine-instructions/proposal <- machine-instructions/daemon
       <- machine-instructions/hub <- machine-instructions/finalize
```

Estimates against each immediate parent: proposal ≈ 390 authored lines,
daemon ≈ 500, hub ≈ 1,300, finalize ≈ 60. The daemon exposes the path before
the hub loads it as context. The normal protocol version checks apply to
mixed versions. The daemon layer closes #2017; the hub layer closes #2018
and #2016. Finalize owns spec sync and archive movement only.

## 1. `machine-instructions/daemon` — exact file access and path reporting

- [ ] 1.1 Resolve `LLAME.md` beside the daemon's `config.toml`. Add optional `instruction_file` to `ListRootsResponse`, without adding to `roots`. Bump `protocol.json`, regenerate bindings, and verify `proto:check` and `proto:breaking`. Verify the bootstrap service is unchanged and a missing file still has a reported address.
- [ ] 1.2 Use an exact-path match in the file service. Preserve lexical and canonical checks and the normal native mutation path. Verify file creation under an existing parent, normal reads and edits, and no creation of a missing parent. Check refusal of a sibling, a directory list, a child under a directory named `LLAME.md`, and a link to an unregistered target. Verify a link into a registered root keeps the link on edit. Confirm the allowance does not apply to Workspace, command, or git calls.
- [ ] 1.3 Document the fixed location and file access in `docs/product/operator/machines.md` and the affected locator and tool reference pages. Create `.changeset/machine-instructions.md`. Run the touched Rust tests, Clippy, `cargo fmt --check`, and the Markdown checks.

## 2. `machine-instructions/hub` — Machine context tier

- [ ] 2.1 Get the reported path from the cached root list in `machine-instruction-scope.ts`. Probe it and use the existing audited page reader. Verify an absent field, a missing, empty, or non-regular file, and a denied read do not add a block. Verify root-list discovery adds no extra call and the directory chain does not change.
- [ ] 2.2 Include the file in existing triggers even when no directory chain starts. Use the selected Machine locator as its label and canonical identity as the seen key. Verify epoch dedupe, scope, ordering, the 32 KiB bound, neutralization, and replay with the existing producer and render tests.
- [ ] 2.3 Exercise the path through the host Machine daemon in a focused integration test. Verify owner-visible metadata, an allowed write and a rejected write, and use of the edited body at the next eligible epoch load. Verify unchanged model input when the file is absent.
- [ ] 2.4 Document the tier and shared audience in `docs/product/reference/instruction-files.md` and `docs/product/operator/machines.md`. Add **Machine instruction file** to the glossary. Amend `.changeset/machine-instructions.md`. Run the focused API tests, API lint and typecheck, `pnpm lint:markdown`, and `pnpm format:check`.

## 3. `machine-instructions/finalize` — spec sync and archive

- [ ] 3.1 Enter `machine-instructions/finalize` with `$gh-stack` before `$openspec-sync-specs` writes. Verify `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`.
- [ ] 3.2 Confirm all implementation tasks and published-head readiness evidence before archive. Record the GitHub evidence once in the finalize commit.

After readiness, run `$openspec-archive-change` and verify the archive and
`git diff --check`. Publication, self-review, review monitoring, and merge
follow the PR gates in `CONTRIBUTING.md`.
