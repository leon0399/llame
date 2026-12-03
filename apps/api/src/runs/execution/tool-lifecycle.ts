import type { ProviderMetadata } from 'ai';
import { isRecord, isString } from '@workspace/runtime-safety';
import { ChatDeliveriesRepository } from '../../chats/chat-deliveries.repository';
import { ChatsRepository } from '../../chats/chats-repository';
import type { StoppedCall } from '../../chats/interrupted-notice';
import type { ModelToolDeclaration, PermissionDecision } from '../../db/schema';
import type { Db, TenantRunner } from '../../db/tenant-db.service';
import { ChatJobsRepository } from '../../jobs/chat-jobs.repository';
import { parseJobLocatorText } from '../../jobs/job-locator';
import { boundRetained, exceededEntry } from '../../media/attempt-media';
import type {
  RetainedMedia,
  RetainedSettlement,
} from '../../media/attempt-media';
import type { SdkRefusal } from '../../models/model-client';
import type {
  DerivedDecision,
  DerivedDecisionRecord,
} from '../../tools/permissions';
import type {
  InterruptFate,
  ToolClassification,
  ToolResult,
} from '../../tools/types';
import { toolActivityPart } from '../assistant-transcript';
import type {
  ExecuteRunInput,
  ToolCompletedEventPayload,
} from '../run-execution.service';
import type { RunEventType } from '../runs-repository';
import { retryRunTransaction } from '../run-transaction';
import { completeWaitInTransaction } from '../run-wait-completion';
import type { WaitRequest } from '../run-wait-suspension';
import { RunsRepository } from '../runs-repository';
import type { ToolActivityOrigin } from '../tool-activity-origin';
import { appendDerivedDecision } from './append-derived-decision';
import type { AttemptState } from './attempt-state';
import type { ToolCallRecord } from './model-call';
import { RunNotRunnableError } from './run-not-runnable.error';

/** A durably recorded tool request, with safe decision metadata once admitted. */
type ToolRequestedEventPayload = {
  toolCallId: string;
  toolName: string;
  input: unknown;
  intent?: string;
  /**
   * The AI SDK step that requested this call. A Continue Run groups the kept
   * parts by it, so two sequential steps with no text between them stay two
   * steps (turn-actions D6).
   */
  stepNumber: number;
  permission?: PermissionDecision;
  /** Absent means model-origin; see tool-activity-origin.ts. */
  origin?: ToolActivityOrigin;
  /**
   * The call's opaque provider metadata (design A7), copied to its stored tool
   * part by the event-log rebuild so a later request sends it back unchanged.
   */
  providerMetadata?: ProviderMetadata;
};

/** Appends one event to the Run's serialized progress chain. */
export type EnqueueEvent = <Payload extends object>(
  eventType: RunEventType,
  payload: Payload,
  payloadInTransaction?: (tx: Db) => Promise<Payload>,
) => void;

/** A call requested but not yet settled, with what its settlement needs (#293). */
export type OpenToolCall = {
  toolName: string;
  /** The input as the model submitted it, `i` included; recorded as-is. */
  toolInput: unknown;
  intent?: string;
  /** The step of the reply that requested the call (design D5). */
  step: number;
  /**
   * The SDK's own error text and input for a call its repair hook
   * refused, on the path that never ran the tool (design D3, A8).
   */
  sdkRefusal?: SdkRefusal;
  permission?: PermissionDecision;
  /** Derived-locator decisions, collected while the executor runs. */
  derivedDecisions?: Array<DerivedDecisionRecord>;
  /** Absent means model-origin (tool-activity-origin.ts). */
  origin?: ToolActivityOrigin;
  /**
   * The executing tool's classification, recorded only for a call that
   * started; a rejected call stores `classification: null` on its part
   * (turn-actions D10).
   */
  classification?: ToolClassification;
  /** The signal an owner interrupt aborts, for a call whose fate is `cancel`. */
  interruptSignal?: AbortSignal;
  /** What an interrupt does to this call, decided from its target. */
  fate?: InterruptFate;
  /** `tool.requested` was emitted for the call. */
  requested?: true;
  /** The call recorded its MCP `native.attempt`, so it was sent. */
  mcpDispatched?: boolean;
  /** Settles when the tool body returns; an interrupt waits on `finish` calls. */
  done?: Promise<void>;
};

export interface ReserveOptions {
  readonly origin?: ToolActivityOrigin;
  readonly sdkRefusal?: SdkRefusal;
  readonly intent?: string;
}

