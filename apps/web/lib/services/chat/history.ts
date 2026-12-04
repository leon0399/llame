import type { UIMessage } from "ai";

import type {
  ChatLatestRunResponse,
  ChatMessagesResponse as GeneratedChatMessagesResponse,
  CheckpointStatsResponse,
} from "../../api/generated/models";
import {
  isContextItemPart,
  isNonNullObject,
  isNumber,
  isUuid,
} from "./context-item-envelope";
import {
  isInstructionsPart,
  isInterruptedNoticePart,
  isModelSwitchPart,
  isPromptImportsPart,
  isRegenerateNoticePart,
  type InstructionsPart,
  type InterruptedNoticePart,
  type ModelSwitchPart,
  type PromptImportsPart,
  type RegenerateNoticePart,
} from "./context-parts";
import { isJobNoticePart, type JobNoticePart } from "./job-notice";
import {
  isCompactionContinuePart,
  type CompactionContinuePart,
} from "./compaction-continue";

export type ChatMessageResponse = {
  id: string;
  chatId: string;
  seq: number;
  role: UIMessage["role"] | "tool" | "checkpoint";
  senderUserId: string | null;
  host: boolean;
  parts: UIMessage["parts"];
  attachments: Array<unknown>;
  usage: unknown;
  inReplyTo: string | null;
  createdAt: string;
  absorbedThroughSeq?: number;
  absorbedMessageCount?: number;
  summary?: string;
  /** The owner's `/compact` focus of a checkpoint row; null without one. */
  focus?: string | null;
  stats?: CheckpointStatsResponse;
};

/**
 * The checkpoint row fields the transcript boundary reads. The API sends all
 * of them on every checkpoint row; `absorbedThroughSeq` places the boundary.
 */
export type Compaction = Required<
  Pick<
    ChatMessageResponse,
    "absorbedThroughSeq" | "absorbedMessageCount" | "summary" | "stats"
  >
> &
  Pick<ChatMessageResponse, "createdAt" | "focus">;

export type ChatMessagesResponse = {
  messages: Array<ChatMessageResponse>;
  compaction: Compaction | null;
  /**
   * The Chat's newest Run as the same read reports it (turn-actions D12): the
   * Run the latest turn's actions judge, or null for a Chat with no Run.
   */
  latestRun: ChatLatestRunResponse | null;
};

function isCompaction(
  message: ChatMessageResponse,
): message is ChatMessageResponse & Compaction {
  return (
    message.role === "checkpoint" &&
    message.absorbedThroughSeq !== undefined &&
    message.absorbedMessageCount !== undefined &&
    message.summary !== undefined &&
    message.stats !== undefined
  );
}

/** Adapt the generated unknown-part wire contract to the AI SDK UI facade. */
export function normalizeChatMessagesResponse(
  response: Pick<GeneratedChatMessagesResponse, "messages" | "latestRun">,
): ChatMessagesResponse {
  const messages: Array<ChatMessageResponse> = response.messages.map(
    (message) => ({
      ...message,
      // SAFETY: the wire contract types `parts` as opaque objects only
      // because OpenAPI cannot express the AI SDK's discriminated part
      // union — this app is the sole producer and consumer of the stored
      // rows, and persists exactly the shapes `UIMessage["parts"]` allows
      // (see AGENTS.md "Preserve stored conversation parts wholesale").
      parts: message.parts as UIMessage["parts"],
    }),
  );

  const compaction = [...messages].reverse().find(isCompaction);

  return {
    compaction: compaction ?? null,
    messages,
    latestRun: response.latestRun,
  };
}

/** The combined shape `ChatPage` renders from — one query, one fetch. */
export type ChatHistory = {
  messages: Array<UIMessage>;
  compaction: Compaction | null;
  latestRun: ChatLatestRunResponse | null;
};

/** Whether this app renders a server context item on that role: the
 *  model-switch marker, prompt-imports disclosure, regenerate, interrupted,
 *  and job notices on user messages, and instructions on either role. */
