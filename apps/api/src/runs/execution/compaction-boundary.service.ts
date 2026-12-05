import { Inject, Injectable } from '@nestjs/common';
import { type RunMediaResolver } from '../../media/media-descriptors';
import { type WorkspaceRootCell } from '../../machines/workspace-path';
import {
  partsToText,
  projectStoredReplyParts,
  type MessagePart,
} from '../../chats/context-builder';
import {
  readCompactionSet,
  type CompactionSet,
} from '../../compaction/boundary-compaction';
import { type QuotaRequestState } from '../quota-wake-projection';
import {
  type DeliveryInput,
  type FirstEpochBaselines,
} from '../control/segment-delivery';
import { RunEventsRepository, RunsRepository } from '../runs-repository';
import { boundaryCompactionPlan } from './compaction-boundary-plan';
import { continuedMediaKey } from '../../media/retained-media';
import { mergeRetainedMedia } from '../../media/attempt-media';
import {
  CompactionService,
  type CompactionCapability,
  type CompactionSummary,
} from '../../compaction/compaction.service';
import { SystemPromptReceiptsRepository } from '../system-prompt-receipts.repository';
import { compactionSummaryPrefixFingerprint } from './compaction-summary-prefix';
import { compactionQuotaWait } from '../../compaction/compaction-quota-wait';
import { type AwaitingQuota, type Message } from '../../db/schema';
import { isRecord, isString } from '@workspace/runtime-safety';
import { type AssistantTurnWrite } from '../run-reply-finalizer';
import { type StoppedCall } from '../../chats/interrupted-notice';
import { type SupersededModelOutput } from '../stream-bridge/superseded-output';
import { type TerminalRunStatus } from '../run-status';
import { classifyAbortedRun } from './run-abort-classification';
import { type ModelRequestRetry } from '../../models/model-client';
import { retryRunTransaction } from '../run-transaction';
import { RunRowFenceRepository } from '../persistence/run-row-fence.repository';
import { RunNotRunnableError } from './run-not-runnable.error';
import { ChatsRepository } from '../../chats/chats-repository';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { CompactionCheckpoints } from './compaction-checkpoints.service';
import { RunSuspension } from './run-suspension.service';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  PreparedAttemptContext,
  PreparedExecutionContext,
} from '../run-execution.service';

function completesBoundaryCompaction(
  status: TerminalRunStatus,
  wakeCompaction: boolean,
): boolean {
  return status === 'completed' && !wakeCompaction;
}

/**
 * The compaction a Run owes at a step boundary: the plan and summary request,
 * its checkpoint publication, and the quota wait a summary that hits a usage
 * limit freezes. Also records the retry events of those requests.
 */