export interface ToolLifecycleDeps {
  readonly state: AttemptState;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly stepOffset: number;
  readonly retainedMedia: Map<string, RetainedMedia>;
  /** The base64 the reply's message already holds, which settled reads add to. */
  readonly retainedBytesUsed: number;
  readonly tenantDb: TenantRunner;
  readonly enqueueEvent: EnqueueEvent;
}

/**
 * Settle one model `read` of an unstored file against the message bound
 * (`media-attachments`): while its base64 fits what the reply already holds,
 * its entry stays and the result's part and event carry the bytes; past it, the
 * entry becomes the exceeded record, which the window latches at the limit, and
 * both carry `{ exceeded: true }`. Only a successful read keeps anything: a
 * cancelled or failed one names no marker, so its entry is dropped. A
 * system-origin read keeps its bytes in its own item, and every other call has
 * no entry, so neither records anything here.
 */
function settleRetainedMedia(input: {
  readonly retainedMedia: Map<string, RetainedMedia>;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly origin: ToolActivityOrigin | undefined;
  readonly status: ToolResult['status'];
  readonly used: number;
}): RetainedSettlement {
  const { retainedMedia, toolCallId, used } = input;

  if (
    input.toolName !== 'read' ||
    input.origin !== undefined ||
    input.status !== 'success'
  ) {
    return { used };
  }

  const entry = retainedMedia.get(toolCallId);

  if (entry === undefined) return { used };
  const settled = boundRetained(entry, used);

  if (settled.record !== undefined && 'exceeded' in settled.record) {
    retainedMedia.set(toolCallId, exceededEntry(entry));
  }

  return settled;
}

/** The job notices the `stop` tool reported settled jobs for, as the owner left them. */
async function reportedSettledJobIds(
  tx: Db,
  input: ExecuteRunInput,
  result: ToolResult,
): Promise<Array<string>> {
  const reportedJobs =
    isRecord(result) && Array.isArray(result['jobs']) ? result['jobs'] : [];

  const settledJobIds: Array<string> = [];
  const jobs = new ChatJobsRepository(tx);

  for (const entry of reportedJobs) {
    if (
      !isRecord(entry) ||
      !isString(entry['job']) ||
      !isString(entry['state']) ||
      (entry['state'] !== 'succeeded' &&
        entry['state'] !== 'failed' &&
        entry['state'] !== 'cancelled' &&
        entry['state'] !== 'timed_out' &&
        entry['state'] !== 'lost')
    ) {
      continue;
    }

    const locator = parseJobLocatorText(entry['job']);

    if (!locator) continue;

    const job = await jobs.findByLocator(
      input.chatId,
      input.userId,
      locator.kind,
      locator.seq,
    );

    if (job && job.state !== 'running' && job.state === entry['state']) {
      settledJobIds.push(job.id);
    }
  }

  return settledJobIds;
}

/** What a settled `stop` call's completion event consumes, fenced to the attempt. */
async function consumeStopJobNotices(
  tx: Db,
  run: { readonly input: ExecuteRunInput; readonly attemptId: string },
  payload: ToolCompletedEventPayload,
  result: ToolResult,
): Promise<ToolCompletedEventPayload> {
  const { input, attemptId } = run;

  const fenced = await new RunsRepository(tx).updateForAttempt(
    input.runId,
    input.userId,
    attemptId,
    { activeAttemptId: attemptId },
  );

  if (
    !fenced ||
    fenced.cancelRequestedAt !== null ||
    !(await new ChatsRepository(tx).lock(input.chatId, input.userId))
  ) {
    return { ...payload, consumedJobNoticeIds: [] };
  }

  const settledJobIds = await reportedSettledJobIds(tx, input, result);

  const consumedJobNoticeIds = await new ChatDeliveriesRepository(
    tx,
  ).consumeJobNotices({
    chatId: input.chatId,
    ownerUserId: input.userId,
    runId: input.runId,
    jobIds: settledJobIds,
  });

  return { ...payload, consumedJobNoticeIds };
}

