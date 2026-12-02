# Tasks

## Delivery graph

`master <- workspace-pin/proposal-amendment <- workspace-pin/admission <- workspace-pin/finalize`

- Original proposal #2050 is merged. Its persisted Run scope contract is superseded only after approval of this amendment.
- `workspace-pin/proposal-amendment` from updated `master`: amend planning artifacts only. Estimate: 150 to 250 authored lines. Refs #2048. Exit evidence: strict change validation and approval of the published revision.
- `workspace-pin/admission` from the approved amendment: adapt paused draft #2054 to the Chat Workspace model. Do not resume implementation, CI fixes, or review processing before approval. Rebase this layer onto the approved amendment before edits. Deliver owner controls, durable Chat state, Machine path evidence, and Hub admission as one feature. Estimate: 1,600 to 2,300 authored lines plus generated contracts. Exit evidence: focused Machine, API, and browser tests and passing published-head CI. Closes #2048. No cutover sub-issue.
- `workspace-pin/finalize` from `workspace-pin/admission`: synchronize canonical specs and archive the completed change. Estimate: 250 to 350 authored lines. Exit evidence: strict all-spec and all-change validation. Refs #2048.

The proposal can merge on its own. Do not expose the owner control without enforcement on every worker that can execute pinned Runs. The implementation is independently mergeable once the proposal is approved. Use `$gh-stack` to enter the named layer before edits. Use `$openspec-apply-change` for the assigned implementation tasks after approval.

## 1. Workspace pin delivery

- [x] 1.1 Persist one Chat Workspace with canonical `root` and nullable `workspace-write` pin. Keep generation internally. Reject `workspace-only` and other unsupported modes. Serialize owner changes with admission under one Chat lock. Prove persistence, A → B → A stale generation rejection, cross-owner denial, and refusal while queued or waiting Runs remain nonterminal with database-backed tests.
- [x] 1.2 Load Chat Workspace state into each Run attempt without a persisted Run scope snapshot. Carry the whole Workspace through owner forks, including null-root unavailable pins. Prove recovery fails closed on state-load failure, concurrent admission and pin changes have one order, a queued Run cannot be retargeted, and detach cannot widen covered access. Prove an outage preserves root and pin and only owner removal restores unbound defaults.
- [x] 1.3 Expose verified canonical paths in internal Machine metadata for existing and absent destinations. Prove path resolution through an existing ancestor and a dangling link with Machine fixtures. Regenerate wire output and verify a second generation has no diff.
- [x] 1.4 Enforce the Hub ceiling before probes for disallowed projected targets and before dispatch for disallowed resolved targets. Exercise tool dispatch with sibling prefixes, aliases, another Machine, direct SSH `cwd`, out-of-tree links, missing metadata, and `bypass`. Exercise `enter_workspace` with a worktree argument and `exit_workspace` in a pinned Run. Assert no mutation, worktree creation, or Bash start takes place on denial. Prove an in-scope edit, new file, and Bash call succeed. Prove an otherwise-authorized read outside the Workspace still succeeds in a pinned Run. Prove otherwise-authorized Knowledge and connector calls still run in a pinned Run. Check superseded delivery before a probe and after a probe response. Prove migrated and new unpinned Runs use ordinary Workspace transitions, mutations, and Bash without pin preflight.
- [x] 1.5 Add Pin Workspace and Unpin Workspace to the owner's Session details. Show active and unavailable states and disclose native Bash authority to owner and model. Use a focused browser test for pinning, a subsequent Run, and unpinning. Verify public share and visitor fork projections after a pin denial omit structured scope, the private notice, and the tool part.
- [x] 1.6 Ship the glossary definition, affected tool and Workspace reference docs, and `.changeset/workspace-pin.md`. Run `pnpm lint:markdown` and `git diff --check`.

## 2. Finalize

- [x] 2.1 Enter `workspace-pin/finalize` with `$gh-stack` before running `$openspec-sync-specs`. Check that the canonical scope composes with the Workspace detach, permissions, native-file, and Bash contracts. Run `pnpm exec openspec validate --specs --strict` and `pnpm exec openspec validate --all --strict`.
- [x] 2.2 Verify archive readiness from GitHub: proposal approval, implementation head CI, required bot reviews, and unresolved threads. Record the evidence in the finalize commit before archive movement.

## Finalize evidence

`workspace-pin/finalize` starts at implementation head `d4abcb91d4a6dd278933457f0a4d8eef6099ccb5`. Freshly fetched `origin/master` is an ancestor. The layer changes only canonical specs, this task record, and archive location.

The original proposal [#2050](https://github.com/leon0399/llame/pull/2050) merged as `0af96e2f86f521c768a4efedac49949d1f80f8a4`. The approved Chat-owned amendment [#2055](https://github.com/leon0399/llame/pull/2055) merged as `44319032be2b09187b97f04bb93b1c5f3a801601`. The amendment supersedes the original Run snapshot model.

Implementation [#2054](https://github.com/leon0399/llame/pull/2054) remains open and ready at `d4abcb91d4a6dd278933457f0a4d8eef6099ccb5`. GitHub reports 76 successful checks and one skip on that head. Its [CI workflow](https://github.com/leon0399/llame/actions/runs/46859044233) includes 1,608 web tests and 55 product E2E tests. Current-head Pullfrog, Cubic, and Codex reviews report no new issues. Greptile approves the head. All 42 review threads have dispositions and replies, and none is unresolved. CodeRabbit skips its free-tier file-count limit. Indent has no credits. The watcher reports `# settled` after the ready-push floor.

The canonical sync adds all ten approved `workspace-pin` requirements and updates the complete owner-fork requirement. A block comparison confirms exact delta parity, unchanged unrelated requirements, and retention of every prior scenario and the owner-fork Purpose. The pin adds an admission ceiling to the existing contracts. Workspace projection and detach still follow `workspace-entry`; detach retains the pin and blocks covered fallback calls. Permission modes and existing grants do not bypass the pin. Native-file effect fences and the original dispatch target remain unchanged. Bash checks Machine and working directory, not command text or process effects.

Before archive movement, `pnpm exec openspec validate --specs --strict` passes all 74 specs. `pnpm exec openspec validate --all --strict` passes all 78 items. All planning artifacts are complete and all eight pre-archive tasks are checked. No deployment, database migration, merge, or rollout occurred. Archive movement and finalize publication do not authorize a merge.

## Finalize review clarifications

After the exact initial sync, review identified six places where canonical wording could state existing behavior more explicitly. The canonical specs now name the visitor-fork pin exclusion, private notices and tool parts, and the warning for an unavailable root. The detached-fork scenario explicitly covers an unpinned Chat. The existing unavailable-pin scenario still covers a pinned null root. A temporary-outage scenario permits an otherwise authorized edit only after verification of the unchanged root. It does not permit Workspace transitions or out-of-scope calls. The Machine mutation and Bash requirements now state their preflight-only boundary and retain the original dispatch target despite concurrent path changes.

These clarifications follow the approved design and existing implementation. Evidence includes `remote-machines` recovery scenarios, `admitPinnedTarget`, the detached owner-fork integration test, the shared pin-denial projection test, and the Workspace pin tooltip. They add no application behavior. The archived proposal and deltas retain their approved text; this review record identifies the canonical clarifications after synchronization.

## Workflow follow-up

Run `$openspec-archive-change` after readiness. Publish the finalize draft, complete its review gates, and merge only with explicit permission.