@Injectable()
export class CompactionBoundary {
  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(CompactionService)
    private readonly compaction: CompactionCapability,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    private readonly compactionCheckpoints: CompactionCheckpoints,
    private readonly runSuspension: RunSuspension,
  ) {}

  private async prepareBoundaryCompaction(input: {
    run: ExecuteRunInput;
    attemptId: string;
    context: PreparedAttemptContext;
    prepared: PreparedExecutionContext;
    effort: string | undefined;
    media: RunMediaResolver;
    workspaceRoot: WorkspaceRootCell;
    replyParts: ReadonlyArray<MessagePart>;
    keptPartCount: number;
    stepBudgetUsed: number;
    compactionSet: CompactionSet;
    automatic?: true;
    finalAnswer?: true;
    quotaRequest?: QuotaRequestState;
  }): Promise<DeliveryInput['boundaryCompaction']> {
    const activeRun = await this.tenantDb.runAs(input.run.userId, (tx) =>
      new RunsRepository(tx).findById(input.run.runId, input.run.userId),
    );

    if (activeRun?.activeAttemptId !== input.attemptId) return undefined;

    const compactionSet = input.compactionSet;

    if (compactionSet.ids.length === 0 && input.automatic !== true) {
      return undefined;
    }

    const rows = input.context.historyRows;

    const boundaryPlan = boundaryCompactionPlan(
      input.context,
      input.run.userMessage.seq,
    );

    const projected = projectStoredReplyParts(input.replyParts, {
      privateParts: true,
      toolCallIds: input.context.toolCallIds,
      mediaKey: (index) => continuedMediaKey(input.keptPartCount + index),
    });

    mergeRetainedMedia(input.media.retainedMedia, projected.retainedMedia);

    let summary: CompactionSummary | null = null;

    // A resumed boundary summary continues the prefix its suspended attempt
    // actually rendered: the immutable receipt that attempt stored for its own
    // system prompt. The wake rebuilds declarations from current
    // configuration, so the receipt is usable only when its system plus those
    // declarations are exactly the prefix the suspension fingerprinted;
    // otherwise the optional compaction failure path runs and no checkpoint is
    // published. A new target request after the boundary still uses this
    // attempt's own prepared context.
    let summarySystem = input.prepared.system;
    let summaryPrefixMatches = true;

    if (
      boundaryPlan !== null &&
      (input.quotaRequest?.resumeAt === 'boundary' ||
        input.quotaRequest?.resumeAt === 'finalAnswer')
    ) {
      const sourceAttemptId = input.quotaRequest.summaryAttemptId;

      const sourceReceipt =
        sourceAttemptId === undefined
          ? undefined
          : await this.tenantDb.runAs(input.run.userId, (tx) =>
              new SystemPromptReceiptsRepository(tx).findByAttempt(
                input.run.runId,
                sourceAttemptId,
                input.run.userId,
              ),
            );

      if (
        sourceReceipt !== undefined &&
        input.quotaRequest.summaryPrefixFingerprint ===
          compactionSummaryPrefixFingerprint({
            system: sourceReceipt.systemPrompt,
            toolDeclarations: input.prepared.toolDeclarations,
          })
      ) {
        summarySystem = sourceReceipt.systemPrompt;
      } else {
        summaryPrefixMatches = false;
      }
    }

    if (boundaryPlan !== null && summaryPrefixMatches) {
      try {
        summary = await this.compaction.computeBoundarySummary({
          chatId: input.run.chatId,
          userId: input.run.userId,
          plan: boundaryPlan,
          closedReply: [...input.prepared.messages, ...projected.messages],
          client: input.run.client,
          system: summarySystem,
          toolDeclarations: input.prepared.toolDeclarations,
          focus: compactionSet.focus,
          ...(input.effort !== undefined && { effort: input.effort }),
          reservedOutputTokens: this.instanceConfig.config.runs.maxOutputTokens,
          abortSignal: input.run.abortSignal,
          onRetry: (retry) =>
            this.recordModelRetry(
              { ...input.run, attemptId: input.attemptId },
              retry,
            ),
          media: input.media,
          quotaWait: {
            maxSeconds: this.instanceConfig.config.runs.quotaWaitMaxSeconds,
            request: input.quotaRequest,
          },
        });
      } catch (error) {
        const quotaWait = compactionQuotaWait(error, {
          maxSeconds: this.instanceConfig.config.runs.quotaWaitMaxSeconds,
          request: input.quotaRequest,
        });

        if (quotaWait !== undefined) throw quotaWait;
        summary = null;
      }
    }

    const digestCandidate =
      await this.compactionCheckpoints.resolveCompactionDigest({
        userId: input.run.userId,
        chatId: input.run.chatId,
      });

    const quote = await this.newestOwnerQuote(input.run, rows);

    return {
      ids: compactionSet.ids,
      summary,
      quote,
      stepBudgetUsed: input.stepBudgetUsed,
      ...(input.automatic === true && { automatic: true as const }),
      ...(input.finalAnswer === true && { finalAnswer: true as const }),
      publishCheckpoint: async (tx, reply) => {
        if (summary === null) {
          throw new Error('Cannot publish an empty boundary summary.');
        }

        return this.compactionCheckpoints.publishCheckpointInTransaction(tx, {
          run: input.run,
          attemptId: input.attemptId,
          summary: { ...summary, uptoSeq: reply.seq },
          focus: compactionSet.focus,
          model: input.context.model,
          workspaceRoot: input.workspaceRoot.current(),
          digestCandidate,
          quotaRequest: input.quotaRequest,
        });
      },
    };
  }

  /**
   * The attempt model as the epoch media window sees it (pdf-media D5): its
   * declared input, its window, and the configured output reserve the fit
   * check subtracts.
   */
  private async newestOwnerQuote(
    input: ExecuteRunInput,
    rows: ReadonlyArray<Message>,
  ): Promise<string | null> {
    const currentText = partsToText(input.userMessage.parts);

    if (currentText.length > 0) return currentText;

    const carriedQuote = input.userMessage.parts.find(
      (part) =>
        isRecord(part) &&
        isRecord(part['data']) &&
        part['data']['producer'] === 'compaction' &&
        isRecord(part['data']['payload']) &&
        isString(part['data']['payload']['quote']),
    );

    if (isRecord(carriedQuote) && isRecord(carriedQuote['data'])) {
      const payload = carriedQuote['data']['payload'];

      if (isRecord(payload) && isString(payload['quote'])) {
        return payload['quote'];
      }
    }

    const created = await this.tenantDb.runAs(input.userId, (tx) =>
      new RunEventsRepository(tx).findFirstByType(
        input.runId,
        input.userId,
        'run.created',
      ),
    );

    if (isRecord(created?.payload) && created.payload['messageId'] === null) {
      return null;
    }

    const newest = rows.findLast(
      (row) => row.role === 'user' && row.senderUserId === input.userId,
    );

    return newest === undefined ? null : partsToText(newest.parts);
  }

  async prepareQuotaBoundary(
    input: Omit<
      Parameters<CompactionBoundary['prepareBoundaryCompaction']>[0],
      'compactionSet'
    > & {
      compactionSet?: CompactionSet;
      resumeAt: AwaitingQuota['resumeAt'];
      quotaParts: () => Array<MessagePart>;
      quotaAssistantTurn?: () => AssistantTurnWrite;
      quotaStoppedCalls?: ReadonlyArray<StoppedCall>;
      /**
       * The first-epoch baselines this attempt's target request rendered. A
       * final-answer wait carries them to the terminal write the wake performs.
       */
      baselines?: FirstEpochBaselines;
      /** The cut a failed send leaves, when the step that parks owes one. */
      superseded?: SupersededModelOutput;
    },
  ): Promise<DeliveryInput['boundaryCompaction'] | 'quota'> {
    const compactionSet =
      input.compactionSet ??
      (await readCompactionSet({
        tenantDb: this.tenantDb,
        chatId: input.run.chatId,
        userId: input.run.userId,
      }));

    try {
      return await this.prepareBoundaryCompaction({ ...input, compactionSet });
    } catch (error) {
      if (input.run.abortSignal?.aborted) throw error;

      const quotaWait = compactionQuotaWait(error, {
        maxSeconds: this.instanceConfig.config.runs.quotaWaitMaxSeconds,
        request: input.quotaRequest,
      });

      if (quotaWait === undefined) throw error;

      await this.runSuspension.suspendCompactionForQuota({
        run: input.run,
        attemptId: input.attemptId,
        error: quotaWait,
        request: input.quotaRequest,
        resumeAt: input.resumeAt,
        parts: input.quotaParts(),
        stepBudgetUsed: input.stepBudgetUsed,
        ...this.runSuspension.quotaBoundaryFields({
          resumeAt: input.resumeAt,
          automatic: input.automatic === true,
          request: input.quotaRequest,
          attemptId: input.attemptId,
          compactionSet,
          prepared: input.prepared,
          context: input.context,
          ...(input.baselines !== undefined && { baselines: input.baselines }),
        }),
        ...(input.quotaAssistantTurn !== undefined && {
          assistantTurn: input.quotaAssistantTurn(),
        }),
        ...(input.quotaStoppedCalls !== undefined && {
          stoppedCalls: input.quotaStoppedCalls,
        }),
        superseded: input.superseded,
      });

      return 'quota';
    }
  }

  async prepareTerminalQuotaBoundary(
    input: Omit<
      Parameters<CompactionBoundary['prepareQuotaBoundary']>[0],
      'resumeAt' | 'finalAnswer'
    > & {
      status: TerminalRunStatus;
      wakeCompaction: boolean;
    },
  ): Promise<
    | {
        status: TerminalRunStatus;
        boundaryCompaction?: DeliveryInput['boundaryCompaction'];
      }
    | 'quota'
  > {
    if (!completesBoundaryCompaction(input.status, input.wakeCompaction))
      return { status: input.status };

    const boundaryCompaction = await this.prepareQuotaBoundary({
      ...input,
      resumeAt: 'finalAnswer',
      finalAnswer: true,
    });

    if (boundaryCompaction === 'quota') return 'quota';

    if (input.run.abortSignal?.aborted)
      return { status: classifyAbortedRun(input.run.abortSignal) };

    return { status: input.status, boundaryCompaction };
  }

  async recordModelRetry(
    input: { runId: string; chatId: string; userId: string; attemptId: string },
    retry: ModelRequestRetry,
  ): Promise<void> {
    await retryRunTransaction(() =>
      this.tenantDb.runAs(input.userId, async (tx) => {
        if (
          !(await new RunRowFenceRepository(tx).lockForDelivery(
            input.runId,
            input.userId,
            input.attemptId,
          ))
        )
          throw new RunNotRunnableError(input.runId);

        if (!(await new ChatsRepository(tx).lock(input.chatId, input.userId)))
          throw new RunNotRunnableError(input.runId);

        await new RunEventsRepository(tx).append(
          input.runId,
          'model.retrying',
          retry,
        );
      }),
    );
  }
}
