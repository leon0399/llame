# Tasks

Track [#2016](https://github.com/leon0399/llame/issues/2016) and its cutovers
[#2017](https://github.com/leon0399/llame/issues/2017) and
[#2018](https://github.com/leon0399/llame/issues/2018) through
[Project tracking](../../../docs/development/project-tracking.md). This
proposal needs Leo's approval before any implementation layer starts; keep
live status in the Project.

Implementation is one `gh stack` rooted on `master`, one PR per layer, bottom
to top. Every layer is created and published with `$gh-stack`, implemented
with `$openspec-apply-change`, and reviewed per `CONTRIBUTING.md`.

```text
(master) <- machine-instructions/daemon
         <- machine-instructions/hub
         <- machine-instructions/finalize
```

Every layer leaves the repository shippable. After `daemon` merges, the
daemon serves the file and an older hub ignores it; `daemon` closes #2017.
After `hub` merges, the file loads as the broadest tier on every Machine the
hub reaches; `hub` closes #2018 and #2016. `finalize` owns only spec sync,
task records, and archive movement. Estimated authored size against each
layer's parent: proposal ≈ 520, `daemon` ≈ 650, `hub` ≈ 1,700, `finalize`
≈ 60. The first shipping layer creates
`.changeset/machine-instructions.md`; the next amends it.

## 1. `machine-instructions/daemon` — selection, admission, and reporting (closes #2017; design D1, D2, D6)

- [ ] 1.1 Add `repeated Root files` (configured file roots, then the seeded instruction path) and `optional string instruction_file` (selected path, unset when the directory does not resolve) to `ListRootsResponse` in `packages/machine-protocol/proto/stead/machine/v1/machine.proto` and bump the version in `proto/protocol.json`; verify `pnpm --filter @workspace/machine-protocol proto:generate`, `proto:fingerprint`, and `proto:breaking` against `origin/master` all pass
- [ ] 1.2 Accept a `files` list in the daemon configuration (`crates/machine-core/src/config.rs`), validated as absolute paths exactly as `roots` is; verify unit tests for parsing, validation, and an absent list meaning no file roots
- [ ] 1.3 Admit file roots in `RootGuard::resolve` (`crates/machine-core/src/guard.rs`) at their exact path for every call class, refusing every path below or beside them with the outside-root refusal and creating no parent of a file root; verify file-service tests that reads and writes pass through a file root, an absent file root with an existing parent is created, a child path is refused, a write through a symlink updates its target and keeps the link, and a missing parent fails without creating directories
- [ ] 1.4 Seed the Machine instruction file: resolve `<config_dir>/LLAME.md` through `machine_core::paths::config_dir()`, admit it through the same file-root rule, report the selected path in `instruction_file` whether or not the file exists, list it last among `files`, and report none only when the directory does not resolve; verify unit tests for the missing, symlinked, and directory-named cases and that every other path of the configuration directory stays refused
- [ ] 1.5 Verify `cargo test` for the touched crates, `cargo clippy`, and `cargo fmt --check` pass, and that the frozen bootstrap service and its proto file are byte-identical to the parent

## 2. `machine-instructions/hub` — chain-top loading, framing, docs (closes #2018 and #2016; design D2, D3, D4, D5)

- [ ] 2.1 Take the reported path from the root list the probe already caches in `machine-instruction-scope.ts`, probe it with the same `fs.stat` as the chain, and read its body through the same page reader, treating an unset field or a non-regular candidate as absence; verify unit tests with a fake connector for the served, absent, and older-daemon cases and that any number of triggers on one Machine adds no call beyond the cached root list; verify chain anchoring still uses only the `roots` field, so a file root never anchors a chain
- [ ] 2.2 Include the file in the pending trigger set of every Machine-path trigger, rendered before the registered-root chain, keyed by its canonical path in the seen set, under the existing `read` allowlist gate; verify producer unit tests for the entry-loads-first case, the untouched-Machine case, the epoch dedupe, the no-`read` gate, and a permission clause that rejects the reported path loading no block
- [ ] 2.3 Extend the packaged item template with the Machine file's scope, audience, and rank statements, and extend the third-party wording to cover Machine content; verify render tests for the once-stated lines, the `machine://` label, the 32 KiB cut with its omitted-byte notice, and reserved-delimiter neutralization
- [ ] 2.4 Extend the `machine://<name>` listing in `apps/api/src/tools/machine-files.ts` to name each reported file root on its own line, the Machine instruction file included; verify listing tests for configured file roots, the seeded path, and an older daemon that reports none
- [ ] 2.5 Integration test through the host Machine daemon on the pattern of `instruction-files.host.integration.test.ts`: a real `LLAME.md` in a temporary daemon configuration directory loads before the root chain, a write through the reported locator updates the file, a configured file root serves reads and writes at its exact path, a symlinked file serves its target, a missing file changes nothing, and the owner chip lists the loaded path; verify the same outcomes replay from stored items
- [ ] 2.6 Document the tier and framing in `docs/product/reference/instruction-files.md`, the `files` configuration and the instruction file's creation, path resolution, editability under permission rules, and environment-only audience contract in `docs/product/operator/machines.md`, widen the **Machine root** glossary term to a directory tree or a single file, and add the **Machine instruction file** term to `docs/product/glossary.md`; verify `pnpm lint:markdown` and `pnpm format:check`
- [ ] 2.7 Amend `.changeset/machine-instructions.md` for the packages this layer ships; verify the frontmatter names them
- [ ] 2.8 Verify `pnpm --filter api lint`, `typecheck`, and the focused unit and integration suites for the touched modules, and that a fixture with no Machine instruction file produces provider requests byte-identical to the parent

## 3. `machine-instructions/finalize` — spec sync and archive

Enter this layer with `$gh-stack` from the `hub` top before
`$openspec-sync-specs` writes. Its publication, self-review, GitHub review,
and merge are post-archive gates tracked in the PR checklist, not tasks here.

- [ ] 3.1 Run `$openspec-sync-specs`, then `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`; verify both pass
- [ ] 3.2 Confirm `openspec status --change machine-instructions --json` and this file show every task complete, run `$openspec-archive-change`, and verify `git diff --check` is clean and the archive holds the change
