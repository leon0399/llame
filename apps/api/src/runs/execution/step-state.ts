import type { MediaSizing } from '../../media/epoch-admission';
import type { SegmentControl } from '../control/run-abort-registry';
import type {
  AttemptRun,
  PreparedExecutionContext,
} from '../run-execution.service';

type RequestMessages = PreparedExecutionContext['messages'];

/** The stream telemetry a step starts from, restored when its send is discarded. */
export interface StreamTelemetryMark {
  readonly firstOutputDeltaMs: number | undefined;
  readonly outputDeltaCount: number;
}

/**
 * What the attempt's current step has recorded. One instance per attempt, never
 * rebuilt per step or per call: a step's values stay readable across the
 * awaits of the next step's start, and the failure paths read them then.
 */
export class StepState {
  #startSequence = 1;
  #modelOutputStart = 0;
  #resultStart = 0;
  #streamedText = '';
  #telemetry: StreamTelemetryMark = {
    firstOutputDeltaMs: undefined,
    outputDeltaCount: 0,
  };
  #toolsCompleted = 0;
  #waitCallId: string | undefined;
  #boundaryMessages: RequestMessages;
  #progressCheckMedia: MediaSizing | undefined;

  constructor(boundaryMessages: RequestMessages) {
    this.#boundaryMessages = boundaryMessages;
  }

  /** The sequence of the step's model request boundary event. */
  get startSequence(): number {
    return this.#startSequence;
  }

  /** How many reply parts the step's request boundary already held. */
  get modelOutputStart(): number {
    return this.#modelOutputStart;
  }

  /** Where the step's own parts start in the reply. */
  get resultStart(): number {
    return this.#resultStart;
  }

  /** The streamed text as the step started. */
  get streamedText(): string {
    return this.#streamedText;
  }

  /** The stream telemetry as the step started. */
  get telemetry(): StreamTelemetryMark {
    return this.#telemetry;
  }

  get toolsCompleted(): number {
    return this.#toolsCompleted;
  }

  /** The messages the step's request carried. */
  get boundaryMessages(): RequestMessages {
    return this.#boundaryMessages;
  }

  /** Loaded once the attempt has compacted; absent before. */
  get progressCheckMedia(): MediaSizing | undefined {
    return this.#progressCheckMedia;
  }

  recordStartSequence(sequence: number): void {
    this.#startSequence = sequence;
  }

  recordModelOutputStart(partCount: number): void {
    this.#modelOutputStart = partCount;
  }

  /** Mark where the step starts: its parts, streamed text, and telemetry. */
  checkpoint(
    resultStart: number,
    streamedText: string,
    telemetry: StreamTelemetryMark,
  ): void {
    this.#resultStart = resultStart;
    this.#streamedText = streamedText;
    this.#telemetry = telemetry;
  }

  /** The step's tool calls start over: none settled, no `wait` claimed. */
  resetToolProgress(): void {
    this.#toolsCompleted = 0;
    this.#waitCallId = undefined;
  }

  recordToolCompleted(): void {
    this.#toolsCompleted += 1;
  }

  /**
   * Claims the step's one `wait` call. Returns the call that holds it, or
   * undefined when this call does.
   */
  beginWaitCall(toolCallId: string): string | undefined {
    if (this.#waitCallId !== undefined) return this.#waitCallId;
    this.#waitCallId = toolCallId;

    return undefined;
  }

  recordBoundaryMessages(messages: RequestMessages): void {
    this.#boundaryMessages = messages;
  }

  recordProgressCheckMedia(media: MediaSizing): void {
    this.#progressCheckMedia = media;
  }
}

const noNextCall: AttemptRun['nextCall'] = () => undefined;

/**
 * What one `streamText` call of the attempt tracks. Built inside each call:
 * `callStream` re-enters while an earlier call's callbacks are still live.
 */
export class CallState {
  readonly stepBase: number;
  readonly #control: SegmentControl;
  #stepsStarted = 0;
  #skipInitialContextPreparation: boolean;
  #nextCall = noNextCall;
  #interruptSettlement: Promise<void> | undefined;

  constructor(
    stepBase: number,
    skipInitialContextPreparation: boolean,
    control: SegmentControl,
  ) {
    this.stepBase = stepBase;
    this.#skipInitialContextPreparation = skipInitialContextPreparation;
    this.#control = control;
  }

  /** The call's controller: an owner interrupt aborts it (run-steering D7). */
  get segment(): AbortController {
    return this.#control.abort;
  }

  /** The yield signal of the same call (background-jobs D13). */
  get segmentYield(): AbortSignal {
    return this.#control.yield.signal;
  }

  get interruptSettlement(): Promise<void> | undefined {
    return this.#interruptSettlement;
  }

  /** The interrupt settles the open calls once; later callers share it. */
  settleInterruptionOnce(settle: () => Promise<void>): Promise<void> {
    return (this.#interruptSettlement ??= settle());
  }

  /** The call the segment loop starts once this one is drained. */
  nextCall(): ReturnType<AttemptRun['nextCall']> {
    return this.#nextCall();
  }

  setNextCall(next: AttemptRun['nextCall']): void {
    this.#nextCall = next;
  }

  get stepsStarted(): number {
    return this.#stepsStarted;
  }

  beginStep(): void {
    this.#stepsStarted += 1;
  }

  /**
   * Whether the call's first step reuses the context its caller prepared. The
   * skip is spent once it applies.
   */
  consumeInitialContextSkip(stepNumber: number): boolean {
    if (!this.#skipInitialContextPreparation || stepNumber !== 0) return false;

    this.#skipInitialContextPreparation = false;

    return true;
  }
}
