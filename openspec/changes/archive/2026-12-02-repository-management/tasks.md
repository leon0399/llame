# Tasks

## Delivery graph

Use `$gh-stack` for each branch transition and `$openspec-apply-change` for each implementation layer. Create no implementation branch before the published proposal satisfies `CONTRIBUTING.md` approval rules. Scope approval in conversation is recorded in the proposal.

| Layer | Branch                               | Parent                               | Ownership                                                                      | Authored estimate | Exit evidence                                              |
| ----- | ------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------ | ----------------- | ---------------------------------------------------------- |
| L0    | `repository-management/proposal`     | `master`                             | Proposal, design, delta, and task plan                                         | 650-850 lines     | Strict validation and independent review                   |
| L1    | `repository-management/live-refs`    | `repository-management/proposal`     | Authorized daemon-backed trees, bounded listing, and Project association reads | 1,200-1,900 lines | API and protocol tests, foreign-owner refusal, load bounds |
| L2    | `repository-management/safe-removal` | `repository-management/live-refs`    | Existing lifecycle guards and explicit force operation                         | 1,800-2,800 lines | Concurrent admission, owner isolation, and Rust Git tests  |
| L3    | `repository-management/catalog-ui`   | `repository-management/safe-removal` | Catalog, live ref display, unregister, unlink, and confirmation dialogs        | 1,300-2,000 lines | Stories and focused browser tests                          |
| L4    | `repository-management/finalize`     | `repository-management/catalog-ui`   | Canonical spec sync and archive readiness                                      | 300-500 lines     | Full strict spec validation                                |

Each implementation layer can merge after its parent. L2 keeps the existing-row busy guard and force removal together. No execution-path reservation system or new migration is required. Generated protocol bindings, OpenAPI, clients, and migration snapshots count separately from authored estimates. No parallel implementation branch is planned.

