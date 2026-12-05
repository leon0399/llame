import type { Db, TenantRunner } from '../../db/tenant-db.service';
import type {
  BoundaryDelivery,
  FirstEpochBaselines,
} from '../control/segment-delivery';
import { normalizeStepToolCallIds } from '../../chats/tool-call-ids';
import type { TurnTelemetry } from '../../chats/turn-telemetry';
import { boundaryStepBudgetUsed } from '../compaction/compaction-step-budget';
import type { ModelStreamFinishEvent } from '../../models/model-client';
import type {
  AttemptRun,
  ExecuteAttemptInput,
  PreparedAttemptExecution,
  PreparedExecutionContext,
} from '../run-execution.service';
import {
  type AssistantTurnTelemetry,
  type AssistantTurnWrite,
  turnStatusForTerminalRun,
} from '../run-reply-finalizer';
import { type TerminalRunStatus } from '../run-status';
import { closedTelemetry } from '../control/segment-delivery';
import type { AttemptState } from './attempt-state';
import { classifyAbortedRun } from './run-abort-classification';
import {
  hasNoCommittedAssistantTurn,
  type RunSettlement,
} from './run-settlement.service';
import type { CompactionBoundary } from './compaction-boundary.service';
import type { PostTurnWork } from './post-turn-work.service';
import type { CallEndPort, ModelCall, ModelCallDeps } from './model-call';
import type { ToolLifecycle } from './tool-lifecycle';
import type { ToolTermination } from './tool-termination';

/** The terminal writes a finished call makes, and the waits that gate them. */
export interface FinishRunPort {
  readonly tenantDb: TenantRunner;
  readonly runSettlement: RunSettlement;
  readonly postTurnWork: PostTurnWork;
  readonly compactionBoundary: CompactionBoundary;
  readonly untitled: PreparedExecutionContext['untitled'];
  readonly recordQuotaRecovery: (status: TerminalRunStatus) => Promise<void>;
  readonly suspendedByThisAttempt: (tx: Db) => Promise<boolean>;
  readonly suspendPendingWait: (
    telemetry: AssistantTurnTelemetry,
  ) => Promise<'suspended' | 'cancelled' | 'ready'>;
}

/** What the attempt prepared, which the finished call's Run write reads. */
export interface FinishContextPort
  extends
    Pick<ExecuteAttemptInput, 'effort' | 'createdMessage'>,
    Pick<
      PreparedAttemptExecution,
      | 'startDelivered'
      | 'stepBudgetOffset'
      | 'wakeStepOffset'
      | 'continued'
      | 'wakeCompaction'
      | 'workspaceRoot'
      | 'media'
      | 'prepared'
      | 'attemptContext'
    > {
  readonly stepOffset: number;
}

/** The tool calls a finished call drains and settles before it writes. */
export interface FinishToolsPort {
  readonly tools: Pick<ToolLifecycle, 'deferredWaitCalls' | 'lateMcpWrites'>;
  readonly termination: Pick<
    ToolTermination,
    'settleOpenAndDrain' | 'unwatchParentAbort'
  >;
}

export interface ModelCallFinishDeps
  extends
    ModelCallDeps,
    Pick<CallEndPort, 'attemptSettlement'>,
    FinishRunPort,
    FinishContextPort,
    FinishToolsPort {
  readonly callStream: (
    messages: PreparedExecutionContext['messages'],
    stepBase: number,
  ) => Promise<AttemptRun>;
}

export interface ModelCallFinish extends ModelCall {
  readonly deliverAtBoundary: (
    modelCompleted: {
      usage?: unknown;
      finishReason: unknown;
      telemetry: AssistantTurnTelemetry;
    },
    extra: { baselines?: FirstEpochBaselines },
  ) => Promise<BoundaryDelivery['kind'] | 'quota'>;
  readonly continueAfterWait: (
    finishReason: TurnTelemetry['finishReason'],
    segmentSteps: number,
  ) => Promise<boolean>;
  readonly decideFailedSend: (
    finishReason: TurnTelemetry['finishReason'],
  ) => Promise<void>;
}

