import { supersededWindow } from '../superseded-output';
import { keptPartEvents } from './kept-parts-events';
import { toolTerminationMessage } from '../execution/tool-settlement';
import { isRecord, isString } from '@workspace/runtime-safety';
import {
  payloadField,
  payloadNumber,
  payloadString,
  type RunEventLike,
  type UiChunk,
} from '../run-event-chunks';
import { isSystemOriginPayload } from '../run-events/tool-activity-origin';
import {
  StreamPartTracker,
  type StreamPartKind,
} from './run-stream-part-tracker';

/**
 * Stateful implementation of `RunEventTranslator`. A class rather than a
 * closure factory so each event-type handler is its own method — a real
 * responsibility boundary the closure form couldn't express without either
 * one giant switch or threading every field through free functions.
 */
export class RunEventTranslatorImpl {
  private startedStream = false;
  private isFinished = false;
  // Each contiguous run of text/reasoning is its own UI part (text-1, text-2, …
  // / reasoning-1, …), so a tool part can sit between them. text and reasoning
  // are mutually exclusive: opening one closes the other, so parts never
  // interleave, and either can re-open (e.g. a reasoning model that thinks,
  // answers, then thinks again). The tracker owns the identities, the adapter
  // ids that decide their boundaries, and each part's opening sequence (D3/D8).
  private readonly parts = new StreamPartTracker();
  // Tool calls whose result has not arrived. A terminal run event must settle
  // these: `tool-input-available` renders as "running", so finishing without
  // closing them leaves the UI spinning on a call that will never complete.
  private readonly openToolCallIds = new Set<string>();

  constructor(private readonly messageId: string) {}

  finished(): boolean {
    return this.isFinished;
  }

  prelude(): Array<UiChunk> {
    if (this.startedStream) {
      return [];
    }

    this.startedStream = true;

    return [{ type: 'start', messageId: this.messageId }];
  }

  private closePart(kind: StreamPartKind): Array<UiChunk> {
    const id = this.parts.close(kind);

    return id === undefined ? [] : [{ type: `${kind}-end`, id }];
  }

  private closeModelParts(): Array<UiChunk> {
    return this.parts.open('text') === undefined
      ? this.closePart('reasoning')
      : this.closePart('text');
  }

  private settleOpenTools(reason: string): Array<UiChunk> {
    const chunks: Array<UiChunk> = [];

    for (const toolCallId of this.openToolCallIds) {
      chunks.push({
        type: 'tool-output-error',
        toolCallId,
        errorText: reason,
        providerMetadata: { llame: { cancelled: true } },
        dynamic: true,
      });
    }

    this.openToolCallIds.clear();

    return chunks;
  }

  translate(event: RunEventLike): Array<UiChunk> {
    switch (event.eventType) {
      case 'model.superseded':
        return this.onModelSuperseded(event);
      case 'model.delta':
        return this.onModelDelta(event);
      case 'reasoning.delta':
        return this.onReasoningDelta(event);
      case 'model.retrying':
        return this.onModelRetrying(event);
      case 'model.completed':
        return this.onModelCompleted(event);
      case 'tool.requested':
        return this.onToolRequested(event);
      // 'tool.started' has no UI representation of its own — the
      // 'tool-input-available' chunk already put the part in the "running"
      // state (tool-call-part.tsx's toolActivityStatus maps input-available
      // -> "running"); a distinct started event exists for the durable
      // request/started/completed trace, not for the live stream.
      case 'tool.started':
        return [];
      case 'tool.completed':
        return this.onToolCompleted(event);
      // The Run's committed Project selection (project-discovery) is private,
      // owner-only control metadata, not model output: the Project snapshot
      // item is the only thing the model ever sees, while only the owner's
      // authenticated raw run-event stream may carry the payload. This
      // assistant stream therefore gets no chunk of its own, and the event
      // must neither open a part nor close one that the real events around it
      // own.
      case 'run.project_bound':
        return [];
      case 'run.step_cap_reached':
        return this.onStepCapReached(event);
      case 'run.compaction_failed':
        return this.onCompactionNote('data-compaction-failed');
      case 'run.compaction_disabled':
        return this.onCompactionNote('data-compaction-disabled');
      case 'run.continued':
        return this.onRunContinued(event);
      case 'run.completed':
      case 'run.cancelled':
        return this.onRunTerminated(event);
      case 'run.delivered':
        return this.onRunDelivered(event);
      case 'run.expired':
      case 'run.failed':
        return this.onRunFailed(event);
      // Lifecycle bookkeeping with no UI representation.
      default:
        return [];
    }
  }

