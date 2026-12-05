import { continuedMediaKey } from '../../media/retained-media';
import type { StoppedCall } from '../../chats/interrupted-notice';
import { projectStoredReplyParts } from '../../chats/context-builder';
import type { TurnTelemetry } from '../../chats/turn-telemetry';
import type { InstanceConfigReader } from '../../instance-config/instance-config.service';
import { workerDeadAfterSeconds } from '../../jobs/worker-liveness';
import { mergeRetainedMedia } from '../../media/attempt-media';
import { boundaryStepBudgetUsed } from '../compaction/compaction-step-budget';
import type {
  AttemptRun,
  ExecuteAttemptInput,
  ExecuteRunInput,
  FailedSendCut,
  FailedStepCause,
  PreparedAttemptExecution,
  PreparedExecutionContext,
} from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import { turnStatusForTerminalRun } from '../run-reply-finalizer';
import {
  abortedByInterrupt,
  closedTelemetry,
  deliverPendingSteering,
} from '../control/segment-delivery';
import type {
  BoundaryDelivery,
  FirstEpochBaselines,
} from '../control/segment-delivery';
import type { SupersededModelOutput } from '../stream-bridge/superseded-output';
import {
  abortedRunMessage,
  classifyAbortedRun,
} from './run-abort-classification';
import type { AttemptSettlement } from './attempt-settlement.service';
import type { AttemptState } from './attempt-state';
import type { CallStream } from './call-stream';
import type { CompactionBoundary } from './compaction-boundary.service';
import type { PostTurnWork } from './post-turn-work.service';
import type { ProgressLog } from './progress-log';
import { RunNotRunnableError } from './run-not-runnable.error';
import type { RunSettlement } from './run-settlement.service';
import { retryAbortedTransaction } from './retry-aborted-transaction';
import type { CallState } from './step-state';
import type { ToolLifecycle } from './tool-lifecycle';
import type { ToolTermination } from './tool-termination';
import type { TenantRunner } from '../../db/tenant-db.service';
import type { Logger } from '@nestjs/common';
import type { MessagePart } from '../../chats/context-builder';
import type { ProviderFailure } from '../../models/provider-failure';
import type { RunSuspension } from './run-suspension.service';

/** What every call of one attempt shares. Built per attempt, never on the service. */
export interface CallDeps {
  readonly state: AttemptState;
  readonly attempt: ExecuteAttemptInput;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly effort: string | undefined;
  readonly stepOffset: number;
  readonly execution: PreparedAttemptExecution;
  readonly progress: ProgressLog;
  readonly tools: ToolLifecycle;
  readonly termination: Pick<
    ToolTermination,
    | 'watchParentAbort'
    | 'unwatchParentAbort'
    | 'settleOnInterrupt'
    | 'settleOpenAndDrain'
  >;
  readonly tenantDb: TenantRunner;
  readonly logger: Pick<Logger, 'error'>;
  readonly instanceConfig: InstanceConfigReader;
  readonly compactionBoundary: CompactionBoundary;
  readonly postTurnWork: PostTurnWork;
  readonly attemptSettlement: AttemptSettlement;
  readonly runSettlement: RunSettlement;
  readonly runSuspension: RunSuspension;
  readonly buildAssistantTelemetry: (
    finishReason: TurnTelemetry['finishReason'],
    status: TurnTelemetry['status'],
    stepCount?: number,
  ) => AssistantTurnTelemetry;
  readonly applyFailedSendCut: () => Promise<FailedSendCut | undefined>;
  readonly resolveFailedStepBoundary: () => Promise<FailedStepCause>;
  readonly switchProviderFailure: (
    failure: ProviderFailure,
    parts: Array<MessagePart>,
    superseded?: SupersededModelOutput,
    afterCut?: boolean,
  ) => Promise<AttemptRun | undefined>;
  readonly applyCompactionFailure: (
    failure: 'automatic' | 'manual' | undefined,
  ) => void;
}

