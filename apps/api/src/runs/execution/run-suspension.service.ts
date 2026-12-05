import { Inject, Injectable } from '@nestjs/common';
import { RunWaitService } from '../run-wait.service';
import { ProviderFailure } from '../../models/provider-failure';
import {
  CompactionQuotaWait,
  compactionQuotaWait,
} from '../../compaction/compaction-quota-wait';
import { type QuotaRequestState } from '../quota-wake-projection';
import { type AwaitingQuota, type QuotaResumeAt } from '../../db/schema';
import { type MessagePart } from '../../chats/context-builder';
import {
  type AssistantTurnTelemetry,
  type AssistantTurnWrite,
} from '../run-reply-finalizer';
import { type StoppedCall } from '../../chats/interrupted-notice';
import { type CompactionSet } from '../../compaction/boundary-compaction';
import { type FirstEpochBaselines } from '../control/segment-delivery';
import { type SupersededModelOutput } from '../stream-bridge/superseded-output';
import { RunsRepository } from '../runs-repository';
import { compactionSummaryPrefixFingerprint } from './compaction-summary-prefix';
import { quotaWaitForFailure } from '../quota-wait';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { RunSettlement } from './run-settlement.service';
import type {
  ExecuteAttemptInput,
  ExecuteRunInput,
  FailedSendCut,
  InstanceConfigWithIdentity,
  PreparedAttemptContext,
  PreparedAttemptExecution,
  PreparedExecutionContext,
} from '../run-execution.service';

/**
 * The suspension fields a boundary or final-answer quota wait freezes: the
 * boundary mode, the planned command set, the summary's prefix identity, and
 * the first-epoch baselines its resume reuses.
 */
type QuotaBoundaryFields = {
  readonly boundaryMode?: 'automatic' | 'owner';
  readonly compactionSet?: CompactionSet;
  readonly summaryAttemptId?: string;
  readonly summaryPrefixFingerprint?: string;
  readonly baselines?: FirstEpochBaselines;
};

/**
 * Suspends a Run for a durable wait: the quota wait of a compaction, a boundary
 * or a failed send's cut, and the `wait` service every suspension goes
 * through.
 */