/** The completion event of one call, as the durable log records it. */
function completedPayload(settled: {
  readonly call: ToolCallRecord;
  readonly result: ToolResult;
  readonly open: OpenToolCall | undefined;
  readonly retained: RetainedSettlement;
  readonly interrupted: boolean;
}): ToolCompletedEventPayload {
  const { call, result, open, retained, interrupted } = settled;
  const { permission, derivedDecisions } = open ?? {};

  const payload: ToolCompletedEventPayload = {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    status: result.status,
    output: result,
    ...(retained.record !== undefined && {
      retainedMedia: retained.record,
    }),
    // Model-only, so a reply rebuilt from the log carries it too (D3/A8).
    ...(open?.sdkRefusal !== undefined && {
      sdkRefusal: open.sdkRefusal,
    }),
    ...(interrupted && { interrupted: true as const }),
  };

  if (permission !== undefined) payload.permission = permission;

  if (derivedDecisions?.length) {
    payload.derivedDecisions = derivedDecisions;
  }

  if (open?.origin !== undefined) payload.origin = open.origin;

  return payload;
}

/**
 * The tool bookkeeping of one attempt: which calls are open, which settled,
 * and the one place each call's durable events and stored part are written.
 * One instance per attempt, never shared across attempts: a paused worker whose
 * attempt another worker has claimed keeps writing to its own maps only.
 */
export class ToolLifecycle {
  /** The `wait` call's declaration, once the attempt's tool set holds it. */
  deferredWaitDeclaration: ModelToolDeclaration | undefined;
  readonly deferredWaitCalls: Array<Promise<PromiseSettledResult<void>>> = [];
  /** The `bash` and MCP calls that started and that the interrupt stopped. */
  readonly stoppedCalls: Array<StoppedCall> = [];
  /** `native.result` writes of MCP calls whose attempt committed mid-interrupt. */
  readonly lateMcpWrites: Array<Promise<void>> = [];

  readonly #deps: ToolLifecycleDeps;
  readonly #open = new Map<string, OpenToolCall>();
  // The opaque provider metadata each call's stream part carried (design A7),
  // keyed by its id. A SEPARATE map from `#open`: the consumer reports the
  // metadata before the SDK executes the call, i.e. before `reserveRequest` and
  // admission, so the entry exists first and the request records what it
  // holds. The call's settlement consumes it.
  readonly #metadata = new Map<string, ProviderMetadata>();
  // Ids whose outcome has already been durably recorded. At-most-once per
  // call across BOTH the event log and the persisted part: the collector has
  // its own guard, but without this one enqueueEvent fires a second
  // tool.completed for a call the collector correctly ignored.
  readonly #settled = new Set<string>();
  #retainedBytesUsed: number;
  #segment: AbortController | undefined;
  #segmentYield: AbortSignal | undefined;
  #interruptSettlement: Promise<void> | undefined;

  constructor(deps: ToolLifecycleDeps) {
    this.#deps = deps;
    this.#retainedBytesUsed = deps.retainedBytesUsed;
  }

  /** The controller of the model call in flight (run-steering D7). */
  get segment(): AbortController | undefined {
    return this.#segment;
  }

  /** The yield signal of the same model call (background-jobs D13). */
  get segmentYield(): AbortSignal | undefined {
    return this.#segmentYield;
  }

  get interruptSettlement(): Promise<void> | undefined {
    return this.#interruptSettlement;
  }

  /** The interrupt settles the open calls once; later callers share it. */
  settleInterruptionOnce(settle: () => Promise<void>): Promise<void> {
    return (this.#interruptSettlement ??= settle());
  }

  /** A model call starts: its controller and yield replace the last call's. */
  beginSegment(segment: AbortController, yieldSignal: AbortSignal): void {
    this.#segment = segment;
    this.#segmentYield = yieldSignal;
    this.#interruptSettlement = undefined;
    this.stoppedCalls.length = 0;
  }

  openCall(toolCallId: string): OpenToolCall | undefined {
    return this.#open.get(toolCallId);
  }

  /** The open calls in request order; settling one while visiting it is safe. */
  openCalls(): IterableIterator<[string, OpenToolCall]> {
    return this.#open.entries();
  }

  get openCount(): number {
    return this.#open.size;
  }

  openList(): Array<OpenToolCall> {
    return [...this.#open.values()];
  }

  isSettled(toolCallId: string): boolean {
    return this.#settled.has(toolCallId);
  }

  /** Held before the call can execute or be refused (design A7). */
  holdProviderMetadata(toolCallId: string, metadata: ProviderMetadata): void {
    this.#metadata.set(toolCallId, metadata);
  }

  /**
   * Reserve the persisted part and the open-call entry at request time (before
   * admission), so part order stays correct even if the call is later
   * rejected and settled by the completion path.
   * System-origin calls (skill activation) are recorded durably but are NOT
   * assistant activity: they take no collector slot, so no tool part is
   * persisted and no fabricated call enters the transcript the UI replays.
   * The origin rides on the payload, so recovery on another worker reaches
   * the same conclusion.
   */
  reserveRequest(
    { toolCallId, toolName, input: toolInput }: ToolCallRecord,
    { origin, sdkRefusal, intent }: ReserveOptions = {},
  ): void {
    const { state, stepOffset } = this.#deps;

    this.#open.set(toolCallId, {
      toolName,
      toolInput,
      ...(intent !== undefined && { intent }),
      step: stepOffset + state.currentStepNumber,
      ...(origin !== undefined && { origin }),
      ...(sdkRefusal !== undefined && { sdkRefusal }),
    });

    if (origin === undefined) state.collector.toolRequested(toolCallId);
  }