/** What one model call of the attempt owns. Built inside each `callStream`. */
export interface CallScope {
  readonly callState: CallState;
  readonly callMessages: PreparedExecutionContext['messages'];
  readonly stepBase: number;
  readonly partsBefore: number;
  readonly callSignal: AbortSignal | undefined;
  readonly closeSegment: () => void;
  readonly callStream: CallStream;
}

export type BoundaryModelCompleted = {
  usage?: unknown;
  finishReason: unknown;
  telemetry: AssistantTurnTelemetry;
};

export type BoundaryExtra = {
  stoppedCalls?: Array<StoppedCall>;
  baselines?: FirstEpochBaselines;
  finalAnswer?: true;
  /** The cut this boundary delivery closes (D4/D6). */
  superseded?: SupersededModelOutput;
};

/** Settles the Run through its progress-failure path. */
export function settleProgressFailure(
  deps: CallDeps,
  telemetry: AssistantTurnTelemetry,
): Promise<void> {
  const { input, attemptId } = deps;

  return deps.attemptSettlement.settleProgressWriteFailure({
    userId: input.userId,
    runId: input.runId,
    attemptId,
    telemetry,
  });
}

/**
 * The parts a call produced, projected into the messages of the call that
 * continues it. The retained media they carry joins the attempt's.
 */
export function projectCallParts(
  deps: CallDeps,
  partsBefore: number,
): ReturnType<typeof projectStoredReplyParts> {
  const { state, execution } = deps;

  const produced = projectStoredReplyParts(
    state.collector.parts().slice(partsBefore),
    {
      privateParts: true,
      toolCallIds: execution.attemptContext.toolCallIds,
      mediaKey: (index) => continuedMediaKey(partsBefore + index),
    },
  );

  mergeRetainedMedia(execution.media.retainedMedia, produced.retainedMedia);

  return produced;
}

/**
 * The delivery of one model call: a fenced delivery of the pending items at a
 * step boundary, the continuation after a `wait`, and the interrupt delivery
 * that stops the call. One instance per call, because `callStream` re-enters
 * while an earlier call's callbacks are still live.
 */
export class CallDelivery {
  readonly #deps: CallDeps;
  readonly #scope: CallScope;

  constructor(deps: CallDeps, scope: CallScope) {
    this.#deps = deps;
    this.#scope = scope;
  }

  // The stop is a delivery with cause `interrupt` (run-steering D4): the
  // reply closes `aborted`, and the Run stays live on the delivered
  // message. An item the owner withdrew in the meantime continues the same
  // reply, from what the stopped call left in the transcript.
  // One fenced delivery of the pending items; a delivery moves the next
  // call onto the delivered message. Other outcomes go back to the caller.
  readonly deliverAtBoundary = async (
    modelCompleted: BoundaryModelCompleted,
    extra: BoundaryExtra,
  ): Promise<BoundaryDelivery['kind'] | 'quota'> => {
    const { state, input } = this.#deps;
    const { telemetry } = modelCompleted;

    const boundaryCompaction = this.#compactsAtBoundary(extra)
      ? await this.#prepareQuotaBoundary(telemetry, extra)
      : undefined;

    if (boundaryCompaction === 'quota') {
      state.recordStopCause('quota');

      return 'quota';
    }

    if (input.abortSignal?.aborted) return 'cancelled';

    const boundary = await this.#deliverPendingSteering(
      modelCompleted,
      extra,
      boundaryCompaction,
    );

    this.#recordBoundaryOutcome(boundary);

