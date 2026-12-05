import type { ProviderFailure } from '../../models/provider-failure';
import { createAssistantPartCollector } from '../stream-bridge/assistant-transcript';
import { createInRunContextItems } from '../in-run-context-items';
import type { QuotaRequestState } from '../quota-wake-projection';
import type {
  FailedSendCut,
  FailedStepCause,
  PreparedExecutionContext,
} from '../run-execution.service';
import type { WaitRequest } from '../run-wait-suspension';
import { PartCursors } from './part-cursors';
import { StepState } from './step-state';

/**
 * Where a send's kept output ends, captured at its last complete tool-call
 * part (continue-after-broken-send D3): the sequence a `model.superseded`
 * event names, and how many text and reasoning parts the reply held through
 * that part.
 *
 * The count, never an array index: a call's part is a `pending-tool` slot that
 * `parts()` hides until the call settles, and settling replaces it in place —
 * so an index taken before that shifts every part after it, while text and
 * reasoning parts are only ever appended and keep their order.
 */
export type CutAnchor = {
  readonly sequence: Promise<number>;
  readonly keptOutput: number;
};

/** A send that failed after it streamed a complete tool-call part (D1). */
export type FailedSend = {
  readonly failure: ProviderFailure;
  /** The reply-wide step that failed, in the call's own numbering. */
  readonly step: number;
  readonly anchor: CutAnchor;
};

/** Why a call stops at a step boundary, or settles without a terminal write. */
export type StopCause =
  | 'cancel'
  | 'delivery'
  | 'suspend'
  | 'compact'
  | 'superseded'
  | 'quota';

/**
 * What one attempt has recorded so far, read-only. Context producers and step
 * observers receive this, never the state that mutates it.
 */
export interface AttemptStateView {
  readonly quotaRequest: QuotaRequestState | undefined;
  /** Text streamed since the reply's last cut. */
  readonly streamedText: string;
  readonly progressWriteFailed: boolean;
  readonly currentStepNumber: number;
  readonly sendFailure: FailedSend | undefined;
  readonly stopCause: StopCause | undefined;
  readonly pendingWait: boolean;
  readonly waitRequest: WaitRequest | undefined;
  readonly deferredWaitStep: boolean;
  /** The step cap the reply stopped at, when it did. */
  readonly cappedAt: number | null;
  readonly parentAbortSettlement: Promise<void> | undefined;
  readonly interruptOutcome: Promise<boolean> | undefined;
}

/**
 * The mutable state of one attempt. One instance per `executePreparedAttempt`
 * call, never shared across attempts: a paused worker whose attempt another
 * worker has claimed keeps writing to its own state only.
 */
export class AttemptState implements AttemptStateView {
  /** The ids the live stream names the open parts by. */
  readonly cursors = new PartCursors();
  /** The current step's record; one instance for the attempt. */
  readonly step: StepState;

  // Progress log.
  #deltaWrites: Promise<void> = Promise.resolve();
  #progressWriteFailed = false;

  // Collector.
  #collector = createAssistantPartCollector();
  #inRunItems = createInRunContextItems();
  #streamedText = '';

  // Step counters.
  #currentStepNumber = 0;
  #cappedAt: number | null = null;

  // Send state.
  #sendFailure: FailedSend | undefined;
  #stopCause: StopCause | undefined;
  #parentAbortSettlement: Promise<void> | undefined;
  #interruptOutcome: Promise<boolean> | undefined;
  #endWorkspaceAttempt: () => void = () => undefined;

  // Stream telemetry: the first streamed delta's offset, how many arrived, and
  // the model client's own generation time (#155).
  #firstOutputDeltaMs: number | undefined;
  #outputDeltaCount = 0;
  #generationMs = 0;

  // A failed send's cut.
  #cutAnchor: CutAnchor | undefined;
  #failedSendCut: FailedSendCut | undefined;
  #owedCut: FailedSendCut | undefined;
  #discardedSend = false;
  #failedStepBoundary: { readonly cause: FailedStepCause } | undefined;

  // Waits.
  #pendingWait = false;
  #waitRequest: WaitRequest | undefined;
  #deferredWaitStep = false;

  // Quota.
  #quotaRequest: QuotaRequestState | undefined;

