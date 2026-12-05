import { Inject, Injectable } from '@nestjs/common';
import { CompactionBoundary } from './compaction-boundary.service';
import {
  type AssistantTurnTelemetry,
  type AssistantTurnWrite,
} from '../run-reply-finalizer';
import { RunRowFenceRepository } from '../persistence/run-row-fence.repository';
import { resetRunningReply } from './reset-running-reply';
import type { PermissionMode } from '../../db/schema/permission-mode';
import {
  deliverPendingSteering,
  type BoundaryDelivery,
  type DeliveryInput,
} from '../control/segment-delivery';
import { readCompactionSet } from '../../compaction/boundary-compaction';
import {
  projectStoredReplyParts,
  type MessagePart,
} from '../../chats/context-builder';
import { continuedMediaKey } from '../../media/retained-media';
import { requestMessages } from './request-messages';
import { workerDeadAfterSeconds } from '../../jobs/worker-liveness';
import {
  RunSettlement,
  hasNoCommittedAssistantTurn,
} from './run-settlement.service';
import { type QuotaRequestState } from '../quota-wake-projection';
import { retryRunTransaction } from '../run-transaction';
import { RunNotRunnableError } from './run-not-runnable.error';
import { type ContinueState } from '../../chats/continue-projection';
import { currentSegmentState } from '../run-segment-queries';
import { type RunMediaResolver } from '../../media/media-descriptors';
import { type WorkspaceRootCell } from '../../machines/workspace-path';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { PostTurnWork } from './post-turn-work.service';
import type {
  AttemptRun,
  ExecuteAttemptInput,
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  PreparedAttemptContext,
  PreparedAttemptExecution,
  PreparedExecutionContext,
  QuotaResumeAttemptResult,
  RunUserMessage,
  StartDelivered,
} from '../run-execution.service';

/**
 * Delivers what is pending to a Run at a step boundary a wake resumed: the
 * compaction the wake owes, the quota-wait summary it resumes, and the final
 * answer that summary closes.
 */
