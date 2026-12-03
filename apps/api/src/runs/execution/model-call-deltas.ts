import type { ProviderMetadata } from 'ai';
import type { DeltaBuffer } from '../delta-buffer';
import type { AttemptState } from './attempt-state';

/** What a model call's text and reasoning deliveries share with the attempt. */
export interface DeltaStreamDeps {
  readonly deltas: DeltaBuffer;
  readonly reasoningDeltas: DeltaBuffer;
  readonly persistDelta: (text: string | null) => void;
  readonly persistReasoning: (text: string | null) => void;
  readonly noteOutputDelta: (text: string) => void;
  readonly stepOffset: number;
}

export interface TextDeltaDeps extends DeltaStreamDeps {
  readonly persistTextMetadata: (
    partId: string | undefined,
    providerMetadata: ProviderMetadata,
  ) => void;
}

export interface ReasoningDeltaDeps extends DeltaStreamDeps {
  readonly persistReasoningMetadata: (
    partId: string | undefined,
    providerMetadata: ProviderMetadata,
  ) => void;
}

/** One delivery of a part's text, or of the metadata its start or end carries. */
export interface PartDelivery {
  readonly text: string;
  readonly partId: string | undefined;
  readonly providerMetadata: ProviderMetadata | undefined;
}

// A metadata-only delivery: a text part's start or end carries the
// adapter's opaque metadata but no text of its own (design A7).
// Drain both buffers first so the durable log keeps every earlier
// part — another step's text included — before this one, then record
// the metadata under the id it names. An empty text delivery never
// starts a stored part.
function deliverTextMetadata(
  state: AttemptState,
  deps: TextDeltaDeps,
  { partId, providerMetadata }: PartDelivery,
): void {
  const {
    deltas,
    reasoningDeltas,
    persistDelta,
    persistReasoning,
    stepOffset,
    persistTextMetadata,
  } = deps;

  if (providerMetadata === undefined) return;
  persistReasoning(reasoningDeltas.flush());
  persistDelta(deltas.flush());

  // Only a delivery that binds to a stored part is durable: an id
  // that has produced no text yet holds its metadata in the
  // collector, and a part that never produces text keeps none (A7).
  const bound = state.collector.text(
    '',
    partId,
    providerMetadata,
    stepOffset + state.currentStepNumber,
  );

  if (bound !== undefined) persistTextMetadata(partId, bound);
}

/** The `onTextDelta` of one model call. */
export function streamTextDelta(
  state: AttemptState,
  deps: TextDeltaDeps,
  delivery: PartDelivery,
): void {
  const { text, partId, providerMetadata } = delivery;

  const {
    deltas,
    reasoningDeltas,
    persistDelta,
    persistReasoning,
    noteOutputDelta,
    stepOffset,
    persistTextMetadata,
  } = deps;

  if (text.length === 0) {
    deliverTextMetadata(state, deps, delivery);

    return;
  }

  noteOutputDelta(text);
  state.appendStreamedText(text);

  const bound = state.collector.text(
    text,
    partId,
    providerMetadata,
    stepOffset + state.currentStepNumber,
  );

  // Time-injected push: age-based flushes (#50 live-channel
  // granularity) stay pure inside the buffer.
  // Cross-flush on a modality switch: reasoning and text stream one at
  // a time, so when text starts, drain any still-buffered reasoning
  // FIRST (and vice versa in onReasoningDelta) — else a sub-threshold
  // reasoning tail would flush only at onFinish, landing AFTER the
  // text in the log. A no-op once the other buffer is empty, so it's
  // cheap on the steady-state stream.
  persistReasoning(reasoningDeltas.flush());
  // Text intervened: the next reasoning delta opens a new part, so the
  // id it carries is not the one the drained buffer belonged to.
  state.cursors.clearReasoningPart();

  // Drain before adopting a new id so a buffered event never spans
  // two adapter parts (the collector splits on the same transition).
  // A call ended the open part, so the wire's own unchanged id names
  // a new part and the events carry one of their own (D3).
  if (state.cursors.startsTextPart(partId)) {
    persistDelta(deltas.flush());
    state.cursors.adoptTextPart(partId);
  }

  persistDelta(deltas.push(text, Date.now()));

  // A start's held metadata binds with this text, and its part must
  // be durable first.
  if (bound !== undefined) {
    persistDelta(deltas.flush());
    persistTextMetadata(partId, bound);
  }
}

// A metadata-only delivery: a reasoning part's start/end carries the
// opaque provider metadata but no delta of its own (design D15/D18).
// Drain the buffer first so the durable log keeps the part's text
// before its metadata, then record the metadata under the id the
// adapter named — which can differ from the open part's id when one
// reasoning item has several summaries.
function deliverReasoningMetadata(
  state: AttemptState,
  deps: ReasoningDeltaDeps,
  partId: string | undefined,
  providerMetadata: ProviderMetadata,
): void {
  const {
    deltas,
    reasoningDeltas,
    persistDelta,
    persistReasoning,
    stepOffset,
    persistReasoningMetadata,
  } = deps;

  // D18: when this delivery starts a part no collected part carries
  // (a signed block whose text the provider withheld, a reasoning
  // item whose summary is empty), any text buffered before it must
  // land first — else the durable replay would place the empty part
  // ahead of text the live collector already recorded in order.
  if (state.collector.startsReasoningPart(partId, providerMetadata)) {
    persistDelta(deltas.flush());
  }

  persistReasoning(reasoningDeltas.flush());
  persistReasoningMetadata(partId, providerMetadata);
  state.collector.reasoning(
    '',
    partId,
    providerMetadata,
    stepOffset + state.currentStepNumber,
  );
}

/** The `onReasoningDelta` of one model call. */
export function streamReasoningDelta(
  state: AttemptState,
  deps: ReasoningDeltaDeps,
  delivery: PartDelivery,
): void {
  const { text, partId, providerMetadata } = delivery;

  const {
    deltas,
    reasoningDeltas,
    persistDelta,
    persistReasoning,
    noteOutputDelta,
    stepOffset,
  } = deps;

  // Reasoning text is streamed output too: it stamps the first delta and
  // counts, exactly as answer text does (#155). The metadata-only
  // deliveries below carry no text and do not.
  noteOutputDelta(text);

  if (text.length === 0 && providerMetadata !== undefined) {
    deliverReasoningMetadata(state, deps, partId, providerMetadata);

    return;
  }

  // Drain before adopting a new id so a buffered event never spans
  // two adapter parts (the collector splits on the same transition).
  if (state.cursors.startsReasoningPart(partId)) {
    persistReasoning(reasoningDeltas.flush());
    state.cursors.adoptReasoningPart(partId);
  }

  // A text-bearing delivery is recorded as text alone. The opaque
  // metadata a wire may also attach to a delta (Responses repeats the
  // item id on every summary delta) is not the delivery a later
  // request replays from: the part's own metadata delivery carries it
  // in full under the same id — the Responses item's end (id, plus the
  // encrypted content on the item's last part), the Messages withheld
  // block's empty signature delta or redacted start — so binding it
  // here would only duplicate plumbing, and buffering stays coalesced
  // exactly as the live collector's part does.
  state.collector.reasoning(
    text,
    partId,
    undefined,
    stepOffset + state.currentStepNumber,
  );
  persistDelta(deltas.flush());
  // Reasoning intervened: the next text delta opens a new part, so
  // the id it carries is not the one the drained buffer belonged to.
  state.cursors.clearTextPart();
  persistReasoning(reasoningDeltas.push(text, Date.now()));
}