@Injectable()
export class RunSuspension {
  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    private readonly runSettlement: RunSettlement,
    @Inject(RunWaitService)
    private readonly runWait?: RunWaitService,
  ) {}

  waitService(): RunWaitService {
    if (this.runWait === undefined)
      throw new Error('The worker has no durable wait service.');

    return this.runWait;
  }

  async suspendCompactionForQuota(input: {
    run: Pick<ExecuteRunInput, 'runId' | 'chatId' | 'userId'>;
    attemptId: string;
    error: ProviderFailure | CompactionQuotaWait;
    request: QuotaRequestState | undefined;
    resumeAt: QuotaResumeAt;
    parts: Array<MessagePart>;
    assistantTurn?: AssistantTurnWrite;
    stoppedCalls?: ReadonlyArray<StoppedCall>;
    stepBudgetUsed?: number;
    boundaryMode?: 'automatic' | 'owner';
    compactionSet?: CompactionSet;
    summaryAttemptId?: string;
    summaryPrefixFingerprint?: string;
    baselines?: FirstEpochBaselines;
    /** The cut a failed send leaves; the suspension's transaction appends it. */
    superseded?: SupersededModelOutput;
  }): Promise<boolean> {
    const quotaWait = compactionQuotaWait(input.error, {
      maxSeconds: this.instanceConfig.config.runs.quotaWaitMaxSeconds,
      request: input.request,
    });

    if (quotaWait === undefined) return false;

    const result = await this.waitService().suspendForQuota({
      runId: input.run.runId,
      chatId: input.run.chatId,
      userId: input.run.userId,
      attemptId: input.attemptId,
      awaiting: { ...quotaWait.awaiting, resumeAt: input.resumeAt },
      parts: input.parts,
      steps: {},
      ...(input.stoppedCalls !== undefined && {
        stoppedCalls: input.stoppedCalls,
      }),
      ...(input.stepBudgetUsed !== undefined && {
        stepBudgetUsed: input.stepBudgetUsed,
      }),
      ...(input.boundaryMode !== undefined && {
        boundaryMode: input.boundaryMode,
      }),
      ...(input.compactionSet !== undefined && {
        compactionSet: input.compactionSet,
      }),
      ...(input.summaryAttemptId !== undefined && {
        summaryAttemptId: input.summaryAttemptId,
      }),
      ...(input.summaryPrefixFingerprint !== undefined && {
        summaryPrefixFingerprint: input.summaryPrefixFingerprint,
      }),
      ...(input.baselines !== undefined && { baselines: input.baselines }),
      superseded: input.superseded,
    });

    if (result.kind === 'ready') {
      const current = await this.tenantDb.runAs(input.run.userId, (tx) =>
        new RunsRepository(tx).findById(input.run.runId, input.run.userId),
      );

      if (
        current?.activeAttemptId === input.attemptId &&
        current.cancelRequestedAt !== null
      ) {
        await this.runSettlement.settleTerminalRun({
          runId: input.run.runId,
          userId: input.run.userId,
          attemptId: input.attemptId,
          status: 'cancelled',
          runPayload: { status: 'cancelled', message: 'Run was cancelled.' },
          error: { message: 'Run was cancelled.' },
          ...(input.assistantTurn !== undefined && {
            assistantTurn: input.assistantTurn,
            telemetry: input.assistantTurn.telemetry,
          }),
          // The reply this fallback settles still holds the cut and the notice
          // of the failed send that parked it (D6).
          superseded: input.superseded,
        });
      }
    }

    return true;
  }

  /** The fields a boundary or final-answer quota wait stores; a request wait stores none. */
  quotaBoundaryFields(input: {
    resumeAt: AwaitingQuota['resumeAt'];
    automatic: boolean;
    request: QuotaRequestState | undefined;
    attemptId: string;
    compactionSet: CompactionSet;
    prepared: PreparedExecutionContext;
    context: PreparedAttemptContext;
    baselines?: FirstEpochBaselines;
  }): QuotaBoundaryFields {
    if (input.resumeAt !== 'boundary' && input.resumeAt !== 'finalAnswer')
      return {};

    return {
      ...(input.resumeAt === 'boundary' && {
        boundaryMode: input.automatic ? 'automatic' : 'owner',
      }),
      compactionSet: input.compactionSet,
      // The attempt that first suspended this summary owns the prefix the
      // resume must reuse; a re-wait carries that identity, never its own.
      summaryAttemptId: input.request?.summaryAttemptId ?? input.attemptId,
      summaryPrefixFingerprint:
        input.request?.summaryPrefixFingerprint ??
        compactionSummaryPrefixFingerprint(input.prepared),
      baselines:
        input.request?.resumeAt === input.resumeAt
          ? input.request.baselines
          : (input.baselines ?? {
              skillCatalogFreeze: input.context.skillCatalogFreeze,
            }),
    };
  }

  /** The quota wait the failed-send decision gets: the after-cut mode of the shipped rule. */
  failedSendQuotaWait(
    failure: ProviderFailure,
    request: QuotaRequestState | undefined,
  ): AwaitingQuota | undefined {
    return quotaWaitForFailure(
      failure,
      this.instanceConfig.config.runs.quotaWaitMaxSeconds,
      request,
      { afterCut: true },
    );
  }

  /**
   * Parks a Run whose failed send left a cut (continue-after-broken-send D6):
   * the entry transaction stores the kept parts and the notice and names the
   * cut, and the woken Run sends the next step from that checkpoint.
   */
  async suspendCutForQuota(input: {
    attempt: ExecuteAttemptInput;
    /** The request this park continues, which carries its wait count. */
    request: QuotaRequestState | undefined;
    execution: PreparedAttemptExecution;
    awaiting: AwaitingQuota;
    /**
     * The automatic step-boundary compaction the failed step owed: the entry
     * freezes its fields and the wake runs the summary before the next step
     * (continue-after-broken-send D6).
     */
    owedCompaction?: CompactionSet;
    parts: Array<MessagePart>;
    cut: FailedSendCut;
    /**
     * The reply's usage when a cancellation wins the entry: the failed send's
     * own measured steps, under the terminal status this decision settles.
     */
    telemetry: AssistantTurnTelemetry;
    stepBudgetOffset: number;
    wakeStepOffset: number;
    stepBase: number;
    stepsStarted: number;
  }): Promise<void> {
    const run = input.attempt.input;
    const owed = input.owedCompaction;

    const awaiting =
      owed === undefined
        ? input.awaiting
        : { ...input.awaiting, resumeAt: 'boundary' as const };

    const suspended = await this.waitService().suspendForQuota({
      runId: run.runId,
      chatId: run.chatId,
      userId: run.userId,
      attemptId: input.attempt.attemptId,
      awaiting,
      ...this.quotaBoundaryFields({
        resumeAt: awaiting.resumeAt,
        automatic: owed !== undefined,
        request: input.request,
        attemptId: input.attempt.attemptId,
        compactionSet: owed ?? { ids: [], focus: null },
        prepared: input.execution.prepared,
        context: input.execution.attemptContext,
      }),
      parts: input.parts,
      steps: {},
      superseded: input.cut.superseded,
      // The kept part of the failed step is one step that completed its send.
      stepBudgetUsed:
        input.stepBudgetOffset +
        input.wakeStepOffset +
        input.stepBase +
        Math.max(input.stepsStarted, 1),
    });

    // A cancellation won the entry: settle it with the cut it holds.
    if (suspended.kind !== 'ready') return;

    await this.runSettlement.settleTerminalRun({
      userId: run.userId,
      runId: run.runId,
      attemptId: input.attempt.attemptId,
      status: 'cancelled',
      telemetry: input.telemetry,
      assistantTurn: {
        chatId: run.chatId,
        inReplyTo: run.userMessage.id,
        parts: input.parts,
        telemetry: input.telemetry,
      },
      runPayload: { status: 'cancelled' },
      superseded: input.cut.superseded,
    });
  }
}
