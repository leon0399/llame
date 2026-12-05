import {
  errorMessageWithoutParams,
  loggableError,
} from '../../db/loggable-error';
import type { CompactionSet } from '../../compaction/boundary-compaction';
import type { MessagePart } from '../../chats/context-builder';
import type { TurnTelemetry } from '../../chats/turn-telemetry';
import type { ProviderFailure } from '../../models/provider-failure';
import { MAX_SENDS, retryable } from '../../models/request-retry-policy';
import type { SupersededModelOutput } from '../stream-bridge/superseded-output';
import type { ToolResult } from '../../tools/types';
import { modelRequestFailure } from '../errors/model-request-failure';
import type { FailedSendCut, FailedStepCause } from '../run-execution.service';
import type {
  AssistantTurnTelemetry,
  AssistantTurnWrite,
} from '../run-reply-finalizer';
import { turnStatusForTerminalRun } from '../run-reply-finalizer';
import { WAIT_NOT_STARTED } from '../run-wait-suspension';
import {
  toolTerminationMessage,
  toolTerminationResult,
} from './tool-settlement';
import { failureDetailsOf } from './attempt-failed-send';
import type { FailedSendStatus } from './attempt-failed-send';
import { projectCallParts, settleProgressFailure } from './call-delivery';
import type { CallDelivery, CallDeps, CallScope } from './call-delivery';
import {
  classifyAbortedRun,
  expiredRunMessage,
} from './run-abort-classification';
import { RunNotRunnableError } from './run-not-runnable.error';

/**
 * The result of a `wait` call whose send failed after a started call (A7): the
 * wait never opened, so the Run does not suspend for it.
 */
const FAILED_WAIT_RESULT: ToolResult = {
  status: 'error',
  type: 'cancelled',
  message: WAIT_NOT_STARTED,
};

/**
 * Whether the failed send's request continues under the shared count (D4): a
 * send is left before the cap, and the shipped in-process rule retries this
 * class now — a quota or rate limit within a minute counts as one.
 */
function continuesFailedSend(failure: ProviderFailure): boolean {
  return (
    failure.sends !== undefined &&
    failure.sends < MAX_SENDS &&
    retryable(failure, Date.now())
  );
}

/** The empty command set of an automatic compaction a failed step owes. */
const OWED_AUTOMATIC_COMPACTION: CompactionSet = { ids: [], focus: null };

/**
 * What one model call does when its send broke after a started tool call
 * (design D2/D4/D6): it settles the failed step's calls, then continues,
 * switches the model, parks on a usage limit, or ends the Run. One instance
 * per call.
 */
export class CallFailedSend {
  readonly #deps: CallDeps;
  readonly #scope: CallScope;
  readonly #delivery: CallDelivery;

  constructor(deps: CallDeps, scope: CallScope, delivery: CallDelivery) {
    this.#deps = deps;
    this.#scope = scope;
    this.#delivery = delivery;
  }

  /** The one decision of a failed send, after its calls settled (D2/D4). */
  readonly decideFailedSend = async (
    finishReason: TurnTelemetry['finishReason'],
  ): Promise<void> => {
    const { state, input, buildAssistantTelemetry } = this.#deps;
    const failure = state.sendFailure;

    if (failure === undefined) return;
    const cause = await this.#deps.resolveFailedStepBoundary();

    // A suspension belongs to its waker: this attempt writes nothing, as
    // the shipped step-end path decides.
    if (cause === 'suspend') return;

    await this.#settleFailedStepCalls();
    const cut = await this.#deps.applyFailedSendCut();

    if (cut === undefined || state.progressWriteFailed) {
      await settleProgressFailure(
        this.#deps,
        buildAssistantTelemetry(null, 'error'),
      );

      return;
    }

    // Stop, expiry, and cancellation beat the continue/fail decision (R9).
    if (cause === 'cancel' || input.abortSignal?.aborted) {
      await this.#settleFailedSend(cut, finishReason);

      return;
    }

    // A send the shared count still retries continues on the same model
    // (R9). Failover is asked only once the retry rules decline (D11); a
    // retryable failure resets within a minute, so it never owes a wait.
    if (continuesFailedSend(failure.failure)) {
      await this.#continueFailedSend(cut, cause, finishReason);

      return;
    }

    if (await this.#switchedSend(failure.failure, cut.superseded)) return;

    await this.#parkOrSettleFailedSend(failure.failure, cut, finishReason);
  };

  async #switchedSend(
    failure: ProviderFailure,
    superseded: SupersededModelOutput,
  ): Promise<boolean> {
    const parts: Array<MessagePart> = this.#deps.state.collector.parts();

    const switched = await this.#deps.switchProviderFailure(
      failure,
      parts,
      superseded,
      true,
    );

