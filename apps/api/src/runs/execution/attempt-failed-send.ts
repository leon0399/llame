import { errorMessageWithoutParams } from '../../db/loggable-error';
import {
  isReasoningPart,
  isTextPart,
  type MessagePart,
} from '../../chats/context-builder';
import { createProviderFailureItem } from '../../chats/provider-failure-notice';
import { ProviderFailure } from '../../models/provider-failure';
import { afterLastToolPart } from '../model-switch';
import { modelRequestFailure } from '../errors/model-request-failure';
import type { ExecuteRunInput, FailedSendCut } from '../run-execution.service';
import type {
  AssistantTurnTelemetry,
  AssistantTurnWrite,
} from '../run-reply-finalizer';
import type { TerminalRunStatus } from '../run-status';
import { expiredRunMessage } from './run-abort-classification';
import type { AttemptState } from './attempt-state';
import type { PostTurnWork } from './post-turn-work.service';
import type { ProgressLog } from './progress-log';
import type { RunSettlement } from './run-settlement.service';
import type { ToolTermination } from './tool-termination';

/** The status a failed send's Run ends with: a completed Run never failed. */
export type FailedSendStatus = Exclude<TerminalRunStatus, 'completed'>;

export interface AttemptFailedSendDeps {
  readonly state: AttemptState;
  readonly progress: ProgressLog;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly stepOffset: number;
  readonly termination: Pick<ToolTermination, 'settleOpenAndDrain'>;
  readonly runSettlement: RunSettlement;
  readonly postTurnWork: PostTurnWork;
}

/**
 * One record for the payload and the error of a failed Run: both name the same
 * cause. A failed Run adds the failure's code, reset and hint.
 */
export function failureDetailsOf(
  status: FailedSendStatus,
  message: string,
  failure: ReturnType<typeof modelRequestFailure>,
) {
  return {
    message,
    ...(status === 'failed' && {
      code: failure.code,
      ...(failure.resetsAt !== undefined && { resetsAt: failure.resetsAt }),
      // The owner's next-candidate switch ends its hold at this hint.
      ...(failure.hintMs !== undefined && { hintMs: failure.hintMs }),
    }),
  };
}

/**
 * The text and reasoning parts a failed send kept: the first parts its anchor
 * counted, since text and reasoning only ever append. Every other part, calls
 * and context items, is kept regardless of where a later settled call placed
 * it.
 */
function partsKeptThroughAnchor(
  parts: Array<MessagePart>,
  keptOutput: number,
): Array<MessagePart> {
  let outputSeen = 0;

  return parts.filter((part) => {
    if (!isTextPart(part) && !isReasoningPart(part)) return true;
    outputSeen += 1;

    return outputSeen <= keptOutput;
  });
}

/**
 * What one attempt does about a send that broke after a started tool call
 * (design D1-D3). `callStream` resets the recorded state per call. The cut is
 * applied once per failed send, so the abort and finish writers cannot cut
 * twice.
 */
export class AttemptFailedSend {
  readonly #deps: AttemptFailedSendDeps;

  constructor(deps: AttemptFailedSendDeps) {
    this.#deps = deps;
  }

  /**
   * Records a send that failed after it streamed its complete tool-call part
   * (D1), while the send's calls still run. A send without such a part, and
   * a failure that arrives before this step's first call, keep the shipped
   * retry and failure paths.
   */
  readonly noteSendFailure = (error: unknown): void => {
    const { state } = this.#deps;

    if (!(error instanceof ProviderFailure) || !error.toolCallStarted) return;

    if (state.cutAnchor === undefined) return;

    state.recordSendFailure({
      failure: error,
      step: state.currentStepNumber,
      anchor: state.cutAnchor,
    });
  };

  /**
   * Captures the cut anchor of a just-arrived complete tool-call part (D3):
   * both delta buffers flush first, so a short text prefix before the call
   * stays outside the cut, and the sequence read queues behind every event
   * written so far, exactly as `persistStepStartSequence` does.
   */
  readonly persistCutAnchor = (): void => {
    const { state, progress } = this.#deps;

    progress.flushDeltas();
    // The call is a structurally distinct part, so the text the send
    // streams after it is a new part even under the id the wire kept (D3).
    state.cursors.endTextPart();

    // Only the output parts the reply held: a call settled later takes its
    // placeholder's slot in place, so a full count would move the boundary.
    const keptOutput = state.collector
      .parts()
      .filter((part) => isTextPart(part) || isReasoningPart(part)).length;

    let sequence = 0;

    const read = progress.queueNextSequence('cut anchor', (next) => {
      sequence = next;
    });

    state.recordCutAnchor({
      sequence: read.then(() => sequence),
      keptOutput,
    });
  };

