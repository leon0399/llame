import type { LanguageModelUsage, ToolSet } from 'ai';
import { ChatDeliveriesRepository } from '../../chats/chat-deliveries.repository';
import { estimateModelRequestTokens } from '../../compaction/compaction';
import type { ModelStreamInput } from '../../models/model-client';
import { ProviderFailure } from '../../models/provider-failure';
import {
  newSegmentControl,
  type RunSegmentRegistrar,
  type SegmentControl,
} from '../control/run-abort-registry';
import type { AttemptRun } from '../run-execution.service';
import type { AttemptFailedSend } from './attempt-failed-send';
import type { AttemptWorkspace } from './attempt-workspace.service';
import { assembleCallPorts } from './attempt-call-ports';
import type { CallPorts, CallPortsDeps } from './attempt-call-ports';
import { CallDelivery, type CallScope } from './call-delivery';
import { CallFailedSend } from './call-failed-send';
import { CallSendSettlement } from './call-send-settlement';
import type { CallStream, CallStreamOptions } from './call-stream';
import type { ModelCallError } from './model-call-error';
import {
  handleModelCallError,
  rethrowCredentialStoreError,
} from './model-call-error';
import type { ModelCallFinish } from './model-call-finish';
import { finishModelCall } from './model-call-finish';
import { streamReasoningDelta, streamTextDelta } from './model-call-deltas';
import { startModelStep } from './model-call-step-start';
import { refuseToolCall, requestToolCall } from './model-call-tool-calls';
import { CallState } from './step-state';
import type { StepBoundary } from './step-boundary';
import { callAbortSignal, type ToolExecution } from './tool-execution';

const noop = (): void => undefined;

type StreamTextOptions = ModelStreamInput;

type ModelStreamResult = AttemptRun['result'];

type SendOptions = Pick<
  StreamTextOptions,
  | 'system'
  | 'messages'
  | 'requestRetriesUsed'
  | 'pendingFailure'
  | 'onSendFailed'
  | 'chat'
  | 'abortSignal'
  | 'media'
  | 'reservedOutputTokens'
  | 'effort'
>;

type ToolOptions = Pick<
  StreamTextOptions,
  | 'tools'
  | 'onToolSet'
  | 'maxSteps'
  | 'stopWhenExtra'
  | 'onStepStart'
  | 'onCapReached'
  | 'onUnavailableToolCall'
>;

type ObserverOptions = Pick<
  StreamTextOptions,
  | 'onToolCallMetadata'
  | 'onToolCall'
  | 'onTextDelta'
  | 'onReasoningDelta'
  | 'onError'
  | 'onFinish'
>;

export interface AttemptCallStreamDeps extends Omit<
  CallPortsDeps,
  'callStream' | 'toolRunner' | 'stepBoundary' | 'attemptFailedSend'
> {
  readonly toolRunner: Pick<
    ToolExecution,
    'startDeferredWait' | 'bindToolRecord'
  >;
  readonly stepBoundary: Pick<
    StepBoundary,
    'suspendedByThisAttempt' | 'suspendPendingWait' | 'stopWhenExtra'
  >;
  readonly attemptFailedSend: Pick<
    AttemptFailedSend,
    'persistCutAnchor' | 'settleErrorOutcome' | 'noteSendFailure'
  >;
  readonly toolSet: ToolSet;
  readonly requestUsageReceipts: Array<LanguageModelUsage>;
  readonly attemptWorkspace: Pick<AttemptWorkspace, 'beginWorkspaceAttempt'>;
  readonly segmentAborts: RunSegmentRegistrar | undefined;
}

/** What `callStream` built before its `try`: the call's scope and its three owners. */
interface OpenedCall {
  readonly scope: CallScope;
  readonly control: SegmentControl;
  readonly delivery: CallDelivery;
  readonly sendSettlement: CallSendSettlement;
  readonly failedSend: CallFailedSend;
}

/**
 * Starts the model calls of one attempt: the segment's first and one more
 * whenever a step end found nothing left to deliver, so the abort listener and
 * the workspace hold belong to the call. One instance per attempt, created
 * inside `executePreparedAttempt`, never on the service.
 */
export class AttemptCallStream {
  readonly #deps: AttemptCallStreamDeps;
  readonly #ports: CallPorts;
  readonly #hasTools: boolean;
  readonly #maxStepsPerRun: number | null;