    if (switched === undefined) return false;
    this.#scope.callState.setNextCall(() => Promise.resolve(switched));

    return true;
  }

  /**
   * Settles the calls of the failed step that have no result once the SDK
   * loop ends (D2). A `wait` call never opened, so the Run does not enter
   * `awaiting_jobs` for it; any other open call settles on the shipped
   * termination terms. Calls of another step are untouched.
   */
  async #settleFailedStepCalls(): Promise<void> {
    const { state, tools, stepOffset } = this.#deps;
    const failure = state.sendFailure;

    if (failure === undefined) return;
    const step = stepOffset + failure.step;

    for (const [toolCallId, call] of tools.openCalls()) {
      if (call.origin !== undefined || call.step !== step) continue;

      tools.recordCompleted(
        {
          toolCallId,
          toolName: call.toolName,
          input: call.toolInput,
        },
        call.toolName === 'wait'
          ? FAILED_WAIT_RESULT
          : toolTerminationResult('failed', call.toolName),
      );
    }

    // A settled `wait` reads as 'ready' in `suspendPendingWait` either
    // way, so the failed step never enters `awaiting_jobs` (D2).
    state.clearPendingWait();

    await state.deltaWrites;
  }

  /** The status a failed send's Run ends with: an abort that landed first
   * decides (Stop, expiry, a recorded cancellation), else the failure. */
  #failedSendStatus(): FailedSendStatus {
    const { state, input } = this.#deps;

    if (input.abortSignal?.aborted)
      return classifyAbortedRun(input.abortSignal);

    return state.failedStepBoundary?.cause === 'cancel'
      ? 'cancelled'
      : 'failed';
  }

  /**
   * The terminal message a failed send's Run carries: a Stop or expiry
   * names its own cause, as the shipped abort settlement does, and only
   * the Run's own failure names the send.
   */
  #failedSendMessage(
    status: FailedSendStatus,
    failure: ProviderFailure,
  ): string {
    const { input } = this.#deps;

    if (status === 'expired') return expiredRunMessage(input.abortSignal);

    if (status === 'failed') return errorMessageWithoutParams(failure);

    return input.abortSignal?.aborted
      ? toolTerminationMessage(status)
      : 'Run was cancelled.';
  }

  /** Ends the Run with the provider failure, the cut, and the notice (D6). */
  async #settleFailedSend(
    cut: FailedSendCut,
    finishReason: TurnTelemetry['finishReason'],
    status: FailedSendStatus = this.#failedSendStatus(),
  ): Promise<void> {
    const { state, progress, termination, buildAssistantTelemetry } =
      this.#deps;

    const failure = state.sendFailure?.failure;

    if (failure === undefined) return;

    const assistantTelemetry = buildAssistantTelemetry(
      finishReason,
      turnStatusForTerminalRun(status),
    );

    progress.flushDeltas();
    await state.deltaWrites;

    // `settleOpenToolsAndDrain` settles the calls, drains their writes, and
    // settles the progress failure itself, so no separate pre-check here.
    if (!(await termination.settleOpenAndDrain(status, assistantTelemetry)))
      return;

    await this.#finishFailedSend({
      cut,
      finishReason,
      status,
      failure,
      assistantTelemetry,
    });
  }

  async #finishFailedSend(outcome: {
    cut: FailedSendCut;
    finishReason: TurnTelemetry['finishReason'];
    status: FailedSendStatus;
    failure: ProviderFailure;
    assistantTelemetry: AssistantTurnTelemetry;
  }): Promise<void> {
    const { state, input, attemptId } = this.#deps;
    const { cut, finishReason, status, failure, assistantTelemetry } = outcome;

    const stored = modelRequestFailure(failure);
    const message = this.#failedSendMessage(status, failure);

    const failureDetails = failureDetailsOf(status, message, stored);

    const turn: AssistantTurnWrite = {
      chatId: input.chatId,
      inReplyTo: input.userMessage.id,
      parts: state.collector.parts(),
      telemetry: assistantTelemetry,
    };

    this.#deps.logger.error(
      `Stream error for chat ${input.chatId}`,
      loggableError(failure),
    );

    const finish = await this.#deps.runSettlement.finishRun({
      userId: input.userId,
      runId: input.runId,
      status,
      attemptId,
      modelCompleted: { finishReason, telemetry: assistantTelemetry },
      runPayload: { status, ...failureDetails },
      error: failureDetails,
      assistantTurn: turn,
      superseded: cut.superseded,
    });

    await this.#deps.postTurnWork.afterAssistantTurn(
      finish.assistantMessage,
      input.userId,
      turn.telemetry,
    );
  }

  /**
   * Continues after the failed send's calls settled (D4). A delivery at
   * the boundary starts a new segment with no carried count and no retry
   * delay; otherwise the next step's first send stores the cut and waits
   * the retry delay of the carried count.
   */
  async #continueFailedSend(
    cut: FailedSendCut,
    cause: FailedStepCause,
    finishReason: TurnTelemetry['finishReason'],
  ): Promise<void> {
    const { state } = this.#deps;
    const { callState, callMessages, partsBefore, callStream } = this.#scope;
    const failure = state.sendFailure;

    if (failure === undefined) return;

    if (cause === 'delivery' || state.automaticCompactionAtBoundary) {
      if (await this.#deliveredFailedBoundary(cut, cause, finishReason)) return;
    }

    // The notice is part of the reply like any stored context item, so the
    // request projects it directly after its last tool result (D4).
    const produced = projectCallParts(this.#deps, partsBefore);

    state.resetInRunItems();
    callState.setNextCall(() =>
      callStream([...callMessages, ...produced.messages], failure.step + 1, {
        requestRetriesUsed: failure.failure.sends,
        pendingFailedSend: { failure: failure.failure, cut },
      }),
    );
  }

  /** Whether the boundary delivery ended this attempt's part of the Run. */
  async #deliveredFailedBoundary(
    cut: FailedSendCut,
    cause: FailedStepCause,
    finishReason: TurnTelemetry['finishReason'],
  ): Promise<boolean> {
    const { state, input, buildAssistantTelemetry, execution } = this.#deps;

    state.recordStopCause(cause);

    const boundaryKind = await this.#delivery.deliverAtBoundary(
      {
        // The reply closes with the cut, so `discardedSend` already
        // makes its usage incomplete; the failed send reported no
        // receipt, so a step count would name no context size either.
        finishReason,
        telemetry: buildAssistantTelemetry(
          finishReason,
          turnStatusForTerminalRun('completed'),
        ),
      },
      // The closed reply is a successful turn: it establishes the
      // baselines its own request rendered, and names the cut (D4/D6).
      { superseded: cut.superseded, baselines: execution.attemptContext },
    );

    if (boundaryKind === 'fenced') throw new RunNotRunnableError(input.runId);

    if (boundaryKind === 'cancelled') {
      // The delivery found a recorded cancellation: the Run still ends
      // with the cut and the notice in its own terminal write.
      await this.#settleFailedSend(
        cut,
        finishReason,
        input.abortSignal?.aborted
          ? classifyAbortedRun(input.abortSignal)
          : 'cancelled',
      );

      return true;
    }

    // A quota park committed its own suspension and this attempt is done.
    return boundaryKind !== 'nothing-pending';
  }

  /**
   * A usage limit or rate limit with a reset in range parks the Run after
   * its started calls settled (D6); any other failure ends it.
   */
  async #parkOrSettleFailedSend(
    failure: ProviderFailure,
    cut: FailedSendCut,
    finishReason: TurnTelemetry['finishReason'],
  ): Promise<void> {
    const { state, runSuspension, execution, attempt } = this.#deps;

    const awaiting = runSuspension.failedSendQuotaWait(
      failure,
      state.quotaRequest,
    );

    if (awaiting === undefined) {
      await this.#settleFailedSend(cut, finishReason);

      return;
    }

    await runSuspension.suspendCutForQuota({
      attempt,
      request: state.quotaRequest,
      execution,
      awaiting,
      ...(state.automaticCompactionAtBoundary && {
        owedCompaction: OWED_AUTOMATIC_COMPACTION,
      }),
      parts: state.collector.parts(),
      cut,
      // A cancellation that wins the entry settles this reply with the
      // tokens the steps the failed send did measure.
      telemetry: this.#deps.buildAssistantTelemetry(null, 'aborted'),
      stepBudgetOffset: execution.stepBudgetOffset,
      wakeStepOffset: execution.wakeStepOffset,
      stepBase: this.#scope.stepBase,
      stepsStarted: this.#scope.callState.stepsStarted,
    });
  }
}
