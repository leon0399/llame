---
---

- Move compaction checkpoint publication (`resolveCompactionDigest`, `publishCompactionCheckpoint`, `publishCheckpointInTransaction`, `publishPreStepCompaction`, and the digest-companion and epoch re-bake steps they share) out of `RunExecutionService` into `CompactionCheckpoints` (`apps/api/src/runs/execution/`). Seven methods move unchanged. These logs now carry the `CompactionCheckpoints` logger name.