  constructor(deps: AttemptCallStreamDeps) {
    this.#deps = deps;
    this.#hasTools = Object.keys(deps.toolSet).length > 0;
    this.#maxStepsPerRun =
      deps.callDeps.instanceConfig.config.tools.maxStepsPerRun;
    this.#ports = assembleCallPorts({ ...deps, callStream: this.start });
  }

  readonly start: CallStream = async (callMessages, stepBase, options = {}) => {
    const opened = this.#openCall(callMessages, stepBase, options);

    try {
      return await this.#streamCall(opened, options);
    } catch (error) {
      return await this.#failCall(error, opened);
    }
  };

  #openCall(
    callMessages: CallScope['callMessages'],
    stepBase: number,
    options: CallStreamOptions,
  ): OpenedCall {
    const { callDeps, attemptWorkspace, segmentAborts } = this.#deps;
    const { state, termination, tools, input, attemptId } = callDeps;

    const { skipInitialContextPreparation = false, pendingFailedSend } =
      options;

    const partsBefore = state.collector.parts().length;

    this.#startSend(pendingFailedSend);

    termination.watchParentAbort();

    state.holdWorkspaceAttempt(
      attemptWorkspace.beginWorkspaceAttempt(
        input.chatId,
        callDeps.execution.workspaceMcpKey,
      ),
    );

    // This call's segment controller: the run-control listener aborts it on an
    // owner interrupt while the call is in flight (run-steering D7).
    const control =
      segmentAborts?.beginSegment(input.runId, attemptId) ??
      newSegmentControl();

    const callState = new CallState(
      stepBase,
      skipInitialContextPreparation,
      control,
    );

    tools.bindCall(callState);
    state.clearInterruptOutcome();
    const callSignal = callAbortSignal(input.abortSignal, control.abort.signal);

    const scope: CallScope = {
      callState,
      callMessages,
      stepBase,
      partsBefore,
      callSignal,
      closeSegment: this.#listenForInterrupt(control),
      callStream: this.start,
    };

    return this.#callOwners(scope, control);
  }

  // A new call is a new send: the anchor of its first step, its failure, and
  // its cut all start over, while the collector keeps the cut the previous call
  // left.
  #startSend(pendingFailedSend: CallStreamOptions['pendingFailedSend']): void {
    const { state } = this.#deps.callDeps;
    state.clearCutAnchor();
    state.clearSendFailure();
    state.clearFailedSendCut();
    state.clearFailedStepBoundary();
    state.oweCut(pendingFailedSend?.cut);
  }

  #listenForInterrupt(control: SegmentControl): () => void {
    const { callDeps, segmentAborts } = this.#deps;
    const { termination, input } = callDeps;

    const onInterrupt = () => {
      // The yield comes first, so a host command returns before the
      // settlement waits for it.
      control.yield.abort();
      termination.settleOnInterrupt().catch(noop);
    };

    control.abort.signal.addEventListener('abort', onInterrupt, { once: true });

    return () => {
      control.abort.signal.removeEventListener('abort', onInterrupt);
      segmentAborts?.endSegment(input.runId, control);
    };
  }

  #callOwners(scope: CallScope, control: SegmentControl): OpenedCall {
    const { callDeps } = this.#deps;
    const delivery = new CallDelivery(callDeps, scope);

    const sendSettlement = new CallSendSettlement(callDeps, scope, delivery);

    const failedSend = new CallFailedSend(callDeps, scope, delivery);

    callDeps.state.recordStopCause(undefined);

    return { scope, control, delivery, sendSettlement, failedSend };
  }

  async #streamCall(
    opened: OpenedCall,
    options: CallStreamOptions,
  ): Promise<AttemptRun> {
    const { scope, control } = opened;
    const { callDeps, segmentAborts } = this.#deps;
    const { client } = callDeps.input;

    if (
      segmentAborts !== undefined &&
      callDeps.state.quotaRequest === undefined
    )
      await this.#yieldWhenSteered(control);

    if (!this.#hasTools) await this.#startStepless(scope);

    const call = this.#modelCall(opened, () => result);

    const result = client.streamText(this.#streamOptions(scope, call, options));

    return { result, nextCall: () => scope.callState.nextCall() };
  }

  // A steer that was admitted before this call began has no segment to
  // signal, so the call reads the pending item itself (level trigger).
  async #yieldWhenSteered(control: SegmentControl): Promise<void> {
    const { callDeps } = this.#deps;
    const { tenantDb, input } = callDeps;

    const pending = await tenantDb.runAs(input.userId, (tx) =>
      new ChatDeliveriesRepository(tx).hasPendingSteering(
        input.chatId,
        input.userId,
      ),
    );

    if (pending) control.yield.abort();
  }

  async #startStepless(scope: CallScope): Promise<void> {
    const { state, progress } = this.#deps.callDeps;
    const { stepBase, partsBefore } = scope;

    progress.flushDeltas();
    state.setStepNumber(stepBase);
    state.step.recordStartSequence(await progress.persistStepStartSequence());
    state.checkpointStep(partsBefore);
    state.step.recordModelOutputStart(partsBefore);
  }

  #modelCall(
    opened: OpenedCall,
    result: () => ModelStreamResult,
  ): ModelCallFinish & ModelCallError {
    const { scope, delivery, sendSettlement, failedSend } = opened;
    const { callState, callMessages, stepBase, callSignal } = scope;

    return {
      messages: callMessages,
      stepBase,
      signal: callSignal,
      stepsStarted: () => callState.stepsStarted,
      closeSegment: scope.closeSegment,
      setNextCall: (next: AttemptRun['nextCall']) => {
        callState.setNextCall(next);
      },
      responseMessages: async () => (await result().response).messages,
      deliverAtBoundary: delivery.deliverAtBoundary,
      continueAfterWait: delivery.continueAfterWait,
      decideFailedSend: failedSend.decideFailedSend,
      settlePendingAbort: sendSettlement.settlePendingAbort,
      recoverSupersededSend: sendSettlement.recoverSupersededSend,
      suspendQuotaSend: sendSettlement.suspendQuotaSend,
    };
  }

  #streamOptions(
    scope: CallScope,
    call: ModelCallFinish & ModelCallError,
    options: CallStreamOptions,
  ): StreamTextOptions {
    return {
      onRetry: this.#onRetry,
      onRequestUsage: this.#onRequestUsage,
      ...this.#sendOptions(scope, options),
      ...(this.#hasTools && this.#toolOptions(scope)),
      ...this.#observerOptions(call),
    };
  }

  readonly #onRetry: NonNullable<StreamTextOptions['onRetry']> = async (
    retry,
  ) => {
    const { state, progress } = this.#deps.callDeps;
    progress.persistReasoning(progress.reasoningDeltas.flush());
    state.markSendDiscarded();
    progress.persistDelta(progress.deltas.flush());
    progress.persistFencedModelEvent('model.retrying', retry);
    await state.deltaWrites;

    if (state.progressWriteFailed) {
      throw new Error('Failed to persist the model retry before its delay.');
    }
  };

  readonly #onRequestUsage: NonNullable<StreamTextOptions['onRequestUsage']> = (
    usage,
    requestGenerationMs,
  ) => {
    const { requestUsageReceipts } = this.#deps;
    const { state, progress, execution } = this.#deps.callDeps;
    const { prepared, compactionStartedThisAttempt } = execution;
    const firstReceipt = requestUsageReceipts.length === 0;
    requestUsageReceipts.push(usage);

    if (
      firstReceipt &&
      compactionStartedThisAttempt &&
      (usage.inputTokens ??
        estimateModelRequestTokens({
          system: prepared.system,
          messages: state.step.boundaryMessages,
          toolDeclarations: prepared.toolDeclarations,
          ...(state.step.progressCheckMedia !== undefined && {
            media: state.step.progressCheckMedia,
          }),
        })) >= execution.compactionThreshold
    ) {
      progress.disableAutomaticCompaction();
    }

    state.addGenerationMs(requestGenerationMs);
  };

  #sendOptions(scope: CallScope, options: CallStreamOptions): SendOptions {
    const { callDeps, attemptFailedSend } = this.#deps;
    const { input, effort, execution, instanceConfig } = callDeps;
    const { requestRetriesUsed = 0, pendingFailedSend } = options;

    return {
      system: execution.prepared.system,
      messages: scope.callMessages,
      requestRetriesUsed,
      // The failed send's class: the first send waits its retry delay with
      // the carried count, and fails at the cap (D4). A call that continues
      // a withdrawn interrupt carries only the cut it owes.
      ...(pendingFailedSend?.failure !== undefined && {
        pendingFailure: pendingFailedSend.failure,
      }),
      // The Run learns of a started-call failure while its calls run (D1).
      onSendFailed: attemptFailedSend.noteSendFailure,
      chat: { id: input.chatId, lane: 'main' },
      abortSignal: scope.callSignal,
      media: execution.media,
      reservedOutputTokens: instanceConfig.config.runs.maxOutputTokens,
      // Absent → no provider option at all, leaving the provider default.
      ...(effort !== undefined && { effort }),
    };
  }

  readonly #onCapReached = (): void => {
    const { state, progress } = this.#deps.callDeps;
    const maxStepsPerRun = this.#maxStepsPerRun;

    if (state.cappedAt !== null) return;
    state.recordStepCap(maxStepsPerRun);
    progress.enqueueEvent('run.step_cap_reached', {
      stepsUsed: maxStepsPerRun,
      maxSteps: maxStepsPerRun,
    });
  };

  // Tool loop: pass the pre-filtered set + the operator step cap. Absent when
  // no tool is available → the answer-only single-generation path (today's
  // pre-tool-loop behavior).
  #toolOptions(scope: CallScope): ToolOptions {
    const { callDeps, toolRunner, toolSet, stepBoundary } = this.#deps;
    const { state, execution } = callDeps;
    const maxStepsPerRun = this.#maxStepsPerRun;

    return {
      tools: toolSet,
      onToolSet: (record) => toolRunner.bindToolRecord(record),
      // A continuation inside a segment gets what the earlier calls left.
      maxSteps:
        maxStepsPerRun === null
          ? null
          : Math.max(
              0,
              maxStepsPerRun -
                scope.stepBase -
                execution.stepBudgetOffset -
                execution.wakeStepOffset,
            ),
      stopWhenExtra: stepBoundary.stopWhenExtra,
      onStepStart: (step) =>
        startModelStep(
          state,
          scope.callState,
          this.#ports.stepStartPorts,
          step,
        ),
      // Fires once, the moment the model client disables tools for the next
      // step because maxStepsPerRun tool-requesting steps already ran (D6) —
      // record it as a distinct run event; the cap-marker PART is persisted in
      // onFinish once the run actually completes (a run that errors mid-loop
      // after capping does not claim to have "completed with the cap").
      onCapReached: this.#onCapReached,
      // A tool call the model requested but that never passed the gate/schema
      // check (unlisted/non-read_only/hallucinated name, or schema-invalid
      // args) — recorded for durability/UI visibility (D3/D6 "recorded,
      // non-fatal tool error"). No 'tool.started' event: the call never
      // genuinely ran.
      onUnavailableToolCall: (event) =>
        refuseToolCall(this.#ports.toolsPort, event),
    };
  }

  #observerOptions(call: ModelCallFinish & ModelCallError): ObserverOptions {
    const { state, tools } = this.#deps.callDeps;
    const { deltaPorts, toolsPort, errorDeps, finishDeps } = this.#ports;

    return {
      // The call's opaque metadata, held before the call can execute or be
      // refused, and copied to its `tool.requested` event and stored part
      // (design A7).
      onToolCallMetadata: (toolCallId, providerMetadata) => {
        tools.holdProviderMetadata(toolCallId, providerMetadata);
      },
      onToolCall: (toolCall) => requestToolCall(toolsPort, toolCall),
      onTextDelta: (text, partId, providerMetadata) =>
        streamTextDelta(state, deltaPorts, { text, partId, providerMetadata }),
      onReasoningDelta: (text, partId, providerMetadata) =>
        streamReasoningDelta(state, deltaPorts, {
          text,
          partId,
          providerMetadata,
        }),
      onError: (event) => handleModelCallError(state, errorDeps, call, event),
      onFinish: (event) => finishModelCall(state, finishDeps, call, event),
    };
  }

  async #failCall(error: unknown, opened: OpenedCall): Promise<AttemptRun> {
    const { callDeps } = this.#deps;

    const { state, termination, attemptSettlement, input, attemptId } =
      callDeps;

    const { callSignal, closeSegment } = opened.scope;

    state.endWorkspaceAttempt();
    termination.unwatchParentAbort();
    closeSegment();

    // A synchronous throw can happen before stream callbacks exist, so
    // settle the Run here rather than leave it for the deadman sweep.
    await attemptSettlement.settleIfAborted(input, attemptId);

    if (state.progressWriteFailed) {
      await attemptSettlement.settleProgressWriteFailure({
        userId: input.userId,
        runId: input.runId,
        attemptId,
        telemetry: callDeps.buildAssistantTelemetry(null, 'error'),
      });

      throw error;
    }

    if (error instanceof ProviderFailure && !callSignal?.aborted) {
      const switched = await callDeps.switchProviderFailure(
        error,
        state.collector.parts(),
        state.owedCut?.superseded,
      );

      if (switched !== undefined) return switched;
    }

    rethrowCredentialStoreError(error);
    await attemptSettlement.failSynchronousThrow(input, attemptId, error);
    throw error;
  }
}
