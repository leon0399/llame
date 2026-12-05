import { setTimeout as delay } from 'node:timers/promises';
import type { MessagePart } from '../../chats/context-builder';
import type {
  ProviderFailure,
  ProviderFailureSuperseded,
} from '../../models/provider-failure';
import type { AwaitingQuota } from '../../db/schema';
import { RunRowFenceRepository } from '../persistence/run-row-fence.repository';
import { INTERRUPT_ABORT_REASON } from '../control/run-abort-registry';
import {
  abortedRunMessage,
  classifyAbortedRun,
} from './run-abort-classification';
import { projectCallParts, settleProgressFailure } from './call-delivery';
import type { CallDelivery, CallDeps, CallScope } from './call-delivery';

const noop = (): void => undefined;

/**
 * How one model call's send ends when it does not finish: an abort or an
 * interrupt that landed first, a superseded send the call retries, and a send
 * a usage limit parks. One instance per call.
 */
export class CallSendSettlement {
  readonly #deps: CallDeps;
  readonly #scope: CallScope;
  readonly #delivery: CallDelivery;

  constructor(deps: CallDeps, scope: CallScope, delivery: CallDelivery) {
    this.#deps = deps;
    this.#scope = scope;
    this.#delivery = delivery;
  }

  #stoppedByInterrupt(): boolean {
    return (
      this.#scope.callState.segment.signal.reason === INTERRUPT_ABORT_REASON &&
      !this.#deps.input.abortSignal?.aborted
    );
  }

  readonly settlePendingAbort = async (
    cancelRequested: boolean,
  ): Promise<boolean> => {
    const { state, input, termination } = this.#deps;

    if (!cancelRequested && this.#stoppedByInterrupt()) {
      // The delivery is recorded once: it reports whether it ran, so a
      // Stop that lands while it is in flight cannot make the caller
      // settle the same step a second time.
      const delivered = await state.settleInterruptOnce(async () => {
        await termination.settleOnInterrupt();

        if (input.abortSignal?.aborted) return false;
        await this.#delivery.deliverInterrupt();

        return true;
      });

      if (delivered) return true;
    }

    if (state.parentAbortSettlement) {
      await state.parentAbortSettlement;

      return true;
    }

    return false;
  };

  async #settleAbortedSend(cancelRequested: boolean): Promise<void> {
    const { state, input, attemptId, buildAssistantTelemetry } = this.#deps;

    if (await this.settlePendingAbort(cancelRequested)) return;

    if (cancelRequested || input.abortSignal?.aborted) {
      const status = classifyAbortedRun(input.abortSignal);

      const message = abortedRunMessage(status, input.abortSignal);

      const telemetry = buildAssistantTelemetry(null, 'aborted');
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
      });
    }
  }

  readonly recoverSupersededSend = async (
    failure: ProviderFailure,
    superseded: ProviderFailureSuperseded,
  ): Promise<void> => {
    const { state, termination } = this.#deps;

    try {
      await this.#retrySupersededSend(failure, superseded);
    } finally {
      state.endWorkspaceAttempt();
      termination.unwatchParentAbort();
      this.#scope.closeSegment();
    }
  };

  async #retrySupersededSend(
    failure: ProviderFailure,
    superseded: ProviderFailureSuperseded,
  ): Promise<void> {
    const { input, attemptId, tenantDb } = this.#deps;
    const { callSignal } = this.#scope;

    if (!(await this.#discardSupersededSend(failure, superseded))) return;

    await delay(superseded.delayMs, undefined, {
      signal: callSignal,
    }).catch(noop);

    const current = await tenantDb.runAs(input.userId, (tx) =>
      new RunRowFenceRepository(tx).lockForDelivery(
        input.runId,
        input.userId,
        attemptId,
      ),
    );

    if (current === undefined) return;

    const cancelRequested = current.cancelRequestedAt !== null;

    if (callSignal?.aborted || cancelRequested) {
      await this.#settleAbortedSend(cancelRequested);

      return;
    }

    this.#retryCall(superseded);
  }

  /**
   * Drops the superseded send's output and records the supersession and the
   * retry. Settles the Run and returns false when a progress write failed.
   */
  async #discardSupersededSend(
    failure: ProviderFailure,
    superseded: ProviderFailureSuperseded,
  ): Promise<boolean> {
    const { state, progress, buildAssistantTelemetry } = this.#deps;

    state.recordStopCause('superseded');
    progress.flushDeltas();
    await state.deltaWrites;

    if (state.progressWriteFailed) {
      await settleProgressFailure(
        this.#deps,
        buildAssistantTelemetry(null, 'error'),
      );

      return false;
    }

    this.#discardOutput();
    this.#recordRetry(failure, superseded);
    await state.deltaWrites;

    if (state.progressWriteFailed) {
      await settleProgressFailure(
        this.#deps,
        buildAssistantTelemetry(null, 'error'),
      );

      return false;
    }

    return true;
  }

  #discardOutput(): void {
    const { state } = this.#deps;

    state.markSendDiscarded();

    const retainedParts = state.collector
      .parts()
      .slice(0, state.step.modelOutputStart);

    state.resetCollector();
    state.collector.seed(retainedParts);
    state.rewindToStepStart();
    state.cursors.reset();
    state.resetInRunItems();
  }

  #recordRetry(
    failure: ProviderFailure,
    superseded: ProviderFailureSuperseded,
  ): void {
    const { state, progress } = this.#deps;

    progress.persistFencedModelEvent('model.superseded', {
      fromSequence: state.step.startSequence,
      step: state.currentStepNumber,
    });
    progress.persistFencedModelEvent('model.retrying', {
      code: failure.code,
      retry: superseded.retry,
      delayMs: superseded.delayMs,
    });
  }

  #retryCall(superseded: ProviderFailureSuperseded): void {
    const { state } = this.#deps;
    const { callState, callMessages, partsBefore, callStream } = this.#scope;

    callState.setNextCall(async () => {
      const produced = projectCallParts(this.#deps, partsBefore);

      return callStream(
        [...callMessages, ...produced.messages],
        state.currentStepNumber,
        {
          requestRetriesUsed: superseded.retry,
          skipInitialContextPreparation: true,
        },
      );
    });
  }

  readonly suspendQuotaSend = async (
    awaiting: AwaitingQuota,
  ): Promise<void> => {
    const { state, progress, runSuspension, input, attemptId } = this.#deps;

    state.recordStopCause('quota');
    progress.flushDeltas();
    await state.deltaWrites;

    if (state.progressWriteFailed) {
      await settleProgressFailure(
        this.#deps,
        this.#deps.buildAssistantTelemetry(null, 'error'),
      );

      return;
    }

    const parts = state.collector.parts();
    const retainedParts = parts.slice(0, state.step.modelOutputStart);

    if (parts.length > retainedParts.length) {
      await this.#recordQuotaSupersession();
    }

    state.resetCollector();
    state.collector.seed(retainedParts);
    state.rewindToStepStart();

    const suspended = await runSuspension.waitService().suspendForQuota({
      runId: input.runId,
      chatId: input.chatId,
      userId: input.userId,
      attemptId,
      awaiting,
      parts: retainedParts,
      steps: {},
      stepBudgetUsed: this.#stepBudgetBeforeFailedSend(),
    });

    if (suspended.kind === 'ready') {
      await this.#cancelAfterQuotaWait(retainedParts);
    }
  };

  async #recordQuotaSupersession(): Promise<void> {
    const { state, progress } = this.#deps;

    state.markSendDiscarded();
    progress.persistFencedModelEvent('model.superseded', {
      fromSequence: state.step.startSequence,
      step: state.currentStepNumber,
    });
    await state.deltaWrites;

    if (state.progressWriteFailed)
      throw new Error('The quota supersession could not be recorded.');
  }

  /**
   * The steps this Run completed before the failed send. The step that
   * failed never counted against the cap, and a Continue Run's kept
   * steps are only display numbering.
   */
  #stepBudgetBeforeFailedSend(): number {
    const { execution } = this.#deps;
    const { callState, stepBase } = this.#scope;

    return (
      execution.stepBudgetOffset +
      execution.wakeStepOffset +
      stepBase +
      Math.max(callState.stepsStarted - 1, 0)
    );
  }

  async #cancelAfterQuotaWait(
    retainedParts: Array<MessagePart>,
  ): Promise<void> {
    const { input, attemptId, buildAssistantTelemetry } = this.#deps;

    const telemetry = buildAssistantTelemetry(null, 'aborted');
    await this.#deps.runSettlement.settleTerminalRun({
      userId: input.userId,
      runId: input.runId,
      attemptId,
      status: 'cancelled',
      telemetry,
      assistantTurn: {
        chatId: input.chatId,
        inReplyTo: input.userMessage.id,
        parts: retainedParts,
        telemetry,
      },
      runPayload: { status: 'cancelled' },
    });
  }
}
