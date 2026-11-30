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

Estimates against each immediate parent: proposal ≈ 500 authored lines,
daemon ≈ 1,750, hub ≈ 1,300, finalize ≈ 60. The daemon layer changes
registration, ships matching wire consumers, and exposes the conventional
file before the hub uses it as context. Both sides of the protocol cutover
ship together. The daemon layer closes #2017; the hub layer closes #2018
and #2016. Finalize owns spec sync and archive movement only.

## 1. `machine-instructions/daemon` — mixed addresses, migration, and wire cutover

Task 1.1 preserves the original implementation history. Its migration-command
and automatic-translation clauses are historical, not implementation instructions.
Task 1.6 supersedes those clauses with manual-only migration. Do not implement
or restore a migration command.

- [x] 1.1 Replace `roots` with `paths`. Parse the exact and terminal `/**` forms. Update path registration CLI and provisioning callers. Add the offline `paths migrate` command. Verify translation of existing roots including `/`, preservation of limits, rejection of legacy and mixed inputs during normal startup, and unchanged reach after migration.
- [x] 1.2 Keep the prefix matcher for directory-root callers. Add equality admission for exact paths on file stat, file read, edit, and write. Keep directory list and all other tree callers on the directory-root check. Verify missing-file creation under an existing parent, allowed read and edit, refusal of siblings and children, and refusal of a directory list, recursive search, Workspace entry, command working directory, and git operation through an exact entry. Verify an admitted link preserves the link on edit and an unregistered target is refused.
- [x] 1.3 Add `LLAME.md` beside `config.toml` as a deduplicated exact entry. Report entry scope and optional `instruction_file` in `ListPathsResponse`. Bump `proto/protocol.json` and the hub constant in `packages/machine-protocol/src/protocol-version.ts` together. Add a parity check to `proto:check`. Regenerate bindings and verify `proto:check`, `proto:breaking`, and a matching-version handshake. Verify bootstrap is unchanged and the absent file still has an address.
- [x] 1.4 Adapt hub wire consumers to keep exact entries out of directory anchors and status disks. List exact entries and directory roots in registration order in `read machine://<name>`. Verify both kinds are distinguishable, the locators round-trip, and existing directory consumers retain their behavior.
- [x] 1.5 Document CLI, migration and rollback, exact-path behavior, and the fixed file location in operator and reference docs. Create `.changeset/machine-instructions.md`. Run the touched Rust and API tests, Rust format and Clippy, and the Markdown checks.

- [x] 1.6 Remove the migration command and legacy configuration parser at the owner's request in [#2020](https://github.com/leon0399/llame/pull/2020#discussion_r4740051223). This supersedes the automatic migration portion of completed task 1.1. Verify legacy and mixed configurations fail without mutation, the removed command is unavailable, and a manual replacement preserves directory scope and limits. Update the contract and operator procedure.

- [x] 1.7 Clarify directory-only Machine status fields. Replace public `roots` with `directoryRoots`, `rootDisks` with `directoryFilesystems`, and each record's `root` with `directory`. Update REST and live contracts, generated clients, fixtures, and UI labels without aliases. Verify unchanged capacity calculations, exact-entry exclusion, focused tests, lint, types, and repeatable generation.

## 2. `machine-instructions/hub` — Machine context tier

- [x] 2.1 Get the reported path from the cached path list in `machine-instruction-scope.ts`. Probe it and use the existing audited page reader. Verify an absent field, a missing, empty, or non-regular file, and a denied read do not add a block. Verify path-list discovery adds no extra call and the directory chain does not change.
- [x] 2.2 Include the file in existing triggers even when no directory chain starts. Use the selected Machine locator as its label and canonical identity as the seen key. Verify same-Machine link dedupe, distinct seen keys for identical paths on two Machines, scope, nested import order, the 32 KiB bound, neutralization, and replay with the existing producer and render tests.
- [x] 2.3 Exercise the path through the host Machine daemon in a focused integration test. Verify owner-visible metadata, an allowed write and a rejected write, and use of the edited body at the next eligible epoch load. Verify unchanged model input when the file is absent.
- [x] 2.4 Document the tier and shared audience in `docs/product/reference/instruction-files.md` and `docs/product/operator/machines.md`. Add **Machine instruction file** to the glossary. Amend `.changeset/machine-instructions.md`. Run the focused API tests, API lint and typecheck, `pnpm lint:markdown`, and `pnpm format:check`.

## 3. `machine-instructions/finalize` — spec sync and archive

- [x] 3.1 Enter `machine-instructions/finalize` with `$gh-stack` before `$openspec-sync-specs` writes. Verify `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`.
- [x] 3.2 Confirm all implementation tasks and published-head readiness evidence before archive. Record the GitHub evidence once in the finalize commit.

### Archive follow-up evidence

The original finalize layer merged before archive. The owner requested this
archive-only follow-up from `master` after all four layers merged. The follow-up
branch is `machine-instructions/archive-follow-up`; it changes no runtime code
or canonical specification.

- Proposal approval is established by [#2019](https://github.com/leon0399/llame/pull/2019) landing on `master` as `cc03032799b5808db54ebf1ba7efb82520542a93`.
- Leo merged [#2020](https://github.com/leon0399/llame/pull/2020) at published head `dd059130cbb8ac71793cca3f83762668fc9b683d` and [#2028](https://github.com/leon0399/llame/pull/2028) at `00afc33cf74d479f1331879818b0d3af857a7833`. Their implementation CI passed, including all API shards, mutation testing, and product E2E. Cancelled duplicate runs had passing replacements.
- Codex reported no major issues on both implementation heads. Other review coverage was not complete when Leo merged. Those merge decisions ended monitoring; they do not retrospectively complete missing reviews. Indent lacked credits, Cubic was absent, and CodeRabbit reported a rate limit on the proposal.
- Leo merged [#2034](https://github.com/leon0399/llame/pull/2034) at `e26880cccaef316a53c85507169bf5716bdb3578` as `86630ea5f6ae612333e7f41465da3fe0ef26a16d`. Its head checks passed, with expected skips and Pullfrog cancelled before completion. Greptile approved that head.
- The GitHub readback found no unresolved review threads on any of the four PRs. The later `git-ai` checks failed on #2019, #2020, and #2028; their cause remains undiagnosed. The finalize PR's `git-ai` check passed. No claim of fully green historical checks is made.
- Before archive, all 18 delta requirement blocks matched canonical specifications exactly. Strict validation passed for 71 specifications and all 75 active items.
- Delivery Project synchronization remains blocked by missing `read:project`. No deployment was performed or inferred from merge.

After readiness, run `$openspec-archive-change` and verify the archive and
`git diff --check`. Publication, self-review, review monitoring, and merge
follow the PR gates in `CONTRIBUTING.md`.
