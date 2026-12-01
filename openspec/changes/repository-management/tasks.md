# Tasks

## Delivery graph

Use `$gh-stack` for each branch transition and `$openspec-apply-change` for each implementation layer. Create no implementation branch before the published proposal satisfies `CONTRIBUTING.md` approval rules. Scope approval in conversation is recorded in the proposal.

| Layer | Branch                               | Parent                               | Ownership                                                                      | Authored estimate | Exit evidence                                              |
| ----- | ------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------ | ----------------- | ---------------------------------------------------------- |
| L0    | `repository-management/proposal`     | `master`                             | Proposal, design, delta, and task plan                                         | 650-850 lines     | Strict validation and independent review                   |
| L1    | `repository-management/live-refs`    | `repository-management/proposal`     | Authorized daemon-backed trees, bounded listing, and Project association reads | 1,200-1,900 lines | API and protocol tests, foreign-owner refusal, load bounds |
| L2    | `repository-management/safe-removal` | `repository-management/live-refs`    | Durable execution exclusion and explicit force operation                       | 1,800-2,800 lines | Concurrent-use, crash, RLS, and Rust Git tests             |
| L3    | `repository-management/catalog-ui`   | `repository-management/safe-removal` | Catalog, live ref display, unregister, unlink, and confirmation dialogs        | 1,300-2,000 lines | Stories and focused browser tests                          |
| L4    | `repository-management/finalize`     | `repository-management/catalog-ui`   | Canonical spec sync and archive readiness                                      | 300-500 lines     | Full strict spec validation                                |

Each implementation layer can merge after its parent. L2 must keep reservations, all admission participants, and force removal together. Do not split that safety invariant to meet the review-size target. Generated protocol bindings, OpenAPI, clients, and migration snapshots count separately from authored estimates. No parallel implementation branch is planned.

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

- [ ] 2.1 Add durable removal operations and execution-path uses with forced RLS, Machine advisory locking, and the pinned `app_rls` overlap function. Update provisioning grants and generate additive migrations. Prove repeat application on a disposable database and verify foreign-owner access fails closed.
- [ ] 2.2 Integrate Run admission, Workspace changes, explicit native-tool paths, and background-job use with removal ordering. Persist canonical job paths at dispatch and promotion; retain prior Run roots and unknown/lost uses. Release native-attempt uses only after executor-confirmed settlement. Verify concurrent starts, secondary roots, equal/ancestor/descendant paths, non-overlapping similar prefixes, shared physical paths across owners, jobs and native attempts after terminal Runs, and caller cancellation before native settlement.
- [ ] 2.9 Add private daemon physical-identity and mount-topology evidence to admission and removal coordination. Verify exact bind aliases, descendant bind mounts, physical ancestry, unrelated same-filesystem directories, incomplete proof refusal, and topology changes in isolated mount-namespace fixtures. Refuse mounted targets and nested mounts with 409 `worktree_mount_present`, including ignored same-filesystem bind mounts and volumes, with or without recorded use. Verify no file or Git-registration mutation and no identity evidence in owner/model output.
- [ ] 2.3 Add recorded removal outcomes, the read-only daemon receipt query, and reconciliation. Bind receipts to original path and force inputs. Verify process loss, daemon response loss, cache expiry, duplicate requests, and unresolved outcomes never release protection or replay mutations. Add the operator-only `repositories:resolve-removal` command and test missing attestation, completed removal, intact worktree, and inconsistent state, including a failed receipt with surviving directory and absent Git registration. Document the required Machine maintenance procedure.
- [ ] 2.8 Add operator-only `repositories:resolve-path-use` with the same quiescence attestation and audit contract. Verify lost-job recovery, missing attestation, active/mismatched/unavailable refusal, and preservation of all other uses and removal reservations.
- [ ] 2.4 Add the validated `force` query parameter through API, executor, protobuf, and Rust Git command construction. Update protocol version. Verify absent/false input preserves ordinary removal, true selects force, malformed/repeated values return 422, and body input cannot enable force. Verify branch, policy, root, and live-use guards.
- [ ] 2.5 Verify real temporary Git repositories for dirty, unpushed, missing-lease, detached, submodule, locked, and unreadable cases. Assert the row remains on failed or unknown filesystem outcomes.
- [ ] 2.6 Regenerate protocol bindings and OpenAPI/client outputs. Verify reproducible generation, Rust checks, API lint, typecheck, coverage, build, and isolated integration tests.
- [ ] 2.7 Update affected operator/API documentation, the shared changeset, and any completed roadmap entry. Verify Markdown, format, and diff checks. Record rollout and rollback constraints without deployment.

## 3. Management UI: L3

- [ ] 3.1 Add the authenticated catalog route and navigation entry. Reuse tree/detail components in Project views. Verify repositories with and without Project links, per-Machine main checkouts, registered/discovered children, locked/prunable flags, and complete/partial/offline states in stories.
- [ ] 3.2 Add bounded expanded-subtree queries with expiry-aware refresh, shared-read cancellation, zero automatic retries, freshness labels, and commit copy. Verify one request supplies many worktrees, collapse stops refresh, external changes appear after expiry, and failed/partial reads never imply empty or missing inventories. Verify child denial clears its live data, main-root/tool denial clears the entire live subtree and discovered entries, and both preserve owner metadata.
- [ ] 3.7 Add explicit registration for discovered entries through the existing registration endpoint. Verify reauthorization, successful query invalidation, no removal before registration, no inferred foreign Chat identity, and unregister followed by discovered state without automatic record recreation.
- [ ] 3.3 Add unregister and discoverable Project unlink actions. Verify confirmation, cancellation, preserved files, child-worktree refusal, and query invalidation across both views.
- [ ] 3.4 Add separate ordinary and force removal dialogs. Verify target/Machine identification, explicit data-loss text, detached-commit risk, Cancel focus, pending submission, and no automatic force escalation. Verify mount refusal offers no force override, and unknown/incomplete states show their distinct operator-recovery messages without retry authority.
- [ ] 3.5 Run consumer stories and focused product E2E against isolated ports and databases. Verify negative owner access and a live Run that blocks force removal. Return preview URLs for rendered stories.
- [ ] 3.6 Update owner documentation, the shared changeset, and completed roadmap entries. Verify web lint, typecheck, coverage, build, Markdown lint, format, and diff checks.

## 4. Finalize: L4

- [ ] 4.1 Enter `repository-management/finalize` through `$gh-stack` before `$openspec-sync-specs` writes. Verify branch ancestry and every implementation checkbox.
- [ ] 4.2 Synchronize the repository delta and any required architecture wording. Verify preserved ordinary-removal scenarios and the new force, live-read, and isolation scenarios.
- [ ] 4.3 Record published-head CI, proposal approval, review completion, and unresolved-thread evidence as prose. Verify archive readiness and strict validation of all specs and changes.

After these tasks pass, `$openspec-archive-change` owns archive movement. Publish the finalize draft only within publication authorization. Self-review, GitHub review, monitoring, and explicit merge permission follow the repository policy. These post-archive gates are not archive-readiness checkboxes.

## Verification environment

Never use Leo's live database or stop the live agent. Use disposable Git repositories, test daemons, and isolated test databases. Check listening ports before browser tests. If the default E2E setup conflicts with live services, configure isolated ports instead of terminating those services. Do not apply migrations or deploy the result in this task.