  /**
   * Emit `tool.requested` with the trusted decision once admission resolves.
   * Its durable write is awaited before `tool.started`, so a rejection never
   * produces a false start and an allowed call cannot dispatch first.
   */
  emitRequested(
    { toolCallId, toolName, input: toolInput }: ToolCallRecord,
    permission: PermissionDecision | undefined,
    origin?: ToolActivityOrigin,
  ): void {
    const payload: ToolRequestedEventPayload = {
      toolCallId,
      toolName,
      input: toolInput,
      ...(this.#open.get(toolCallId)?.intent !== undefined && {
        intent: this.#open.get(toolCallId)?.intent,
      }),
      // The step the call was requested in, stamped by `onStepStart` in the
      // SDK's own numbering (it restarts at 0 in every request). A call
      // outside any step (the step cap's forced answer) keeps the last one.
      // The stored part carries the reply-wide number instead (design D5).
      stepNumber: this.#deps.state.currentStepNumber,
    };

    if (permission !== undefined) payload.permission = permission;

    if (origin !== undefined) payload.origin = origin;
    const providerMetadata = this.#metadata.get(toolCallId);

    if (providerMetadata !== undefined) {
      payload.providerMetadata = providerMetadata;
    }

    this.#deps.enqueueEvent('tool.requested', payload);
    const open = this.#open.get(toolCallId);