  /**
   * The cut of the failed send (D3/D6): drops the text and reasoning it
   * streamed after its last complete tool-call part, keeps its tool parts,
   * and stores the `provider-failure` notice directly after the last of them.
   * Applied at most once per send; every writer that persists the reply
   * awaits it first.
   */
  readonly applyFailedSendCut = async (): Promise<
    FailedSendCut | undefined
  > => {
    const { state, input, stepOffset } = this.#deps;

    // No failure of this call: a cut an earlier call still owes is the one
    // every writer of this reply names.
    if (state.sendFailure === undefined) return state.owedCut;

    if (state.failedSendCut !== undefined) return state.failedSendCut;

    const { failure, step, anchor } = state.sendFailure;
    const fromSequence = await anchor.sequence;

    // A failed progress write settles the Run through its shipped path.
    if (state.progressWriteFailed) return undefined;

    // Keep the output the send streamed through its last complete call.
    const kept = partsKeptThroughAnchor(
      state.collector.parts(),
      anchor.keptOutput,
    );

    const notice = createProviderFailureItem({
      runId: input.runId,
      failureClass: failure.code,
    });

    const toolEnd = afterLastToolPart(kept);

    state.resetCollector();
    state.collector.seed([
      ...kept.slice(0, toolEnd),
      notice,
      ...kept.slice(toolEnd),
    ]);
    // The failed send reported no usage, so the reply is not complete.
    state.markSendDiscarded();
    state.recordFailedSendCut({
      superseded: { fromSequence, step: stepOffset + step },
      notice,
    });

    return state.failedSendCut;
  };

  /**
   * Ends the Run an `onError` error that is not the failed send itself
   * leaves: it settles the open calls, keeps the cut and the notice of an
   * earlier failed send, and writes the reply with the terminal events (D6).
   */
  readonly settleErrorOutcome = async (
    error: unknown,
    status: FailedSendStatus,
    assistantTelemetry: AssistantTurnTelemetry,
    progressFailureTelemetry: AssistantTurnTelemetry,
  ): Promise<void> => {
    const { input, termination } = this.#deps;

    // A stalled model stream is a model-level failure, not an abort: it
    // ends the run terminally `failed` under its own error code so the
    // cause survives on the run and its event (the same treatment
    // `outcome_unknown` gets), and the job succeeds without a retry.
    const failure = modelRequestFailure(error);

    const message =
      status === 'expired'
        ? expiredRunMessage(input.abortSignal)
        : errorMessageWithoutParams(error);

    // Settle before reading parts: a call still open here was rendered as
    // running live, and an unsettled part is filtered out of history — so
    // without this the live view and the reload disagree.
    if (
      !(await termination.settleOpenAndDrain(status, progressFailureTelemetry))
    )
      return;

    // A reply this error ends still keeps the cut and the notice of an
    // earlier failed send, and names the cut (D6).
    const cut = await this.applyFailedSendCut();

    await this.#finishErrored({
      failure,
      message,
      status,
      cut,
      assistantTelemetry,
    });
  };

  async #finishErrored(outcome: {
    failure: ReturnType<typeof modelRequestFailure>;
    message: string;
    status: FailedSendStatus;
    cut: FailedSendCut | undefined;
    assistantTelemetry: AssistantTurnTelemetry;
  }): Promise<void> {
    const { state, input, attemptId } = this.#deps;
    const { failure, message, status, cut, assistantTelemetry } = outcome;

    const failureDetails = failureDetailsOf(status, message, failure);

    const turn: AssistantTurnWrite = {
      chatId: input.chatId,
      inReplyTo: input.userMessage.id,
      // Same "show what the user actually saw" honesty as streamedText:
      // reasoning and any tool activity that happened before the
      // abort/error are kept too, not silently dropped while the partial
      // answer survives. No cap notice here — the run didn't complete (see
      // onFinish), so it can't claim "answered at cap".
      parts: state.collector.parts(),
      telemetry: assistantTelemetry,
    };

    const finish = await this.#deps.runSettlement.finishRun({
      userId: input.userId,
      runId: input.runId,
      status,
      attemptId,
      modelCompleted: {
        finishReason: null,
        telemetry: assistantTelemetry,
      },
      runPayload: { status, ...failureDetails },
      error: failureDetails,
      assistantTurn: turn,
      superseded: cut?.superseded,
    });

    await this.#deps.postTurnWork.afterAssistantTurn(
      finish.assistantMessage,
      input.userId,
      turn.telemetry,
    );
  }
}