  private onModelRetrying(event: RunEventLike): Array<UiChunk> {
    const code = payloadString(event.payload, 'code');
    const retry = payloadNumber(event.payload, 'retry');
    const delayMs = payloadNumber(event.payload, 'delayMs');

    if (
      code === undefined ||
      retry === undefined ||
      !Number.isInteger(retry) ||
      retry < 1 ||
      retry > 10 ||
      delayMs === undefined ||
      !Number.isFinite(delayMs) ||
      delayMs < 0
    )
      return [];

    return [
      ...this.prelude(),
      ...this.closeModelParts(),
      { type: 'data-model-retrying', data: { code, retry, delayMs } },
    ];
  }

  /**
   * The kept parts of a Continue Run (turn-actions D5), replayed through the
   * same handlers and counters every other chunk uses: the parts are decoded
   * into the events that produced them, so the kept text, reasoning, and tool
   * chunks cannot drift from the live ones. A kept item has no chunk of its
   * own — the client sees it when it adopts the finalized history.
   */
  private onRunContinued(event: RunEventLike): Array<UiChunk> {
    const parts = payloadField(event.payload, 'parts');

    if (!Array.isArray(parts)) return [];
    const chunks = this.prelude();

    for (const kept of keptPartEvents(parts)) {
      chunks.push(...this.translate(kept));
    }

    return chunks;
  }

  private onModelDelta(event: RunEventLike): Array<UiChunk> {
    const text = payloadString(event.payload, 'text') ?? '';

    if (text.length === 0) {
      return [];
    }

    const partId = payloadString(event.payload, 'partId');
    const chunks = [...this.prelude(), ...this.closePart('reasoning')];
    // A tool-call part ends the open text part, and the Run names the text it
    // keeps streaming after it apart from the text before it — so this part
    // starts at its own sequence and a cut can remove it (D3).
    let openTextId = this.parts.open('text');

    if (openTextId === undefined || !this.parts.continues('text', partId)) {
      chunks.push(...this.closePart('text'));
      openTextId = this.parts.begin('text', partId, event.sequence);
      chunks.push({ type: 'text-start', id: openTextId });
    }

    this.parts.adopt('text', partId);
    chunks.push({ type: 'text-delta', id: openTextId, delta: text });

    return chunks;
  }

  private onReasoningDelta(event: RunEventLike): Array<UiChunk> {
    const text = payloadString(event.payload, 'text') ?? '';

    if (text.length === 0) {
      // Also drops the metadata-only event a reasoning part's END produces:
      // the opaque provider metadata it carries is provider plumbing for a
      // later request for this Chat, never part of the UI chunk protocol
      // (the browser must not receive it), and it moves no boundary.
      return [];
    }

    const partId = payloadString(event.payload, 'partId');
    const chunks = [...this.prelude(), ...this.closePart('text')];
    // Design D8: a new part starts when none is open, or when two defined
    // adapter ids differ. An intervening text/tool/notice part already closed
    // the open reasoning part, so this opens a fresh one from the closed state.
    let openReasoningId = this.parts.open('reasoning');

    if (
      openReasoningId === undefined ||
      !this.parts.continues('reasoning', partId)
    ) {
      chunks.push(...this.closePart('reasoning'));
      openReasoningId = this.parts.begin('reasoning', partId, event.sequence);
      chunks.push({ type: 'reasoning-start', id: openReasoningId });
    }

    this.parts.adopt('reasoning', partId);

    chunks.push({
      type: 'reasoning-delta',
      id: openReasoningId,
      delta: text,
    });

    return chunks;
  }

  private onModelSuperseded(event: RunEventLike): Array<UiChunk> {
    const window = supersededWindow(event);

    if (window === undefined) return [];
    const partIds = this.parts.takeWindow(window.from, window.to);
    const chunks = [...this.prelude(), ...this.closeModelParts()];

    if (partIds.length)
      chunks.push({ type: 'data-superseded', data: { partIds } });

    return chunks;
  }

  private onModelCompleted(event: RunEventLike): Array<UiChunk> {
    // The step's response is done: nothing it streamed can be superseded by a
    // later window, so its part starts are pruned here (design D3 windows stay
    // inside one step). A failed send's terminal write appends its
    // `model.superseded` before this event, so the cut's parts are still tracked.
    this.parts.clear();
    // Surface per-turn usage as message metadata after closing the open part.
    const telemetry = payloadField(event.payload, 'telemetry');

    if (telemetry === undefined) {
      // Legacy event predating telemetry — nothing to surface.
      return [];
    }

    // Close whichever part (text or reasoning) is open first so metadata
    // lands after the answer; run.completed's own close becomes a no-op.
    const chunks = [...this.prelude(), ...this.closeModelParts()];

    chunks.push({
      type: 'message-metadata',
      messageMetadata: { usage: telemetry },
    });

    return chunks;
  }