    if (boundary.kind === 'delivered') {
      await this.#deps.postTurnWork.afterAssistantTurn(
        boundary.closedReply,
        input.userId,
        closedTelemetry(boundary, telemetry),
      );
      this.#scope.callState.setNextCall(() =>
        this.#deps.execution.startDelivered(boundary),
      );
    }

    return boundary.kind;
  };

  #compactsAtBoundary(extra: BoundaryExtra): boolean {
    const { state } = this.#deps;

    return (
      state.stopCause === 'delivery' ||
      state.stopCause === 'compact' ||
      state.automaticCompactionAtBoundary ||
      extra.stoppedCalls !== undefined
    );
  }

  #prepareQuotaBoundary(
    telemetry: AssistantTurnTelemetry,
    extra: BoundaryExtra,
  ): ReturnType<CompactionBoundary['prepareQuotaBoundary']> {
    const { state, input, attemptId, effort, execution } = this.#deps;
    const { callState, stepBase } = this.#scope;
    const { continued } = execution;

    return this.#deps.compactionBoundary.prepareQuotaBoundary({
      resumeAt: 'boundary',
      quotaParts: () => state.collector.parts(),
      quotaAssistantTurn: () => ({
        chatId: input.chatId,
        inReplyTo: input.userMessage.id,
        parts: state.collector.parts(),
        telemetry,
      }),
      ...(extra.stoppedCalls !== undefined && {
        quotaStoppedCalls: extra.stoppedCalls,
      }),
      quotaRequest: state.quotaRequest,
      run: input,
      attemptId,
      context: execution.attemptContext,
      prepared: execution.prepared,
      effort,
      media: execution.media,
      workspaceRoot: execution.workspaceRoot,
      replyParts: state.collector.parts().slice(continued?.parts.length ?? 0),
      keptPartCount: continued?.parts.length ?? 0,
      stepBudgetUsed: boundaryStepBudgetUsed({
        stepBudgetOffset: execution.stepBudgetOffset,
        stepBase,
        stepsStarted: callState.stepsStarted,
        wakeStepOffset: execution.wakeStepOffset,
      }),
      ...this.#automaticCompactionOptions(),
      ...extra,
    });
  }

  #automaticCompactionOptions():
    | Pick<
        Parameters<CompactionBoundary['prepareQuotaBoundary']>[0],
        'compactionSet' | 'automatic'
      >
    | undefined {
    const { state } = this.#deps;

    if (state.stopCause !== 'compact' && !state.automaticCompactionAtBoundary)
      return undefined;

    return {
      ...(state.stopCause !== 'delivery' && {
        compactionSet: { ids: [], focus: null },
      }),
      automatic: true as const,
    };
  }

  #deliverPendingSteering(
    modelCompleted: BoundaryModelCompleted,
    extra: BoundaryExtra,
    boundaryCompaction: Exclude<
      Awaited<ReturnType<CompactionBoundary['prepareQuotaBoundary']>>,
      'quota'
    >,
  ): Promise<Awaited<ReturnType<typeof deliverPendingSteering>>> {
    const { state, input, attemptId, tenantDb, instanceConfig } = this.#deps;
    const { telemetry } = modelCompleted;

    return retryAbortedTransaction(() =>
      tenantDb.runAs(input.userId, (tx) =>
        deliverPendingSteering(tx, {
          run: { runId: input.runId, userId: input.userId },
          attemptId,
          modelCompleted,
          live: {
            chatId: input.chatId,
            inReplyTo: input.userMessage.id,
            parts: state.collector.parts(),
            telemetry,
          },
          models: instanceConfig.config.models,
          deadWorkerAfterSeconds: workerDeadAfterSeconds(instanceConfig.config),
          boundaryCompaction,
          ...extra,
        }),
      ),
    );
  }

  #recordBoundaryOutcome(
    boundary: Awaited<ReturnType<typeof deliverPendingSteering>>,
  ): void {
    const { state } = this.#deps;

    if (
      boundary.kind === 'nothing-pending' &&
      (state.stopCause === 'compact' || state.automaticCompactionAtBoundary)
    ) {
      state.markCompactionDisabled();
    }

    this.#deps.applyCompactionFailure(
      boundary.kind === 'nothing-pending' &&
        boundary.compactionFailed === true &&
        state.stopCause !== 'compact' &&
        !state.automaticCompactionAtBoundary
        ? 'manual'
        : undefined,
    );

    state.clearAutomaticCompactionAtBoundary();
  }

  readonly continueAfterWait = async (
    finishReason: TurnTelemetry['finishReason'],
    segmentSteps: number,
  ): Promise<boolean> => {
    const { state, input, buildAssistantTelemetry } = this.#deps;
    const { callState, callMessages, partsBefore, callStream } = this.#scope;

    const boundary = await this.deliverAtBoundary(
      {
        finishReason,
        telemetry: buildAssistantTelemetry(
          finishReason,
          turnStatusForTerminalRun('completed'),
          segmentSteps,
        ),
      },
      {},
    );

    if (boundary === 'delivered' || boundary === 'quota') return true;

    if (boundary === 'cancelled') return false;

    if (boundary === 'fenced') throw new RunNotRunnableError(input.runId);

    const produced = projectCallParts(this.#deps, partsBefore);

    state.resetInRunItems();
    callState.setNextCall(() =>
      callStream([...callMessages, ...produced.messages], segmentSteps),
    );

    return true;
  };

  async deliverInterrupt(): Promise<void> {
    const { state, progress, tools, buildAssistantTelemetry } = this.#deps;
    const { callState, stepBase } = this.#scope;

    progress.flushDeltas();
    await state.deltaWrites;
    await Promise.all(tools.lateMcpWrites);
    const segmentSteps = stepBase + Math.max(callState.stepsStarted, 1);

    if (state.progressWriteFailed) {
      await settleProgressFailure(
        this.#deps,
        buildAssistantTelemetry(null, 'error', segmentSteps),
      );

      return;
    }

    // An interrupt ends the wait for a failed send's calls: the reply this
    // delivery closes keeps the cut and the notice, and names the cut (D6).
    const cut = await this.#deps.applyFailedSendCut();

    state.collector.markInterrupted();

    const closing = abortedByInterrupt(
      buildAssistantTelemetry(null, 'aborted', segmentSteps),
    );

    const boundaryKind = await this.deliverAtBoundary(
      { finishReason: null, telemetry: closing },
      {
        stoppedCalls: [...tools.stoppedCalls],
        superseded: cut?.superseded,
      },
    );

    if (boundaryKind === 'nothing-pending') {
      this.#continueAfterInterrupt(cut, segmentSteps);
    } else if (boundaryKind === 'cancelled') {
      await this.#settleCancelledInterrupt(cut, segmentSteps);
    }
  }

  #continueAfterInterrupt(
    cut: FailedSendCut | undefined,
    segmentSteps: number,
  ): void {
    const { state } = this.#deps;
    const { callState, callMessages, partsBefore, callStream } = this.#scope;

    callState.setNextCall(() => {
      // The settled calls carry their results, and the projection leaves
      // out the reasoning part the stop cut. The delivery wrote nothing,
      // so the cut this call ended still owes its event to the next
      // request's first step (D4/D6).
      const produced = projectCallParts(this.#deps, partsBefore);

      state.resetInRunItems();

      return callStream([...callMessages, ...produced.messages], segmentSteps, {
        pendingFailedSend: { cut },
      });
    });
  }

  async #settleCancelledInterrupt(
    cut: FailedSendCut | undefined,
    segmentSteps: number,
  ): Promise<void> {
    const { state, input, attemptId, buildAssistantTelemetry } = this.#deps;

    // The items stay pending; preserve explicit cancellation, and classify aborts.
    const status = input.abortSignal?.aborted
      ? classifyAbortedRun(input.abortSignal)
      : 'cancelled';

    const message = input.abortSignal?.aborted
      ? abortedRunMessage(status, input.abortSignal)
      : 'Run was cancelled.';

    const telemetry = buildAssistantTelemetry(null, 'aborted', segmentSteps);

    await this.#deps.runSettlement.settleTerminalRun({
      userId: input.userId,
      runId: input.runId,
      status,
      attemptId,
      telemetry,
      assistantTurn: {
        chatId: input.chatId,
        inReplyTo: input.userMessage.id,
        parts: state.collector.parts(),
        telemetry,
      },
      runPayload: { status, message },
      error: { message },
      superseded: cut?.superseded,
    });
  }
}