@Injectable()
export class WakeBoundary {
  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    private readonly postTurnWork: PostTurnWork,
    private readonly runSettlement: RunSettlement,
    private readonly compactionBoundary: CompactionBoundary,
  ) {}

  private async resumeQuotaBoundary(
    input: Parameters<CompactionBoundary['prepareQuotaBoundary']>[0] & {
      telemetry: AssistantTurnTelemetry;
      createdMessage: RunUserMessage;
    },
  ): Promise<
    | BoundaryDelivery
    | (Extract<BoundaryDelivery, { kind: 'nothing-pending' }> & {
        automaticCompactionFailed: true;
      })
    | 'stopped'
  > {
    const pending = await readCompactionSet({
      tenantDb: this.tenantDb,
      chatId: input.run.chatId,
      userId: input.run.userId,
    });

    const saved = input.quotaRequest?.compactionSet;

    const compactionSet =
      saved === undefined
        ? pending
        : {
            ids: saved.ids.filter((id) => pending.ids.includes(id)),
            focus: saved.focus,
          };

    const finalAnswer = input.resumeAt === 'finalAnswer';

    // A queued or withdrawn /compact during the wait must not flip the mode
    // the suspended summary was requested in: its failure class belongs to the
    // original request. Only a checkpoint that recorded no mode falls back to
    // the legacy derivation from the set's current contents.
    const automaticMode = finalAnswer
      ? undefined
      : input.quotaRequest?.boundaryMode === undefined
        ? compactionSet.ids.length === 0
        : input.quotaRequest.boundaryMode === 'automatic';

    const parts = input.quotaParts();

    const kept = projectStoredReplyParts(parts, {
      privateParts: true,
      toolCallIds: input.context.toolCallIds,
      mediaKey: continuedMediaKey,
    });
    // This summary wake has not dispatched the items it just staged.

    const boundaryCompaction =
      await this.compactionBoundary.prepareQuotaBoundary({
        ...input,
        compactionSet,
        prepared: {
          ...input.prepared,
          messages: [
            ...requestMessages({ ...input.context, stagedParts: [] }, []),
            ...kept.messages,
          ],
        },
        ...(finalAnswer
          ? { finalAnswer: true as const }
          : automaticMode === true
            ? { automatic: true as const }
            : {}),
        ...(input.quotaRequest?.baselines !== undefined && {
          baselines: input.quotaRequest.baselines,
        }),
      });

    if (boundaryCompaction === 'quota') return 'stopped';

    if (finalAnswer)
      return this.finishQuotaFinalAnswer(input, boundaryCompaction, parts);

    const boundary = await this.deliverQuotaBoundary({
      run: { runId: input.run.runId, userId: input.run.userId },
      attemptId: input.attemptId,
      live: {
        chatId: input.run.chatId,
        inReplyTo: input.run.userMessage.id,
        parts,
        telemetry: input.telemetry,
      },
      modelCompleted: { finishReason: null, telemetry: input.telemetry },
      models: this.instanceConfig.config.models,
      deadWorkerAfterSeconds: workerDeadAfterSeconds(
        this.instanceConfig.config,
      ),
      boundaryCompaction,
      baselines: input.quotaRequest?.baselines,
      quotaRequest: input.quotaRequest,
      ...(input.quotaRequest?.stoppedCalls !== undefined && {
        stoppedCalls: input.quotaRequest.stoppedCalls,
      }),
    });

    return boundary.kind === 'nothing-pending' &&
      boundary.compactionFailed === true &&
      boundaryCompaction?.automatic === true
      ? { ...boundary, automaticCompactionFailed: true }
      : boundary;
  }

  private async finishQuotaFinalAnswer(
    input: Parameters<WakeBoundary['resumeQuotaBoundary']>[0],
    boundaryCompaction: DeliveryInput['boundaryCompaction'],
    parts: Array<MessagePart>,
  ): Promise<BoundaryDelivery | 'stopped'> {
    const { skillCatalogFreeze } = input.quotaRequest?.baselines ?? {};

    const finish = await this.runSettlement.finishRun({
      userId: input.run.userId,
      runId: input.run.runId,
      attemptId: input.attemptId,
      status: 'completed',
      boundaryCompaction,
      quotaRequest: input.quotaRequest,
      stepBudgetUsed: input.stepBudgetUsed,
      modelCompleted: { finishReason: null, telemetry: input.telemetry },
      assistantTurn: {
        chatId: input.run.chatId,
        inReplyTo: input.run.userMessage.id,
        parts,
        telemetry: input.telemetry,
      },

      ...(skillCatalogFreeze !== undefined && { skillCatalogFreeze }),
    });

    if (finish.outcome === 'delivered') return finish.delivery;

    if (!hasNoCommittedAssistantTurn(finish)) {
      await this.postTurnWork.afterAssistantTurn(
        finish.assistantMessage,
        input.run.userId,
      );
      await this.postTurnWork.postCompletedRunWork({
        chatId: input.run.chatId,
        userId: input.run.userId,
        untitled: input.prepared.untitled,
        userMessage: input.createdMessage,
      });
    }

    if (finish.outcome === 'errored')
      throw new Error('Failed to finish resumed quota reply.');

    return 'stopped';
  }

  private async deliverQuotaBoundary(
    input: DeliveryInput & { quotaRequest?: QuotaRequestState },
  ): Promise<BoundaryDelivery> {
    const { quotaRequest, ...delivery } = input;

    return retryRunTransaction(() =>
      this.tenantDb.runAs(input.run.userId, async (tx) => {
        const boundary = await deliverPendingSteering(tx, delivery);

        if (
          boundary.kind !== 'cancelled' &&
          boundary.kind !== 'fenced' &&
          (delivery.boundaryCompaction?.summary == null ||
            boundary.kind === 'nothing-pending')
        ) {
          await this.runSettlement.appendQuotaRecovered(
            tx,
            input.run.runId,
            quotaRequest,
          );
        }

        return boundary;
      }),
    );
  }

  async resumeQuotaAttempt(
    input: Parameters<WakeBoundary['resumeQuotaBoundary']>[0] & {
      userId: string;
      runId: string;
      startDelivered: StartDelivered;
    },
  ): Promise<QuotaResumeAttemptResult> {
    const resumed = await this.resumeQuotaBoundary(input);

    if (resumed === 'stopped') throw new RunNotRunnableError(input.runId);

    const delivered = await this.finishWakeCompactionBoundary({
      boundary: resumed,
      userId: input.userId,
      runId: input.runId,
      attemptId: input.attemptId,
      startDelivered: input.startDelivered,
    });

    if (delivered !== undefined)
      return { kind: 'delivered', attempt: delivered };

    if (resumed.kind !== 'nothing-pending')
      throw new RunNotRunnableError(input.runId);

    const compactionFailure = resumed.compactionFailed
      ? 'automaticCompactionFailed' in resumed &&
        resumed.automaticCompactionFailed
        ? 'automatic'
        : 'manual'
      : undefined;

    return { kind: 'continue', compactionFailure };
  }

  async finishWakeCompactionBoundary(input: {
    boundary: BoundaryDelivery | undefined;
    userId: string;
    runId: string;
    attemptId: string;
    startDelivered: StartDelivered;
  }): Promise<AttemptRun | undefined> {
    if (input.boundary?.kind === 'delivered') {
      await this.postTurnWork.afterAssistantTurn(
        input.boundary.closedReply,
        input.userId,
      );

      return input.startDelivered(input.boundary);
    }

    if (
      input.boundary !== undefined &&
      input.boundary.kind !== 'nothing-pending'
    ) {
      if (input.boundary.kind === 'cancelled') {
        await this.runSettlement.settleTerminalRun({
          userId: input.userId,
          runId: input.runId,
          status: 'cancelled',
          attemptId: input.attemptId,
          runPayload: { status: 'cancelled' },
        });
      }

      throw new RunNotRunnableError(input.runId);
    }

    return undefined;
  }

  deliveredWakeAttempt(
    wakeAttempt: AttemptRun | 'compact' | undefined,
  ): AttemptRun | undefined {
    if (wakeAttempt === undefined || wakeAttempt === 'compact')
      return undefined;

    return wakeAttempt;
  }

  async prepareWakeAttempt(input: {
    run: ExecuteRunInput;
    attemptId: string;
    wakeState: ContinueState | undefined;
    quotaRequest?: QuotaRequestState;
    startDelivered: StartDelivered;
    onCompactionSet: (
      set: Awaited<ReturnType<typeof readCompactionSet>>,
    ) => void;
  }): Promise<AttemptRun | 'compact' | undefined> {
    if (
      input.wakeState === undefined ||
      (input.quotaRequest !== undefined &&
        input.quotaRequest.resumeAt !== 'preDispatch')
    )
      return undefined;

    const compactionSet = await readCompactionSet({
      tenantDb: this.tenantDb,
      chatId: input.run.chatId,
      userId: input.run.userId,
    });

    input.onCompactionSet(compactionSet);

    if (input.quotaRequest?.resumeAt === 'preDispatch') {
      const segment = await this.tenantDb.runAs(input.run.userId, (tx) =>
        currentSegmentState(tx, input.run.runId, input.run.userId),
      );

      if (!segment.dispatched) return undefined;
    }

    if (compactionSet.ids.length > 0) return 'compact';

    const boundary = await retryRunTransaction(() =>
      this.tenantDb.runAs(input.run.userId, (tx) =>
        deliverPendingSteering(tx, {
          run: { runId: input.run.runId, userId: input.run.userId },
          attemptId: input.attemptId,
          models: this.instanceConfig.config.models,
          deadWorkerAfterSeconds: workerDeadAfterSeconds(
            this.instanceConfig.config,
          ),
        }),
      ),
    );

    return this.finishWakeCompactionBoundary({
      boundary,
      userId: input.run.userId,
      runId: input.run.runId,
      attemptId: input.attemptId,
      startDelivered: input.startDelivered,
    });
  }

  /** The wake's compaction boundary before this attempt's target request. */
  deliverWakeBoundary(input: {
    attempt: ExecuteAttemptInput;
    execution: PreparedAttemptExecution;
    replyParts: () => Array<MessagePart>;
  }): Promise<BoundaryDelivery | undefined> {
    const { execution } = input;

    return this.deliverWakeCompaction({
      run: input.attempt.input,
      attemptId: input.attempt.attemptId,
      prepared: execution.prepared,
      context: execution.attemptContext,
      effort: input.attempt.effort,
      media: execution.media,
      workspaceRoot: execution.workspaceRoot,
      compactionSet: execution.wakeCompactionSet,
      keptPartCount: execution.continued?.parts.length ?? 0,
      wakeCompaction: execution.wakeCompaction,
      stepBudgetUsed: execution.stepBudgetOffset + execution.wakeStepOffset,
      quotaRequest: execution.quotaRequest,
      quotaParts: input.replyParts,
    });
  }

  private async deliverWakeCompaction(input: {
    run: ExecuteRunInput;
    attemptId: string;
    prepared: PreparedExecutionContext;
    context: PreparedAttemptContext;
    effort: string | undefined;
    media: RunMediaResolver;
    workspaceRoot: WorkspaceRootCell;
    compactionSet: Awaited<ReturnType<typeof readCompactionSet>> | undefined;
    keptPartCount: number;
    wakeCompaction: boolean;
    stepBudgetUsed: number;
    quotaRequest?: QuotaRequestState;
    quotaParts: () => Array<MessagePart>;
  }): Promise<BoundaryDelivery | undefined> {
    if (!input.wakeCompaction) return undefined;

    const compactionSet = input.compactionSet;

    if (compactionSet === undefined || compactionSet.ids.length === 0) {
      return this.deliverQuotaBoundary({
        run: { runId: input.run.runId, userId: input.run.userId },
        attemptId: input.attemptId,
        models: this.instanceConfig.config.models,
        deadWorkerAfterSeconds: workerDeadAfterSeconds(
          this.instanceConfig.config,
        ),
        quotaRequest: input.quotaRequest,
      });
    }

    const boundaryCompaction =
      await this.compactionBoundary.prepareQuotaBoundary({
        resumeAt: 'preDispatch',
        quotaParts: input.quotaParts,
        quotaRequest: input.quotaRequest,
        run: input.run,
        attemptId: input.attemptId,
        context: input.context,
        prepared: input.prepared,
        effort: input.effort,
        media: input.media,
        workspaceRoot: input.workspaceRoot,
        replyParts: [],
        keptPartCount: input.keptPartCount,
        stepBudgetUsed: input.stepBudgetUsed,
        compactionSet,
      });

    if (boundaryCompaction === 'quota')
      throw new RunNotRunnableError(input.run.runId);

    return this.deliverQuotaBoundary({
      run: { runId: input.run.runId, userId: input.run.userId },
      attemptId: input.attemptId,
      models: this.instanceConfig.config.models,
      deadWorkerAfterSeconds: workerDeadAfterSeconds(
        this.instanceConfig.config,
      ),
      boundaryCompaction,
      quotaRequest: input.quotaRequest,
    });
  }

  /**
   * The step boundary before the next step of a woken failed send
   * (continue-after-broken-send D6): a pending steer or interrupt starts a
   * segment here, so it reaches the model before that step's request. The
   * closed reply holds the checkpoint's kept parts and the notice, and the
   * delivery ends the counts, so the next segment starts a new one.
   */
  async deliverStartedCallBoundary(input: {
    run: Pick<
      ExecuteRunInput,
      'runId' | 'chatId' | 'userId' | 'followUpAction' | 'userMessage'
    >;
    attemptId: string;
    modelId: string;
    effort: string | undefined;
    permissionMode: PermissionMode;
    live: AssistantTurnWrite;
    stepBudgetUsed: number;
    startDelivered: StartDelivered;
  }): Promise<AttemptRun | undefined> {
    const boundary = await retryRunTransaction(() =>
      this.tenantDb.runAs(input.run.userId, async (tx) => {
        // The dispatch lock order: the run fence, then the reply.
        if (
          !(await new RunRowFenceRepository(tx).lockForDelivery(
            input.run.runId,
            input.run.userId,
            input.attemptId,
          ))
        )
          return { kind: 'fenced' as const };

        // The reply belongs to a dispatched attempt; this attempt delivers
        // instead of dispatching, so it takes that ownership in its own write.
        await resetRunningReply(tx, input);

        return deliverPendingSteering(tx, {
          run: { runId: input.run.runId, userId: input.run.userId },
          attemptId: input.attemptId,
          modelCompleted: {
            finishReason: null,
            telemetry: input.live.telemetry,
          },
          live: input.live,
          models: this.instanceConfig.config.models,
          deadWorkerAfterSeconds: workerDeadAfterSeconds(
            this.instanceConfig.config,
          ),
          stepBudgetUsed: input.stepBudgetUsed,
        });
      }),
    );

    return this.finishWakeCompactionBoundary({
      boundary,
      userId: input.run.userId,
      runId: input.run.runId,
      attemptId: input.attemptId,
      startDelivered: input.startDelivered,
    });
  }
}