Leo explicitly approved specification revision `450a24720` and authorized implementation, publication, and review handling in the active implementation session. The approval is recorded on [proposal PR #2039](https://github.com/leon0399/llame/pull/2039#issuecomment-7292989821).

Feature [#2042](https://github.com/leon0399/llame/issues/2042) owns the change. L1 closes [#2043](https://github.com/leon0399/llame/issues/2043), L2 closes [#2044](https://github.com/leon0399/llame/issues/2044), and L3 closes [#2045](https://github.com/leon0399/llame/issues/2045) plus the parent feature. Native dependencies order those cutovers. L0 and L4 close no feature issue. Merge still requires a separate owner decision.

## 1. Live reads: L1

- [x] 1.1 Add `GET /api/v1/checkouts/:id/worktrees` for owned main checkouts. Extend the daemon list contract with observation time, completeness, and path-state evidence. Reuse its parser and one Git list operation per main checkout. Verify foreign IDs return 404, linked-checkout IDs return 422, changed main roots fail, external branch changes appear, and detached/unborn refs normalize correctly.
- [x] 1.2 Reconcile observed entries with owner records and apply per-entry policy before output. Verify discovered registration, foreign-record isolation, denied observed-path redaction, retained owned metadata with denied observation, complete-only absent-registration claims, stale Git paths, replaced linked directories, partial/offline row retention, and over-limit output refusal.
- [x] 1.6 Add daemon-side coalescing, five-second snapshot reuse, bounded cache memory, and two-listing admission across API processes. Propagate deadlines/cancellation through root canonicalization and Git execution. Verify one Git process for concurrent identical reads, busy refusal for distinct excess reads, shared-reader cancellation, all-reader cancellation, expiry, root-generation isolation, and add/remove invalidation.
- [x] 1.3 Add the owner-scoped repository-to-Project association read. Verify repositories without links and isolation between owners.
- [x] 1.4 Update protocol version and regenerate protocol bindings, OpenAPI, and web clients. Verify Rust listing tests, protocol checks, OpenAPI lint, and a second generation produces no diff. Verify old daemons return update-required without an incomplete tree masquerading as complete.
- [x] 1.5 Update affected API documentation and create `.changeset/repository-management.md`. Verify Markdown lint, relevant workspace lint, typecheck, tests, coverage, build, format, and diff checks.

## 2. Safe removal: L2

- [x] 2.1 Remove the discarded execution-path schema and migrations. Reuse existing lifecycle records; verify no new tables or SQL migrations remain. Record the one-migration-per-PR rule.
- [x] 2.2 Guard removal with existing checkout and Chat row locks, nonterminal Runs, and running jobs. Verify known bound and lease Chat use, owner isolation, and concurrent admission against the locked Chat.
- [x] 2.3 Retain checkout metadata on Git failure or timeout. Verify no automatic mutation retry or force escalation.
- [x] 2.4 Validate the force query, forward it through the existing Git RPC, and retain the parent repository separately from the target. Verify ordinary behavior, malformed/repeated input, body input, policy, and foreign IDs.
- [x] 2.5 Verify temporary Git repositories: dirty refusal, explicit force removal, locked refusal, branch retention, registration cleanup, and top-level/nested/dangling symlinks without target deletion.
- [x] 2.6 Generate protocol and API/client contracts. Run focused local checks; delegate heavy build, test, coverage, and mutation jobs to CI.
- [x] 2.7 Update operator documentation and the changeset. Keep the live daemon, database, and processes unchanged.

## 3. Management UI: L3

- [x] 3.1 Add the authenticated catalog route and navigation entry. Reuse tree/detail components in Project views. Verify repositories with and without Project links, per-Machine main checkouts, registered/discovered children, locked/prunable flags, and complete/partial/offline states in stories.
- [x] 3.2 Add bounded expanded-subtree queries with expiry-aware refresh, shared-read cancellation, zero automatic retries, freshness labels, and commit copy. Verify one request supplies many worktrees, collapse stops refresh, external changes appear after expiry, and failed/partial reads never imply empty or missing inventories. Verify child denial clears its live data, main-root/tool denial clears the entire live subtree and discovered entries, and both preserve owner metadata.
- [x] 3.7 Add explicit registration for discovered entries through the existing registration endpoint. Verify reauthorization, successful query invalidation, no removal before registration, no inferred foreign Chat identity, and unregister followed by discovered state without automatic record recreation.
- [x] 3.3 Add unregister and discoverable Project unlink actions. Verify confirmation, cancellation, preserved files, child-worktree refusal, and query invalidation across both views.
- [x] 3.4 Add separate ordinary and force removal dialogs. Verify target/Machine identification, explicit data-loss text, detached-commit risk, Cancel focus, pending submission, and no automatic force escalation. Verify policy and active-use refusals offer no force override, and failed removal never triggers an automatic retry.
- [x] 3.5 Run consumer stories and focused product E2E against isolated ports and databases. Verify negative owner access and a live Run that blocks force removal. Return preview URLs for rendered stories.
- [x] 3.6 Update owner documentation, the shared changeset, and completed roadmap entries. Verify web lint, typecheck, coverage, build, Markdown lint, format, and diff checks.

## 4. Finalize: L4

- [x] 4.1 Enter `repository-management/finalize` through `$gh-stack` before `$openspec-sync-specs` writes. Verify branch ancestry and every implementation checkbox.
- [x] 4.2 Synchronize the repository delta and any required architecture wording. Verify preserved ordinary-removal scenarios and the new force, live-read, and isolation scenarios.
- [x] 4.3 Record published-head CI, proposal approval, review completion, and unresolved-thread evidence as prose. Verify archive readiness and strict validation of all specs and changes.

Finalize evidence. The proposal merged as #2039 (e1d0d4338) on 2026-12-01. The
live-inventory layer merged as #2046 (cf221004d) on 2026-12-01. The safe-removal
layer merged as #2049 (67f2c9d44) on 2026-12-02, and its published head
694eba932 passed CI. The catalog layer merged as #2057 (e44199024) on
2026-12-02. Its published head 399dab93e passed 53 checks, including product
E2E, web, Storybook, API, and Rust jobs. zizmor and CodeQL were still queued at
the merge; earlier zizmor runs failed only because the runner could not pull the
zizmor image. The finalize layer, with the canonical spec sync, merged as #2062 (14712208d) on
2026-12-02; this archive move follows it. None of the layers has an unresolved
review thread.
CodeRabbit's standing change request remains on #2049 and #2057 until the owner
dismisses it. The cubic thread about the built-preview Playwright suite was
accepted by the owner as a documented testing exception.

After these tasks pass, `$openspec-archive-change` owns archive movement. Publish the finalize draft only within publication authorization. Self-review, GitHub review, monitoring, and explicit merge permission follow the repository policy. These post-archive gates are not archive-readiness checkboxes.

## Verification environment

Never use Leo's live database or stop the live agent. Use disposable Git repositories, test daemons, and isolated test databases. Check listening ports before browser tests. If the default E2E setup conflicts with live services, configure isolated ports instead of terminating those services. Do not apply migrations or deploy the result in this task.
