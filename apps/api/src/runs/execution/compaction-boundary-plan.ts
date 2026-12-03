import {
  planCompactionCheckpoint,
  toStoredMessages,
  type CompactionPlan,
} from '../../compaction/compaction';
import type { PreparedAttemptContext } from '../run-execution.service';

export function boundaryCompactionPlan(
  context: PreparedAttemptContext,
  triggeringUserSeq: number,
): (CompactionPlan & { uptoSeq: number }) | null {
  const { historyRows: rows, latestCheckpoint } = context;

  const plan = planCompactionCheckpoint({
    rows: toStoredMessages(rows),
    boundarySeq: latestCheckpoint?.absorbedThroughSeq ?? 0,
    triggeringUserSeq: triggeringUserSeq + 1,
  });

  return plan === null
    ? null
    : { ...plan, uptoSeq: Math.max(0, ...rows.map((row) => row.seq)) + 1 };
}