function isRenderableControlPart(
  role: UIMessage["role"],
  part: unknown,
): part is
  | ModelSwitchPart
  | InstructionsPart
  | PromptImportsPart
  | RegenerateNoticePart
  | InterruptedNoticePart
  | JobNoticePart
  | CompactionContinuePart {
  return role === "user"
    ? isModelSwitchPart(part) ||
        isInstructionsPart(part) ||
        isPromptImportsPart(part) ||
        isRegenerateNoticePart(part) ||
        isInterruptedNoticePart(part) ||
        isJobNoticePart(part) ||
        isCompactionContinuePart(part)
    : isInstructionsPart(part);
}

/**
 * The control parts a server-fetched message is trusted to overlay, each with
 * its stored position: exactly the producers this app renders from stored
 * parts. This includes model-switch and prompt-import disclosures staged on a
 * user message, instructions on user or assistant messages, and regenerate,
 * interrupted, and job notices on user messages. Every other producer stays
 * invisible, and a part no server message vouches for is dropped.
 *
 * Server order is kept for multiple accepted items on one message.
 */
function trustedContextParts(message: {
  role: UIMessage["role"];
  parts: ReadonlyArray<unknown>;
}) {
  // Each part's index is the count of non-context parts before it: the merge
  // drops context parts of every other producer, so they occupy no index.
  const placed: Array<{
    index: number;
    part:
      | ModelSwitchPart
      | InstructionsPart
      | PromptImportsPart
      | RegenerateNoticePart
      | InterruptedNoticePart
      | JobNoticePart
      | CompactionContinuePart;
  }> = [];

  let index = 0;

  for (const part of message.parts) {
    if (!isContextItemPart(part)) {
      index += 1;
    } else if (isRenderableControlPart(message.role, part)) {
      placed.push({ index, part });
    }
  }

  return placed;
}

/** True when `next` is the same part list as `prev` by reference at each
 *  index — enough to prove a merge was a no-op without walking part fields. */
function samePartList(
  prev: UIMessage["parts"],
  next: ReadonlyArray<unknown>,
): boolean {
  if (prev.length !== next.length) return false;

  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }

  return true;
}

/**
 * The chat engine freezes its initial history, while the authoritative message query
 * refreshes after a completed turn. Overlay only server-fetched control parts
 * by message id; client/stream-authored copies are removed unconditionally.
 *
 * Each trusted part goes back where the server stored it, measured in the
 * non-context parts that precede it: the model-switch marker and an
 * accepted-turn instructions item stay at the top of the user turn they
 * introduce, while an in-Run item lands right after the triggering step's
 * last tool part — the position the model actually received it in. Stored
 * indices ascend, and a live turn carrying fewer parts than the server copy
 * clamps the insert to its end.
 */
export function mergeTrustedModelContextParts(
  liveMessages: ReadonlyArray<UIMessage>,
  serverMessages: ReadonlyArray<UIMessage>,
): Array<UIMessage> {
  const trustedByMessageId = new Map(
    serverMessages.map(
      (message) =>
        [
          message.id,
          trustedContextParts({
            role: message.role,
            parts: message.parts,
          }),
        ] as const,
    ),
  );

  return liveMessages.map((message) => {
    // Every context item is server-authored control metadata — one branch
    // covers every producer, including ones this app does not know about —
    // so only the trusted copies looked up by id survive the merge, each
    // re-inserted at the index the server stored it at.
    const visibleParts: Array<unknown> = message.parts.filter(
      (part) => !isContextItemPart(part),
    );

    // Stored indices ascend, so offsetting by the parts already inserted keeps
    // two parts sharing one index in server order; splice clamps a start past
    // the end of a shorter live turn.
    (trustedByMessageId.get(message.id) ?? []).forEach(
      ({ index, part }, placed) => visibleParts.splice(index + placed, 0, part),
    );

    // Streaming re-runs this merge on every token. Reusing the live object
    // when the part list is unchanged keeps idle fat turns (80+ tool rows)
    // referentially stable so memoized rows can skip reconciliation.
    if (samePartList(message.parts, visibleParts)) {
      return message;
    }

    return {
      ...message,
      // SAFETY: `part` is this app's own `data-context` part and
      // `visibleParts` is `message.parts` with every context part filtered
      // out — both are already `UIMessage["parts"]`-shaped content; the cast
      // is only needed because the part's literal-typed `data` doesn't
      // structurally match the SDK's wider generic `data-*` part type.
      parts: visibleParts as UIMessage["parts"],
    };
  });
}

