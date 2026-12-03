import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  RunSettlement,
  type FinishRunInput,
  type FinishRunResult,
} from './run-settlement.service';
import { retryAbortedTransaction } from '../retry-aborted-transaction';
import { RunsRepository } from '../runs-repository';
import {
  abortedRunMessage,
  classifyAbortedRun,
} from '../run-abort-classification';
import { type CompactionSummary } from '../../compaction/compaction.service';
import { type QuotaRequestState } from '../quota-wake-projection';
import { TenantDbService } from '../../db/tenant-db.service';
import { CompactionCheckpoints } from './compaction-checkpoints.service';
import {
  RunDispatchService,
  type RunDispatcher,
} from '../run-dispatch.service';
import { JobNoticeRunService } from '../job-notice-run.service';

type CompactionCompletionInput = {
  runId: string;
  chatId: string;
  userId: string;
  attemptId: string;
  expectedQueueIdentity: NonNullable<FinishRunInput['expectedQueueIdentity']>;
  summary: CompactionSummary | undefined;
  abortSignal: AbortSignal;
  focus: string | null;
  quotaRequest?: QuotaRequestState;
};

/**
 * Ends a compaction Run: it publishes the summary the Run produced, or settles
 * the Run a lost fence or an abort already ended, and starts the job-notice Run
 * the completion owes.
 */
@Injectable()
export class CompactionCompletion {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly runSettlement: RunSettlement,
    private readonly compactionCheckpoints: CompactionCheckpoints,
    @Optional()
    @Inject(RunDispatchService)
    private readonly runDispatch?: Pick<RunDispatcher, 'dispatch'>,
    @Optional()
    @Inject(JobNoticeRunService)
    private readonly jobNoticeRuns?: Pick<
      JobNoticeRunService,
      'startAfterRunCompletion'
    >,
  ) {}

  async completeCompactionRun(
    input: CompactionCompletionInput,
  ): Promise<FinishRunResult> {
    const digestCandidate =
      await this.compactionCheckpoints.resolveCompactionDigest(input);

    if (input.abortSignal.aborted) {
      return this.settleCompactionAbort(input);
    }

    const result = await retryAbortedTransaction(() =>
      this.tenantDb.runAs(input.userId, async (tx) => {
        const fenced = await new RunsRepository(tx).updateForAttempt(
          input.runId,
          input.userId,
          input.attemptId,
          { activeAttemptId: input.attemptId },
        );

        if (!fenced) return { outcome: 'lost' as const };

        if (input.abortSignal.aborted) {
          const status = classifyAbortedRun(input.abortSignal);
          const message = abortedRunMessage(status, input.abortSignal);

          return this.runSettlement.finishRunInTransaction(tx, {
            runId: input.runId,
            userId: input.userId,
            status,
            attemptId: input.attemptId,
            expectedQueueIdentity: input.expectedQueueIdentity,
            runPayload: { status, message },
            error: { message },
          });
        }

        const status =
          fenced.cancelRequestedAt === null ? 'completed' : 'cancelled';

        if (status === 'completed' && input.summary !== undefined) {
          await this.compactionCheckpoints.publishCompactionCheckpoint(
            tx,
            {
              runId: input.runId,
              chatId: input.chatId,
              userId: input.userId,
              summary: input.summary,
              focus: input.focus,
            },
            digestCandidate,
          );
        }

        if (status === 'completed') {
          await this.runSettlement.appendQuotaRecovered(
            tx,
            input.runId,
            input.quotaRequest,
          );
        }

        const finish = await this.runSettlement.finishRunInTransaction(tx, {
          runId: input.runId,
          userId: input.userId,
          status,
          attemptId: input.attemptId,
          expectedQueueIdentity: input.expectedQueueIdentity,
          runPayload: { status },
          ...(status === 'cancelled' && {
            error: { message: 'Run was cancelled.' },
          }),
        });

        if (
          finish.outcome === 'won' &&
          finish.promoted === undefined &&
          status === 'completed'
        ) {
          await this.jobNoticeRuns?.startAfterRunCompletion(tx, {
            chatId: input.chatId,
            ownerUserId: input.userId,
          });
        }

        return finish;
      }),
    );

    if (result.outcome === 'won' && result.promoted && this.runDispatch) {
      await this.runSettlement.dispatchPromotedRun(
        this.runDispatch,
        result.promoted,
      );
    }

    return result;
  }

  private async settleCompactionAbort(
    input: CompactionCompletionInput,
  ): Promise<FinishRunResult> {
    const status = classifyAbortedRun(input.abortSignal);
    const message = abortedRunMessage(status, input.abortSignal);

    return this.runSettlement.settleTerminalRun({
      userId: input.userId,
      runId: input.runId,
      status,
      attemptId: input.attemptId,
      expectedQueueIdentity: input.expectedQueueIdentity,
      runPayload: { status, message },
      error: { message },
    });
  }
}
