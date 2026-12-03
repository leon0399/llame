---
---

- Move compaction checkpoint publication (`resolveCompactionDigest`, `publishCompactionCheckpoint`, `publishCheckpointInTransaction`, `publishPreStepCompaction`, and the digest-companion and epoch re-bake steps they share) out of `RunExecutionService` into `CompactionCheckpoints` (`apps/api/src/runs/execution/`). Seven methods move unchanged. These logs now carry the `CompactionCheckpoints` logger name.
- Move `settleTerminalRun` into `RunSettlement`, which now injects `PostTurnWork`. `RunExecutionService.settleTerminalRun` stays as the worker-facing port and delegates, so the boundary collaborators that follow settle a Run without a reference back to the service.
- Move the durable-wait suspensions (`suspendCompactionForQuota`, `suspendCutForQuota`, `failedSendQuotaWait`, `quotaBoundaryFields`, and the `waitService` accessor) out of `RunExecutionService` into `RunSuspension`. Five methods move unchanged except that `settleTerminalRun` is called on `RunSettlement`; `suspendCompactionForQuota` stays on the service as a delegating port. `compactionSummaryPrefixFingerprint` moves to its own module, which the service re-exports, and four service types are now exported.