  // Compaction.
  #automaticCompactionDisabled: boolean;
  #automaticCompactionAtBoundary = false;

  constructor(
    quotaRequest: QuotaRequestState | undefined,
    initialMessages: PreparedExecutionContext['messages'],
    compactionDisabledAtStart: boolean,
  ) {
    this.#quotaRequest = quotaRequest;
    this.step = new StepState(initialMessages);
    this.#automaticCompactionDisabled = compactionDisabledAtStart;
  }

  get view(): AttemptStateView {
    return this;
  }

  get quotaRequest(): QuotaRequestState | undefined {
    return this.#quotaRequest;
  }

  get collector(): ReturnType<typeof createAssistantPartCollector> {
    return this.#collector;
  }

  get inRunItems(): ReturnType<typeof createInRunContextItems> {
    return this.#inRunItems;
  }

  get deltaWrites(): Promise<void> {
    return this.#deltaWrites;
  }

  get progressWriteFailed(): boolean {
    return this.#progressWriteFailed;
  }

  get streamedText(): string {
    return this.#streamedText;
  }

  get currentStepNumber(): number {
    return this.#currentStepNumber;
  }

  get cappedAt(): number | null {
    return this.#cappedAt;
  }

  get sendFailure(): FailedSend | undefined {
    return this.#sendFailure;
  }

  get stopCause(): StopCause | undefined {
    return this.#stopCause;
  }

  get parentAbortSettlement(): Promise<void> | undefined {
    return this.#parentAbortSettlement;
  }

  get interruptOutcome(): Promise<boolean> | undefined {
    return this.#interruptOutcome;
  }

  get firstOutputDeltaMs(): number | undefined {
    return this.#firstOutputDeltaMs;
  }

  get outputDeltaCount(): number {
    return this.#outputDeltaCount;
  }

  get generationMs(): number {
    return this.#generationMs;
  }

  get cutAnchor(): CutAnchor | undefined {
    return this.#cutAnchor;
  }

  get failedSendCut(): FailedSendCut | undefined {
    return this.#failedSendCut;
  }

  /** The cut a call owes the next one, until a step-start write commits it. */
  get owedCut(): FailedSendCut | undefined {
    return this.#owedCut;
  }

  /** Whether a send's output was dropped, so the reply's usage is incomplete. */
  get discardedSend(): boolean {
    return this.#discardedSend;
  }

  get failedStepBoundary(): { readonly cause: FailedStepCause } | undefined {
    return this.#failedStepBoundary;
  }

  get pendingWait(): boolean {
    return this.#pendingWait;
  }

  get waitRequest(): WaitRequest | undefined {
    return this.#waitRequest;
  }

  get deferredWaitStep(): boolean {
    return this.#deferredWaitStep;
  }

  get automaticCompactionDisabled(): boolean {
    return this.#automaticCompactionDisabled;
  }

  /** A step end owes the compaction its boundary delivery carries. */
  get automaticCompactionAtBoundary(): boolean {
    return this.#automaticCompactionAtBoundary;
  }

  clearQuotaRequest(): void {
    this.#quotaRequest = undefined;
  }

  /** Queue a progress write behind the earlier ones; the chain stays ordered. */
  chainDeltaWrite(write: () => Promise<void>): Promise<void> {
    this.#deltaWrites = this.#deltaWrites.then(write);

    return this.#deltaWrites;
  }

  recordProgressWriteFailed(): void {
    this.#progressWriteFailed = true;
  }

  resetCollector(): void {
    this.#collector = createAssistantPartCollector();
  }

  resetInRunItems(): void {
    this.#inRunItems = createInRunContextItems();
  }

  appendStreamedText(text: string): void {
    this.#streamedText += text;
  }

  /**
   * A streamed delta of text counts, and stamps the first, only when it carries
   * text: an empty reasoning delivery is a part boundary whose text the
   * provider withheld, not streamed output.
   */
  noteOutputDelta(text: string, streamStartedAt: number): void {
    if (text.length === 0) return;
    this.#firstOutputDeltaMs ??= Date.now() - streamStartedAt;
    this.#outputDeltaCount += 1;
  }

