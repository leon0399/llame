import type { ProviderFailure } from '../../models/provider-failure';
import { createAssistantPartCollector } from '../assistant-transcript';
import { createInRunContextItems } from '../in-run-context-items';
import type { QuotaRequestState } from '../quota-wake-projection';
import type { WaitRequest } from '../run-wait-suspension';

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

  // Waits.
  #pendingWait = false;
  #waitRequest: WaitRequest | undefined;
  #deferredWaitStep = false;

  // Quota.
  #quotaRequest: QuotaRequestState | undefined;

  constructor(quotaRequest: QuotaRequestState | undefined) {
    this.#quotaRequest = quotaRequest;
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

  get pendingWait(): boolean {
    return this.#pendingWait;
  }

  get waitRequest(): WaitRequest | undefined {
    return this.#waitRequest;
  }

  get deferredWaitStep(): boolean {
    return this.#deferredWaitStep;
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

  restoreStreamedText(text: string): void {
    this.#streamedText = text;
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

  markDeferredWaitStep(): void {
    this.#deferredWaitStep = true;
  }

  clearDeferredWaitStep(): void {
    this.#deferredWaitStep = false;
  }
}
