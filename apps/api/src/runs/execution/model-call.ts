import type { ModelMessage, ProviderMetadata } from 'ai';
import type { MessagePart } from '../../chats/context-builder';
import type { TurnTelemetry } from '../../chats/turn-telemetry';
import type { ModelToolDeclaration, PermissionDecision } from '../../db/schema';
import type { MediaSizing } from '../../media/epoch-admission';
import type { ModelClient, SdkRefusal } from '../../models/model-client';
import type { ToolResult } from '../../tools/types';
import type { DeltaBuffer } from '../delta-buffer';
import type { InRunAttemptProducer } from '../in-run-context-items';
import type {
  ExecuteAttemptInput,
  PreparedExecutionContext,
  AttemptRun,
} from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import type { SupersededModelOutput } from '../superseded-output';
import type { AttemptSettlement } from './attempt-settlement.service';

/** The attempt's stream telemetry, as the callbacks record and read it. */
export interface TelemetryPort {
  readonly buildAssistantTelemetry: (
    finishReason: TurnTelemetry['finishReason'],
    status: TurnTelemetry['status'],
    stepCount?: number,
  ) => AssistantTurnTelemetry;
  readonly noteOutputDelta: (text: string) => void;
}

/** The buffered `model.delta` and `reasoning.delta` events of the progress log. */
export interface ProgressPort {
  readonly deltas: DeltaBuffer;
  readonly reasoningDeltas: DeltaBuffer;
  readonly persistDelta: (text: string | null) => void;
  readonly persistReasoning: (text: string | null) => void;
}

/** The ids and metadata events of the reply's text and reasoning parts. */
export interface PartsPort {
  readonly stepOffset: number;
  /** A text part's opaque provider metadata rides its own `model.delta`. */
  readonly persistTextMetadata: (
    partId: string | undefined,
    providerMetadata: ProviderMetadata,
  ) => void;
  /** A reasoning part's opaque provider metadata rides its own event. */
  readonly persistReasoningMetadata: (
    partId: string | undefined,
    providerMetadata: ProviderMetadata,
  ) => void;
}

/** A tool call as the model requested it. */
export interface ToolCallRecord {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
}

/** What the model call's tool-call observations record. */
export interface ToolsPort {
  readonly persistCutAnchor: () => void;
  readonly deferredWaitDeclaration: () => ModelToolDeclaration | undefined;
  readonly deferredWaitCalls: Array<Promise<PromiseSettledResult<void>>>;
  readonly executeDeclaredTool: (
    declaration: ModelToolDeclaration,
    call: ToolCallRecord,
  ) => Promise<ToolResult>;
  readonly reserveToolRequest: (
    call: ToolCallRecord,
    options: { sdkRefusal?: SdkRefusal; intent?: string },
  ) => void;
  readonly emitToolRequested: (
    call: ToolCallRecord,
    permission: PermissionDecision | undefined,
  ) => void;
  readonly recordToolCompleted: (
    call: ToolCallRecord,
    result: ToolResult,
  ) => void;
}

/** What a step's start needs to prepare the context of its request. */
export interface StepContextPort {
  readonly persistStepStartSequence: () => Promise<number>;
  readonly workspaceRoot: { beginStep: () => void };
  readonly inRunProducer: InRunAttemptProducer | undefined;
  readonly storeInRunSnapshot: (
    parts: Array<MessagePart>,
    superseded?: SupersededModelOutput,
  ) => Promise<void>;
  readonly compactionStartedThisAttempt: boolean;
  readonly loadProgressCheckMedia: (
    messages: Array<ModelMessage>,
  ) => Promise<MediaSizing>;
}

/** What the finish and error callbacks of one attempt share, built once per attempt. */
export interface ModelCallDeps
  extends
    Pick<ExecuteAttemptInput, 'input' | 'attemptId'>,
    Pick<TelemetryPort, 'buildAssistantTelemetry'>,
    ProgressPort {
  readonly attemptSettlement: AttemptSettlement;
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