  addGenerationMs(ms: number): void {
    this.#generationMs += ms;
  }

  /** Mark where the current step starts, from the reply's parts so far. */
  checkpointStep(resultStart: number): void {
    this.step.checkpoint(resultStart, this.#streamedText, {
      firstOutputDeltaMs: this.#firstOutputDeltaMs,
      outputDeltaCount: this.#outputDeltaCount,
    });
  }

  /** A discarded send leaves the streamed text and telemetry the step began with. */
  rewindToStepStart(): void {
    this.#streamedText = this.step.streamedText;
    this.#firstOutputDeltaMs = this.step.telemetry.firstOutputDeltaMs;
    this.#outputDeltaCount = this.step.telemetry.outputDeltaCount;
  }

  recordCutAnchor(anchor: CutAnchor): void {
    this.#cutAnchor = anchor;
  }

  clearCutAnchor(): void {
    this.#cutAnchor = undefined;
  }

  recordFailedSendCut(cut: FailedSendCut): void {
    this.#failedSendCut = cut;
  }

  clearFailedSendCut(): void {
    this.#failedSendCut = undefined;
  }

  /** A new call owes the cut its predecessor left, or none. */
  oweCut(cut: FailedSendCut | undefined): void {
    this.#owedCut = cut;
  }

  /** The write that stores the owed cut committed. */
  settleOwedCut(): void {
    this.#owedCut = undefined;
  }

  markSendDiscarded(): void {
    this.#discardedSend = true;
  }

  /** Decide a failed step's boundary cause once; later callers share it. */
  async settleFailedStepBoundary(
    decide: () => Promise<FailedStepCause>,
  ): Promise<FailedStepCause> {
    return (this.#failedStepBoundary ??= { cause: await decide() }).cause;
  }

  recordFailedStepBoundary(cause: FailedStepCause): void {
    this.#failedStepBoundary = { cause };
  }

  clearFailedStepBoundary(): void {
    this.#failedStepBoundary = undefined;
  }

  setStepNumber(step: number): void {
    this.#currentStepNumber = step;
  }

  recordStepCap(maxSteps: number | null): void {
    this.#cappedAt = maxSteps;
  }

  recordSendFailure(failure: FailedSend): void {
    this.#sendFailure = failure;
  }

  clearSendFailure(): void {
    this.#sendFailure = undefined;
  }

  recordStopCause(cause: StopCause | undefined): void {
    this.#stopCause = cause;
  }

  trackParentAbortSettlement(settlement: Promise<void>): void {
    this.#parentAbortSettlement = settlement;
  }

  clearInterruptOutcome(): void {
    this.#interruptOutcome = undefined;
  }

  /** The interrupt's settlement runs once; later callers share its outcome. */
  settleInterruptOnce(settle: () => Promise<boolean>): Promise<boolean> {
    return (this.#interruptOutcome ??= settle());
  }

  /** Keep the release for this call's workspace attempt. */
  holdWorkspaceAttempt(end: () => void): void {
    this.#endWorkspaceAttempt = end;
  }

  endWorkspaceAttempt(): void {
    this.#endWorkspaceAttempt();
  }

  recordWaitRequest(request: WaitRequest): void {
    this.#waitRequest = request;
  }

  markWaitPending(): void {
    this.#pendingWait = true;
  }

  clearPendingWait(): void {
    this.#pendingWait = false;
    this.#waitRequest = undefined;
  }

  /**
   * Turns automatic compaction off for the rest of the attempt and notes it in
   * the reply. Returns false when it was already off.
   */
  markCompactionDisabled(): boolean {
    if (this.#automaticCompactionDisabled) return false;

    this.#automaticCompactionDisabled = true;
    this.#collector.compactionNote({
      type: 'data-compaction-disabled',
      data: {},
    });

    return true;
  }

  recordAutomaticCompactionAtBoundary(): void {
    this.#automaticCompactionAtBoundary = true;
  }

  clearAutomaticCompactionAtBoundary(): void {
    this.#automaticCompactionAtBoundary = false;
  }

  markDeferredWaitStep(): void {
    this.#deferredWaitStep = true;
  }

  clearDeferredWaitStep(): void {
    this.#deferredWaitStep = false;
  }
}