function terminalStatus(
  signal: AbortSignal | undefined,
  finishReason: string,
  stopped: string | undefined,
): TerminalRunStatus {
  if (signal?.aborted) return classifyAbortedRun(signal);

  if (finishReason === 'error') return 'failed';

  if (stopped === 'cancel') return 'cancelled';

  return 'completed';
}

/** Settles the Run, or hands it the next call, when one model call finishes. */
export async function finishModelCall(
  state: AttemptState,
  deps: ModelCallFinishDeps,
  call: ModelCallFinish,
  { text, usage, finishReason, stepCount }: ModelStreamFinishEvent,
): Promise<void> {
  const {
    input,
    attemptId,
    effort,
    createdMessage,
    startDelivered,
    stepBudgetOffset,
    wakeStepOffset,
    continued,
    wakeCompaction,
    workspaceRoot,
    media,
    prepared,
    attemptContext,
    tenantDb,
    runSettlement,
    postTurnWork,
    compactionBoundary,
    attemptSettlement,
    untitled,
    stepOffset,
    tools,
    termination,
    deltas,
    reasoningDeltas,
    buildAssistantTelemetry,
    persistDelta,
    persistReasoning,
    recordQuotaRecovery,
    suspendedByThisAttempt,
    suspendPendingWait,
    callStream,
  } = deps;

  const {
    stepBase,
    messages: callMessages,
    closeSegment,
    deliverAtBoundary,
    continueAfterWait,
    decideFailedSend,
  } = call;

  const deferred = await Promise.all(tools.deferredWaitCalls);
  tools.deferredWaitCalls.length = 0;

  const failed = deferred.find((result) => result.status === 'rejected');

  state.endWorkspaceAttempt();
  termination.unwatchParentAbort();
  closeSegment();

  if (state.stopCause === 'superseded' || state.stopCause === 'quota') return;

  if (failed?.status === 'rejected') throw failed.reason;

  if (state.parentAbortSettlement) {
    await state.parentAbortSettlement;

    return;
  }

  // An owner interrupt already cut and delivered this step: the
  // aborted step's `onFinish` must not decide the Run again (D2/D6).
  if (state.interruptOutcome !== undefined) {
    await state.interruptOutcome;

    return;
  }

  // A send that broke after a started call: settle its wait, cut its
  // output, and continue or fail — before any terminal status (D2).
  if (state.sendFailure !== undefined) {
    await decideFailedSend(finishReason);

    return;
  }

  // The segment's steps so far: a withdrawal continues the segment in
  // another call, whose own count restarts at zero.
  const segmentSteps = stepBase + stepCount;

  // `streamedText === ''` makes the `startsWith` check vacuously true
  // (every string starts with the empty string), so that case is
  // already covered by this branch — there is no second case to guard.
  if (text.startsWith(state.streamedText)) {
    state.collector.text(
      text.slice(state.streamedText.length),
      undefined,
      undefined,
      stepOffset + state.currentStepNumber,
    );
  }

  // A `tool-calls` finish that only our step-end check caused ends the
  // call at a step boundary, not the Run (run-steering D3).
  const stopped = finishReason === 'tool-calls' ? state.stopCause : undefined;

  let status = terminalStatus(input.abortSignal, finishReason, stopped);

  // Drain buffered reasoning + deltas BEFORE the terminal events so the
  // log reads in stream order: …model.delta, model.completed, run.completed.
  persistReasoning(reasoningDeltas.flush());
  persistDelta(deltas.flush());
  await state.deltaWrites;
  await Promise.all(tools.lateMcpWrites);

  if (await tenantDb.runAs(input.userId, (tx) => suspendedByThisAttempt(tx))) {
    state.recordStopCause('suspend');
  }

  // The wait service has already committed the attempt-fenced
  // suspension and its deadline job. Drain this stream without
  // writing a terminal result for an attempt that may already have
  // been woken and reclaimed by another worker.
  if (state.stopCause === 'suspend') return;

  if (state.progressWriteFailed) {
    await attemptSettlement.settleProgressWriteFailure({
      userId: input.userId,
      runId: input.runId,
      attemptId,
      telemetry: buildAssistantTelemetry(finishReason, 'error', segmentSteps),
    });

    return;
  }

  if (state.deferredWaitStep && status === 'completed') {
    await recordQuotaRecovery(status);

    const suspension = await suspendPendingWait(
      buildAssistantTelemetry(
        finishReason,
        turnStatusForTerminalRun('completed'),
        segmentSteps,
      ),
    );

    if (suspension === 'suspended') {
      state.recordStopCause('suspend');

      return;
    }

    state.clearPendingWait();

    if (
      suspension !== 'cancelled' &&
      (await continueAfterWait(finishReason, segmentSteps))
    )
      return;

    status = 'cancelled';
  }

  // Persist the collected thinking as reasoning parts in occurrence
  // order: displayed on reload, and replayed to the reply's own model
  // under the model rule (D7) — a summarization request included
  // (D9) — while `partsToText` keeps it out of text-only surfaces.
  // Only turns reaching onFinish (normal completion + the narrow
  // finish-races-abort case) get this; the common event-driven abort
  // goes through onError → the streamedText-only parts above (reasoning
  // dropped, like text-in-progress today).
  if (state.cappedAt !== null) {
    state.collector.capNotice({
      type: 'data-cap-notice',
      data: { stepsUsed: state.cappedAt, maxSteps: state.cappedAt },
    });
  }

  const settleRun = async (
    requestedStatus: TerminalRunStatus,
  ): Promise<void> => {
    await recordQuotaRecovery(requestedStatus);

    const initialStatus = input.abortSignal?.aborted
      ? classifyAbortedRun(input.abortSignal)
      : requestedStatus;

    const terminalBoundary =
      await compactionBoundary.prepareTerminalQuotaBoundary({
        status: initialStatus,
        wakeCompaction,
        quotaParts: () => state.collector.parts(),
        quotaAssistantTurn: () => ({
          chatId: input.chatId,
          inReplyTo: input.userMessage.id,
          parts: state.collector.parts(),
          telemetry: buildAssistantTelemetry(
            finishReason,
            'aborted',
            segmentSteps,
          ),
        }),
        quotaRequest: state.quotaRequest,
        run: input,
        attemptId,
        context: attemptContext,
        prepared,
        effort,
        media,
        workspaceRoot,
        replyParts: state.collector.parts().slice(continued?.parts.length ?? 0),
        keptPartCount: continued?.parts.length ?? 0,
        stepBudgetUsed: boundaryStepBudgetUsed({
          stepBudgetOffset,
          stepBase,
          stepsStarted: call.stepsStarted(),
          wakeStepOffset,
        }),
      });

    if (terminalBoundary === 'quota') {
      state.recordStopCause('quota');

      return;
    }

    const settling = terminalBoundary.status;
    const boundaryCompaction = terminalBoundary.boundaryCompaction;

    const assistantTelemetry = buildAssistantTelemetry(
      finishReason,
      turnStatusForTerminalRun(settling),
      segmentSteps,
    );

    const progressFailureTelemetry =
      settling === 'failed'
        ? assistantTelemetry
        : buildAssistantTelemetry(finishReason, 'error', segmentSteps);

    // Normally a no-op — a completed run settled every call through the
    // toolSet wrapper. It fires for the narrow finish-races-abort case,
    // where a call can still be open when this path wins.
    if (
      settling !== 'completed' &&
      !(await termination.settleOpenAndDrain(
        settling,
        progressFailureTelemetry,
      ))
    ) {
      return;
    }

    const turn: AssistantTurnWrite = {
      chatId: input.chatId,
      inReplyTo: input.userMessage.id,
      parts: state.collector.parts(),
      telemetry: assistantTelemetry,
    };

    // A cancellation that only the step-end check found: no abort
    // reached this worker, so the settlement names its own cause.
    const recorded =
      settling === 'cancelled' && !input.abortSignal?.aborted
        ? { message: 'Run was cancelled.' }
        : undefined;

    const finish = await runSettlement.finishRun({
      userId: input.userId,
      runId: input.runId,
      status: settling,
      stepBudgetUsed: boundaryStepBudgetUsed({
        stepBudgetOffset,
        stepBase,
        stepsStarted: call.stepsStarted(),
        wakeStepOffset,
      }),
      ...(boundaryCompaction !== undefined && { boundaryCompaction }),
      attemptId,
      modelCompleted: {
        usage,
        finishReason,
        // Carry the FULL turn telemetry (tokens + cost + latency + model) so
        // the stream bridge can surface per-turn usage as message metadata
        // live and on resume — the same object persisted on the message.
        telemetry: assistantTelemetry,
      },
      assistantTurn: turn,
      ...(recorded !== undefined && {
        runPayload: { status: settling, ...recorded },
        error: recorded,
      }),
      ...(settling === 'completed' &&
        attemptContext.skillCatalogFreeze !== undefined && {
          skillCatalogFreeze: attemptContext.skillCatalogFreeze,
        }),
    });

    await postTurnWork.afterAssistantTurn(
      finish.assistantMessage,
      input.userId,
      finish.outcome === 'delivered'
        ? closedTelemetry(finish.delivery, turn.telemetry)
        : turn.telemetry,
    );

    // The final answer met a pending item: the Run stays live on the
    // delivered message (run-steering D5).
    if (finish.outcome === 'delivered') {
      const { delivery } = finish;
      call.setNextCall(() => startDelivered(delivery));

      return;
    }

    // Post-work needs a committed turn to act on, and needs to own it.
    // Two cases have neither. An intentional terminal state written by
    // someone else (cancel/supersede): the newer attempt owns the turn.
    // And a terminal transaction that rolled back with nothing salvaged:
    // there is no stored turn to title after or compact around, so
    // running either would spend a title model call on a turn that does
    // not exist. The gate is the committed message rather than the
    // outcome, because 'errored' no longer implies nothing committed —
    // the catch salvages the answer in its own transaction, and a chat
    // whose first turn landed that way still needs a title.
    if (hasNoCommittedAssistantTurn(finish)) {
      return;
    }

    if (assistantTelemetry.status === 'completed') {
      await postTurnWork.postCompletedRunWork({
        chatId: input.chatId,
        userId: input.userId,
        untitled,
        // The message `run.created` names, not the delivered one.
        userMessage: createdMessage,
      });
    }
  };

  if (
    (stopped !== 'delivery' && stopped !== 'compact') ||
    status !== 'completed'
  ) {
    await settleRun(status);

    return;
  }

  // The step-end check saw a pending item: deliver it, or continue.
  const closingTelemetry = buildAssistantTelemetry(
    finishReason,
    'completed',
    segmentSteps,
  );

  const boundaryKind = await deliverAtBoundary(
    { usage, finishReason, telemetry: closingTelemetry },
    {
      baselines: attemptContext,
    },
  );

  if (boundaryKind === 'nothing-pending') {
    // Another call over the same reply: the request carries what the
    // segment produced so far, and the step count restarts at zero.
    call.setNextCall(async () => {
      // The step's own ids stay unless an earlier part of this
      // request already used them (D13).
      const produced = await call.responseMessages();

      const carried = [...callMessages, ...produced];
      // Apply staged items before normalizing this live step: their
      // anchors use the stored ids, while the request map may rename
      // a repeated id. Normalize only this new step; callMessages
      // already crossed the map and resolving it again is not safe.
      const next = state.inRunItems.applyToStep(carried) ?? carried;

      const normalized = [
        ...callMessages,
        ...normalizeStepToolCallIds(
          next.slice(callMessages.length),
          attemptContext.toolCallIds,
        ),
      ];

      state.resetInRunItems();

      return callStream(normalized, segmentSteps);
    });
  } else if (boundaryKind === 'cancelled') {
    // The items stay pending and the Run settles cancelled.
    await settleRun('cancelled');
  }
}