export function runIdFromMessageMetadata(metadata: unknown): string | null {
  if (!isNonNullObject(metadata)) return null;
  // SAFETY: `isNonNullObject` above confirmed `metadata` is a non-null
  // object; `usage` is read here still unvalidated and checked next.
  const usage = (metadata as { usage?: unknown }).usage;

  if (!isNonNullObject(usage)) return null;
  // SAFETY: `isNonNullObject` above confirmed `usage` is a non-null
  // object; `runId` is read here still unvalidated and checked next.
  const runId = (usage as { runId?: unknown }).runId;

  return isUuid(runId) ? runId : null;
}

export function messageRenderKey(
  message: Pick<UIMessage, "id" | "role" | "metadata">,
): string {
  const identity =
    message.role === "assistant"
      ? (runIdFromMessageMetadata(message.metadata) ?? message.id)
      : message.id;

  return `${message.role}:${identity}`;
}

type ChatUiMessageResponse = ChatMessageResponse & {
  role: Extract<UIMessage["role"], "user" | "assistant">;
};

function isChatUiMessageResponse(
  message: ChatMessageResponse,
): message is ChatUiMessageResponse {
  return message.role === "user" || message.role === "assistant";
}

// Decoupled from the full ChatMessagesResponse (just the `messages` field it
// actually needs) so a caller that already unwrapped `.messages` from a
// paginated walk (which discards the response's other fields) can pass the
// plain array straight through without fabricating a checkpoint boundary.
export function toChatUiMessages(response: {
  messages: Array<ChatMessageResponse>;
}): Array<UIMessage> {
  return response.messages.filter(isChatUiMessageResponse).map((message) => {
    // `seq` is unconditional — the compaction boundary needs it to locate
    // where the summarized span ends (AI SDK UIMessage has no seq of its
    // own), and dropping it on a turn with nothing else to carry would
    // mis-place the boundary. `usage` is included only when present: it
    // carries per-turn usage into message metadata so the UI shows it on
    // historical turns exactly as it does live (the run bridge emits the
    // same `{ usage }` shape as a message-metadata chunk at completion).
    const host =
      message.role === "user" && message.senderUserId === null && message.host;

    const metadata = message.usage
      ? { seq: message.seq, host, usage: message.usage }
      : { seq: message.seq, host };

    return {
      id: message.id,
      role: message.role,
      parts: message.parts,
      metadata,
    };
  });
}

/**
 * The `seq` a message carries when it came from durable history
 * (`toChatUiMessages` stamps it), or null for a live-authored message — an
 * optimistic user turn or a streamed answer, whose metadata carries at most
 * `usage`, never `seq`.
 */
export function messageSeqFromMetadata(metadata: unknown): number | null {
  if (!isNonNullObject(metadata)) return null;
  // SAFETY: `isNonNullObject` above confirmed `metadata` is a non-null
  // object; `seq` is read here still unvalidated and checked next.
  const seq = (metadata as { seq?: unknown }).seq;

  return isNumber(seq) && Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}

/** Whether message metadata marks a server-authored host message. */
export function isHostMessageMetadata(
  metadata: unknown,
): metadata is object & { host: true } {
  return (
    isNonNullObject(metadata) && "host" in metadata && metadata.host === true
  );
}