    if (open !== undefined) open.requested = true;
  }

  /**
   * A refused call is recorded without 'tool.started': it never genuinely ran
   * (a refusal is distinguished downstream by requested+completed with no
   * started in between). No permission decision: an unavailable or invalid
   * call is not a permission rejection.
   */
  recordRefusedCall(
    call: ToolCallRecord,
    result: ToolResult,
    options: ReserveOptions,
  ): void {
    this.reserveRequest(call, options);
    this.emitRequested(call, undefined);
    this.recordCompleted(call, result);
  }

  /**
   * A derived-locator decision (a hop, probe candidate, adapter target, or
   * refused address) reaches run execution through the tool context while
   * the executor runs — after `tool.requested` is already durable — so it
   * is collected on the open call and recorded at settlement. A call that
   * never settles loses its records with its result. Address and adapter
   * refusals have their own bounds and cannot displace hop or probe records.
   */
  recordDerivedDecision(toolCallId: string, decision: DerivedDecision): void {
    const open = this.#open.get(toolCallId);

    if (open === undefined) return;
    const decisions = (open.derivedDecisions ??= []);
    appendDerivedDecision(decisions, decision);
  }

  /**
   * The admission outcome every tool call commits — the model's own calls
   * and the system-origin instruction reads alike: record the trusted
   * decision on the open call, emit `tool.requested`, emit `tool.started`
   * only for an allowed call and only after the request is durable, and
   * surface a failed durable write to the caller.
   */
  async admit(
    call: ToolCallRecord,
    decision: PermissionDecision,
    classification: ToolClassification,
    origin?: ToolActivityOrigin,
  ): Promise<void> {
    const { toolCallId, toolName } = call;
    const { state, enqueueEvent } = this.#deps;
    const open = this.#open.get(toolCallId);
    const started = decision.decision === 'allow';

    if (open !== undefined) {
      open.permission = decision;

      // Only a started call has a classification; its part records the tool
      // that ran it, and a rejected call's part records `null`.
      if (started) open.classification = classification;
    }

    // The record keeps the input the model submitted, `i` included.
    this.emitRequested(
      { toolCallId, toolName, input: open?.toolInput ?? call.input },
      decision,
      origin,
    );

    if (started) {
      enqueueEvent('tool.started', { toolCallId, toolName, classification });
    }

    await state.deltaWrites;

    if (state.progressWriteFailed) {
      throw new Error('Tool activity could not be recorded.');
    }
  }

  #settleRetained(
    { toolCallId, toolName }: ToolCallRecord,
    open: OpenToolCall | undefined,
    result: ToolResult,
  ): RetainedSettlement {
    const { retainedMedia } = this.#deps;

    // A model `read` of an unstored file keeps its bytes on the result's
    // part and event; the bound is decided here, once, before either is
    // written, so the live step, the event, the stored part, and a rebuilt
    // reply all agree (D5). A call that records no bytes names no marker:
    // its entry (a failed read, a dropped import, an instruction read) would
    // only hold base64 for the rest of the attempt.
    const retained = settleRetainedMedia({
      retainedMedia,
      toolCallId,
      toolName,
      origin: open?.origin,
      status: result.status,
      used: this.#retainedBytesUsed,
    });

    this.#retainedBytesUsed = retained.used;

    if (retained.record === undefined) {
      retainedMedia.delete(toolCallId);
    }

    return retained;
  }

  recordCompleted(
    call: ToolCallRecord,
    result: ToolResult,
    interrupted = false,
  ): void {
    const { toolCallId, toolName } = call;
    const { state, input, attemptId } = this.#deps;

    if (this.#settled.has(toolCallId)) {
      return;
    }

    this.#settled.add(toolCallId);
    state.step.recordToolCompleted();
    const open = this.#open.get(toolCallId);
    // Stored once, on the call (design A7): the request event already
    // carries it, and every settlement path copies it from here.
    const providerMetadata = this.#metadata.get(toolCallId);
    this.#metadata.delete(toolCallId);
    this.#open.delete(toolCallId);

    const retained = this.#settleRetained(call, open, result);

    const payload = completedPayload({
      call,
      result,
      open,
      retained,
      interrupted,
    });

    this.#deps.enqueueEvent(
      'tool.completed',
      payload,
      toolName === 'stop' && result.status === 'success'
        ? (tx) =>
            consumeStopJobNotices(tx, { input, attemptId }, payload, result)
        : undefined,
    );

    // A system-origin call is durable audit, not assistant activity.
    if (open?.origin !== undefined) return;
    this.#recordPart(
      call,
      { result, open, providerMetadata, interrupted },
      retained,
    );
  }

  #recordPart(
    { toolCallId, toolName, input: toolInput }: ToolCallRecord,
    settled: {
      readonly result: ToolResult;
      readonly open: OpenToolCall | undefined;
      readonly providerMetadata: ProviderMetadata | undefined;
      readonly interrupted: boolean;
    },
    retained: RetainedSettlement,
  ): void {
    const { state, stepOffset } = this.#deps;
    const { result, open, providerMetadata, interrupted } = settled;
    const { permission, derivedDecisions, intent } = open ?? {};

    state.collector.tool(
      toolActivityPart({
        toolCallId,
        toolName,
        input: toolInput,
        intent,
        result,
        step: open?.step ?? stepOffset + state.currentStepNumber,
        sdkRefusal: open?.sdkRefusal,
        providerMetadata,
        permission,
        derivedDecisions,
        classification: open?.classification ?? null,
        retainedMedia: retained.record,
        interrupted,
      }),
    );
  }

  async completePendingWait(
    request: WaitRequest,
    cause: 'settled' | 'interrupted' | 'timeout',
  ): Promise<void> {
    const { state, input, attemptId, stepOffset, tenantDb } = this.#deps;
    const open = this.#open.get(request.toolCallId);

    const result = await retryRunTransaction(() =>
      tenantDb.runAs(input.userId, async (tx) => {
        if (!(await new ChatsRepository(tx).lock(input.chatId, input.userId)))
          throw new RunNotRunnableError(input.runId);

        const run = await new RunsRepository(tx).findById(
          input.runId,
          input.userId,
        );

        if (run?.activeAttemptId !== attemptId)
          throw new RunNotRunnableError(input.runId);

        return completeWaitInTransaction(tx, run, request, cause);
      }),
    );

    this.#settled.add(request.toolCallId);
    this.#open.delete(request.toolCallId);
    const providerMetadata = this.#metadata.get(request.toolCallId);
    this.#metadata.delete(request.toolCallId);
    state.collector.tool(
      toolActivityPart({
        toolCallId: request.toolCallId,
        toolName: 'wait',
        input: open?.toolInput ?? request.toolInput,
        intent: open?.intent,
        result,
        step: open?.step ?? stepOffset + state.currentStepNumber,
        providerMetadata,
        permission: open?.permission,
        classification: 'read_only',
      }),
    );
  }
}