  private onToolRequested(event: RunEventLike): Array<UiChunk> {
    // Skill activation is Stead's own read, not a call the model made, so it
    // has no tool part in the UI. Skipped here for the same reason it is
    // skipped in the durable reconstruction: one convention, both paths.
    if (isSystemOriginPayload(event.payload)) return [];
    const toolCallId = payloadString(event.payload, 'toolCallId');
    const toolName = payloadString(event.payload, 'toolName');

    if (!toolCallId || !toolName) {
      return [];
    }

    const input = payloadField(event.payload, 'input');
    this.openToolCallIds.add(toolCallId);

    // Close whichever part (text or reasoning) is open first, same as
    // model.completed/the terminal events — a tool call is a structurally
    // distinct part, so neither should stay open across it.
    return [
      ...this.prelude(),
      ...this.closeModelParts(),
      {
        type: 'tool-input-available',
        toolCallId,
        toolName,
        input,
        ...(payloadString(event.payload, 'intent') !== undefined && {
          intent: payloadString(event.payload, 'intent'),
        }),
        dynamic: true,
      },
    ];
  }

  private onToolCompleted(event: RunEventLike): Array<UiChunk> {
    // Matches `onToolRequested`: no request chunk was emitted, so a completion
    // chunk would be an orphan the client cannot attach to anything.
    if (isSystemOriginPayload(event.payload)) return [];
    const toolCallId = payloadString(event.payload, 'toolCallId');

    // At-most-once: if this call was already settled (by termination or a
    // prior event), a late completion must not emit a second outcome.
    // openToolCallIds tracks open calls; absence means already settled.
    if (!toolCallId || !this.openToolCallIds.delete(toolCallId)) {
      return [];
    }

    const status = payloadString(event.payload, 'status');
    const output = payloadField(event.payload, 'output');

    // An owner interrupt settled the call: live and reload carry one marker.
    const interrupted =
      isRecord(event.payload) && event.payload['interrupted'] === true;

    if (status !== 'error') {
      // Deliberately keeps this step's part starts tracked: the failed send's
      // cut can open before this call and close after it (design D3).
      return [
        ...this.prelude(),
        { type: 'tool-output-available', toolCallId, output, dynamic: true },
      ];
    }

    const isCancelled = isRecord(output) && output.type === 'cancelled';

    const errorText =
      isRecord(output) && isString(output.message)
        ? output.message
        : 'The tool failed.';

    return [
      ...this.prelude(),
      {
        type: 'tool-output-error',
        toolCallId,
        errorText,
        ...((isCancelled || interrupted) && {
          providerMetadata: {
            llame: {
              ...(isCancelled && { cancelled: true as const }),
              ...(interrupted && { interrupted: true as const }),
            },
          },
        }),
        dynamic: true,
      },
    ];
  }

  private onCompactionNote(
    type: 'data-compaction-failed' | 'data-compaction-disabled',
  ): Array<UiChunk> {
    return [...this.prelude(), ...this.closeModelParts(), { type, data: {} }];
  }

  private onStepCapReached(event: RunEventLike): Array<UiChunk> {
    const stepsUsed = payloadNumber(event.payload, 'stepsUsed');
    const maxSteps = payloadNumber(event.payload, 'maxSteps');

    if (stepsUsed === undefined || maxSteps === undefined) {
      return [];
    }

    // Close whichever part is open, same as a tool call — the cap
    // notice is a structurally distinct part.
    return [
      ...this.prelude(),
      ...this.closeModelParts(),
      {
        type: 'data-cap-notice',
        data: { stepsUsed, maxSteps },
      },
    ];
  }

  private onRunTerminated(event: RunEventLike): Array<UiChunk> {
    this.isFinished = true;

    return [
      ...this.prelude(),
      ...this.closeModelParts(),
      ...this.settleOpenTools(
        toolTerminationMessage(
          event.eventType === 'run.cancelled' ? 'cancelled' : 'failed',
        ),
      ),
      {
        type: 'finish',
        finishReason: 'stop',
        ...(event.eventType === 'run.cancelled' && {
          cancelled: true as const,
        }),
      },
    ];
  }

  /**
   * A delivery ends the stream of the current segment (run-steering D9): the
   * client adopts history at this part and resumes for the next segment, since
   * one UI message streams once.
   */
  private onRunDelivered(event: RunEventLike): Array<UiChunk> {
    const messageId = payloadString(event.payload, 'messageId');

    if (messageId === undefined) return [];
    this.isFinished = true;

    return [
      ...this.prelude(),
      ...this.closeModelParts(),
      { type: 'data-run-delivered', data: { messageId } },
      { type: 'finish', finishReason: 'stop' },
    ];
  }

  private onRunFailed(event: RunEventLike): Array<UiChunk> {
    this.isFinished = true;
    const message = payloadString(event.payload, 'message') ?? 'Run failed.';

    const chunks = [
      ...this.prelude(),
      ...this.closeModelParts(),
      ...this.settleOpenTools(
        toolTerminationMessage(
          event.eventType === 'run.expired' ? 'expired' : 'failed',
        ),
      ),
    ];

    chunks.push({ type: 'error', errorText: message });

    return chunks;
  }
}
