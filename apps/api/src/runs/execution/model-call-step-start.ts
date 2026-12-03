import type { ModelMessage } from 'ai';
import type { AuthoredContextItemPart } from '../../chats/context-item';
import type { ModelStepStart } from '../../models/model-client';
import type { FailedSendCut } from '../run-execution.service';
import type { AttemptState } from './attempt-state';
import type { ProgressPort, StepContextPort } from './model-call';
import type { CallState } from './step-state';

/** What a step's start shares with the attempt that built it. */
type StepStartPorts = ProgressPort & StepContextPort;

/** Drains the delta buffers and opens the step in the attempt's state. */
async function openStep(
  state: AttemptState,
  call: CallState,
  deps: StepStartPorts,
  { messages, stepNumber }: ModelStepStart,
): Promise<void> {
  const {
    deltas,
    reasoningDeltas,
    persistDelta,
    persistReasoning,
    persistStepStartSequence,
    workspaceRoot,
  } = deps;

  persistReasoning(reasoningDeltas.flush());
  persistDelta(deltas.flush());
  state.setStepNumber(call.stepBase + stepNumber);
  // A new step's first tool-call part starts its own cut anchor.
  state.clearCutAnchor();
  state.step.recordStartSequence(await persistStepStartSequence());
  state.checkpointStep(state.collector.parts().length);
  state.step.resetToolProgress();
  state.clearDeferredWaitStep();
  call.beginStep();
  workspaceRoot.beginStep();
  state.inRunItems.beginStep(messages);
}

/**
 * Stages the context the step's producers add, and stores the snapshot that
 * carries them and the cut the step owes, in one fenced write.
 */
async function stageStepContext(
  state: AttemptState,
  deps: StepStartPorts,
  { messages, stepNumber }: ModelStepStart,
  cut: FailedSendCut | undefined,
): Promise<void> {
  const staged: Array<AuthoredContextItemPart> = [];
  await deps.inRunProducer?.prepareStep({
    messages,
    stepNumber,
    stage: (part) => {
      staged.push(part);
    },
  });

  if (staged.length > 0 || cut !== undefined) {
    await deps.storeInRunSnapshot(
      [...state.collector.parts(), ...staged],
      cut?.superseded,
    );
    // The write committed: the cut is no longer owed.
    state.settleOwedCut();
  }

  for (const part of staged) {
    state.inRunItems.stage(part);
    state.collector.contextItem(part);
  }
}

/** The `onStepStart` of one model call: the messages the step's request carries. */
export async function startModelStep(
  state: AttemptState,
  call: CallState,
  deps: StepStartPorts,
  step: ModelStepStart,
): Promise<Array<ModelMessage> | undefined> {
  const { messages, stepNumber } = step;

  await openStep(state, call, deps, step);

  // The failed send's cut is stored in ONE fenced write before
  // this step's first send, even when that send waits a retry
  // delay (D4). The notice itself is already collected directly
  // after the last kept tool part and travels in `messages`, so
  // nothing is staged or collected twice.
  if (call.consumeInitialContextSkip(stepNumber)) {
    state.step.recordBoundaryMessages(messages);
    state.step.recordModelOutputStart(state.collector.parts().length);

    return messages;
  }

  const cut = state.owedCut;

  await stageStepContext(state, deps, step, cut);

  // This boundary includes context committed for the step above,
  // but no provider output from its request.
  state.step.recordModelOutputStart(state.collector.parts().length);

  const preparedMessages = state.inRunItems.applyToStep(messages);
  state.step.recordBoundaryMessages(preparedMessages ?? messages);

  if (
    deps.compactionStartedThisAttempt &&
    state.step.progressCheckMedia === undefined
  ) {
    state.step.recordProgressCheckMedia(
      await deps.loadProgressCheckMedia(state.step.boundaryMessages),
    );
  }

  return preparedMessages;
}
