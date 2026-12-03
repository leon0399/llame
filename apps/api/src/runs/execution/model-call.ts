import type { TurnTelemetry } from '../../chats/turn-telemetry';
import type { ModelClient } from '../../models/model-client';
import type { DeltaBuffer } from '../delta-buffer';
import type {
  ExecuteAttemptInput,
  PreparedExecutionContext,
  AttemptRun,
} from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import type { AttemptSettlement } from './attempt-settlement.service';

/** What the stream callbacks of one attempt share, built once per attempt. */
export interface ModelCallDeps extends Pick<
  ExecuteAttemptInput,
  'input' | 'attemptId'
> {
  readonly attemptSettlement: AttemptSettlement;
  readonly deltas: DeltaBuffer;
  readonly reasoningDeltas: DeltaBuffer;
  readonly buildAssistantTelemetry: (
    finishReason: TurnTelemetry['finishReason'],
    status: TurnTelemetry['status'],
    stepCount?: number,
  ) => AssistantTurnTelemetry;
  readonly persistDelta: (text: string | null) => void;
  readonly persistReasoning: (text: string | null) => void;
  readonly removeParentAbortListener: () => void;
}

/** One `streamText` call of the attempt, as its callbacks see it. */
export interface ModelCall {
  readonly messages: PreparedExecutionContext['messages'];
  readonly stepBase: number;
  readonly signal: AbortSignal | undefined;
  readonly stepsStarted: () => number;
  readonly closeSegment: () => void;
  readonly setNextCall: (next: AttemptRun['nextCall']) => void;
  readonly responseMessages: () => Promise<
    Awaited<ReturnType<ModelClient['streamText']>['response']>['messages']
  >;
}
