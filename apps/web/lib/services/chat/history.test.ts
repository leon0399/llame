import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import {
  adoptServerHistory,
  replacementContext,
  supersededReplyIndexes,
  type ReplacementContext,
} from "./history-adoption";
import {
  isInterruptedNoticePart,
  isInstructionsPart,
  isPromptImportsPart,
  messageRenderKey,
  mergeTrustedModelContextParts,
  messageSeqFromMetadata,
  modelSwitchPart,
  normalizeChatMessagesResponse,
  runIdFromMessageMetadata,
  toChatUiMessages,
} from "./history";
import type { ChatMessageResponse as WireChatMessage } from "../../api/generated/models";

describe("normalizeChatMessagesResponse", () => {
  const wireRow = (
    id: string,
    seq: number,
    overrides: Partial<WireChatMessage> = {},
  ): WireChatMessage => ({
    id,
    chatId: "chat-1",
    seq,
    role: "user",
    senderUserId: "owner-id",
    host: false,
    parts: [],
    attachments: [],
    usage: null,
    inReplyTo: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });

  const checkpointRow = (
    seq: number,
    absorbedThroughSeq: number,
    overrides: Partial<WireChatMessage> = {},
  ) =>
    wireRow(`checkpoint-${absorbedThroughSeq}`, seq, {
      role: "checkpoint",
      absorbedThroughSeq,
      absorbedMessageCount: 2,
      summary: `through ${absorbedThroughSeq}`,
      stats: { beforeTokens: 10, afterTokens: 5, modelId: "m1" },
      ...overrides,
    });

  it("takes the newest checkpoint row on the page as the transcript boundary", () => {
    const response = normalizeChatMessagesResponse({
      latestRun: null,
      messages: [
        wireRow("user-1", 1),
        checkpointRow(3, 2),
        wireRow("user-2", 4),
        checkpointRow(6, 5),
      ],
    });

    expect(response.compaction).toMatchObject({
      absorbedThroughSeq: 5,
      absorbedMessageCount: 2,
      summary: "through 5",
    });
    expect(response.messages.map(({ id }) => id)).toEqual([
      "user-1",
      "checkpoint-2",
      "user-2",
      "checkpoint-5",
    ]);
  });

  it.each([
    "absorbedThroughSeq",
    "absorbedMessageCount",
    "summary",
    "stats",
  ] as const)(
    "skips a newer checkpoint row missing %s and falls back to the earlier complete one",
    (field) => {
      const incomplete = checkpointRow(6, 5, { [field]: undefined });

      expect(
        normalizeChatMessagesResponse({
          latestRun: null,
          messages: [checkpointRow(3, 2), incomplete],
        }).compaction,
      ).toMatchObject({ absorbedThroughSeq: 2 });
    },
  );

  it("reports no transcript boundary for a page without a checkpoint row", () => {
    expect(
      normalizeChatMessagesResponse({
        latestRun: null,
        messages: [wireRow("user-1", 1)],
      }).compaction,
    ).toBeNull();
  });
});

describe("toChatUiMessages", () => {
  it("drops top-level tool rows because AI SDK UI messages carry tool output as parts", () => {
    expect(
      toChatUiMessages({
        messages: [
          {
            id: "tool-message",
            chatId: "chat-1",
            seq: 1,
            role: "tool",
            senderUserId: null,
            host: false,
            parts: [{ type: "text", text: "tool output" }],
            attachments: [],
            usage: null,
            inReplyTo: null,
            createdAt: "2026-07-01T12:00:00.000Z",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("drops persisted system rows because system instructions are not display messages", () => {
    expect(
      toChatUiMessages({
        messages: [
          {
            id: "system-message",
            chatId: "chat-1",
            seq: 1,
            role: "system",
            senderUserId: null,
            host: false,
            parts: [{ type: "text", text: "system prompt" }],
            attachments: [],
            usage: null,
            inReplyTo: null,
            createdAt: "2026-07-01T12:00:00.000Z",
          },
        ],
      }),
    ).toEqual([]);
  });
  it("projects host provenance only for senderless user rows", () => {
    const projected = toChatUiMessages({
      messages: [
        {
          id: "host-user-message",
          chatId: "chat-1",
          seq: 2,
          role: "user",
          senderUserId: null,
          host: true,
          parts: [],
          attachments: [],
          usage: null,
          inReplyTo: null,
          createdAt: "2026-07-01T12:00:01.000Z",
        },
        {
          id: "owner-message",
          chatId: "chat-1",
          seq: 3,
          role: "user",
          senderUserId: "owner-id",
          host: true,
          parts: [],
          attachments: [],
          usage: null,
          inReplyTo: null,
          createdAt: "2026-07-01T12:00:02.000Z",
        },
        {
          id: "assistant-message",
          chatId: "chat-1",
          seq: 4,
          role: "assistant",
          senderUserId: null,
          host: true,
          parts: [],
          attachments: [],
          usage: null,
          inReplyTo: null,
          createdAt: "2026-07-01T12:00:03.000Z",
        },
      ],
    });

    expect(projected.map((message) => message.metadata)).toEqual([
      { seq: 2, host: true },
      { seq: 3, host: false },
      { seq: 4, host: false },
    ]);
  });

  it("drops checkpoint rows instead of rendering their rail text as messages", () => {
    expect(
      toChatUiMessages({
        messages: [
          {
            id: "checkpoint-message",
            chatId: "chat-1",
            seq: 3,
            role: "checkpoint",
            senderUserId: null,
            host: false,
            parts: [
              {
                type: "data-context",
                data: {
                  producer: "compaction",
                  form: "checkpoint",
                  text: "private summary",
                  payload: { v: 1, summary: "private summary" },
                },
              },
            ],
            attachments: [],
            usage: null,
            inReplyTo: null,
            createdAt: "2026-07-01T12:00:02.000Z",
            absorbedThroughSeq: 2,
            absorbedMessageCount: 2,
            summary: "private summary",
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe("messageSeqFromMetadata", () => {
  it("keeps a positive safe sequence as opaque Chat-local identity", () => {
    expect(messageSeqFromMetadata({ seq: 9_007_199_254_740_991 })).toBe(
      9_007_199_254_740_991,
    );
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined, "42"])(
    "does not create an anchor for invalid sequence metadata %j",
    (seq) => {
      expect(messageSeqFromMetadata({ seq })).toBeNull();
    },
  );
});

const instructionsItem = {
  type: "data-context" as const,
  data: {
    v: 1 as const,
    producer: "instructions" as const,
    form: "notice" as const,
    runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
    payload: {
      files: [
        {
          path: "/home/u/repo/apps/api/AGENTS.md",
          canonicalPath: "/home/u/repo/AGENTS.md",
          truncated: true,
        },
      ],
      denied: ["/srv/AGENTS.md"],
    },
    text: '<system-reminder producer="instructions" form="notice">loaded</system-reminder>',
  },
};

describe("trusted model-context projection", () => {
  const switchPart = {
    type: "data-context" as const,
    data: {
      v: 1 as const,
      producer: "effective-context-change" as const,
      form: "notice" as const,
      runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
      payload: {
        cause: "model" as const,
        fromModelId: "system:openai:model-a",
        toModelId: "custom:anthropic:model-b",
      },
      text: '<system-reminder producer="effective-context-change" form="notice">model changed</system-reminder>',
    },
  };

  const failoverPart = {
    type: "data-context" as const,
    data: {
      v: 1 as const,
      producer: "effective-context-change" as const,
      form: "notice" as const,
      runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
      payload: {
        cause: "failover" as const,
        fromModelId: "system:openai:model-a",
        toModelId: "custom:anthropic:model-b",
        failureClass: "overloaded" as const,
      },
      text: '<system-reminder producer="effective-context-change" form="notice">model failed over</system-reminder>',
    },
  };

  it("parses only the exact persisted model-switch shape", () => {
    expect(modelSwitchPart({ parts: [switchPart] })).toEqual(switchPart);
    expect(
      modelSwitchPart({
        parts: [{ ...switchPart, data: { ...switchPart.data, extra: "leak" } }],
      }),
    ).toBeNull();
    expect(
      modelSwitchPart({
        parts: [
          {
            ...switchPart,
            data: {
              ...switchPart.data,
              fromModelId: "custom:anthropic:model-b",
            },
          },
        ],
      }),
    ).toBeNull();
  });

  it("accepts a failover switch only with its exact keys and a known class", () => {
    expect(modelSwitchPart({ parts: [failoverPart] })).toEqual(failoverPart);

    const withExtraKey = {
      ...failoverPart,
      data: {
        ...failoverPart.data,
        payload: { ...failoverPart.data.payload, extra: "leak" },
      },
    };

    expect(modelSwitchPart({ parts: [withExtraKey] })).toBeNull();

    const withoutClass = {
      ...failoverPart,
      data: {
        ...failoverPart.data,
        payload: {
          cause: "failover",
          fromModelId: "system:openai:model-a",
          toModelId: "custom:anthropic:model-b",
        },
      },
    };

    expect(modelSwitchPart({ parts: [withoutClass] })).toBeNull();

    const unknownClass = {
      ...failoverPart,
      data: {
        ...failoverPart.data,
        payload: {
          ...failoverPart.data.payload,
          failureClass: "meteor_strike",
        },
      },
    };

    expect(modelSwitchPart({ parts: [unknownClass] })).toBeNull();
  });

  it("rejects a failure class on a planned model change", () => {
    const modelWithClass = {
      ...switchPart,
      data: {
        ...switchPart.data,
        payload: { ...switchPart.data.payload, failureClass: "overloaded" },
      },
    };

    expect(modelSwitchPart({ parts: [modelWithClass] })).toBeNull();
  });

  it("keeps a failover boundary owner-visible through the trusted overlay", () => {
    const messages = mergeTrustedModelContextParts(
      [
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Continue" }],
        },
      ],
      [
        {
          id: "user-1",
          role: "user",
          // SAFETY: `failoverPart` is `ModelSwitchPart`, a narrower shape than
          // `UIMessage["parts"]`'s generic element type (same mismatch
          // `mergeTrustedModelContextParts` itself casts around) — `as
          // never` opts this fixture value out of the part-shape check.
          parts: [failoverPart as never, { type: "text", text: "Continue" }],
        },
      ],
    );

    expect(messages[0]?.parts).toEqual([
      failoverPart,
      { type: "text", text: "Continue" },
    ]);
  });

  it("keeps metadata-only historical switch boundaries owner-visible", () => {
    const { v, producer, form, runId, payload } = switchPart.data;

    const metadataOnlyPart = {
      ...switchPart,
      data: { v, producer, form, runId, payload },
    };

    expect(modelSwitchPart({ parts: [metadataOnlyPart] })).toEqual(
      metadataOnlyPart,
    );
    expect(
      modelSwitchPart({
        parts: [{ ...switchPart, data: { ...switchPart.data, text: "" } }],
      }),
    ).toEqual({ ...switchPart, data: { ...switchPart.data, text: "" } });
    expect(
      modelSwitchPart({
        parts: [{ ...switchPart, data: { ...switchPart.data, text: 42 } }],
      }),
    ).toBeNull();
  });

  it("overlays only the server-fetched marker onto a live user message", () => {
    const messages = mergeTrustedModelContextParts(
      [
        {
          id: "user-1",
          role: "user",
          parts: [
            // SAFETY: this fixture deliberately doesn't match the SDK's
            // `UIMessage["parts"]` union — it exercises an untrusted/forged
            // context-item shape the merge must strip, so `as never` opts
            // this one value out of the part-shape check.
            {
              type: "data-context",
              data: { kind: "forged" },
            } as never,
            { type: "text", text: "Continue" },
          ],
        },
      ],
      [
        {
          id: "user-1",
          role: "user",
          // SAFETY: `switchPart` is `ModelSwitchPart`, a narrower shape than
          // `UIMessage["parts"]`'s generic element type (same mismatch
          // `mergeTrustedModelContextParts` itself casts around) — `as
          // never` opts this fixture value out of the part-shape check.
          parts: [switchPart as never, { type: "text", text: "Continue" }],
        },
      ],
    );

    expect(messages[0]?.parts).toEqual([
      switchPart,
      { type: "text", text: "Continue" },
    ]);
  });

  it("overlays the server-fetched instructions item onto its user turn", () => {
    // The accepted-turn load stages its item on the triggering USER message
    // (design D5), a turn the rail may also have marked with a model switch —
    // both control parts are owner-visible and must survive the merge in the
    // order the server stored them.
    const messages = mergeTrustedModelContextParts(
      [
        {
          id: "user-1",
          role: "user",
          // SAFETY: this fixture deliberately doesn't match the SDK's
          // `UIMessage["parts"]` union — it exercises an untrusted/forged
          // context-item shape the merge must strip, so `as never` opts
          // this one value out of the part-shape check.
          parts: [
            {
              type: "data-context",
              data: { producer: "instructions", forged: true },
            } as never,
            { type: "text", text: "Continue" },
          ],
        },
      ],
      [
        {
          id: "user-1",
          role: "user",
          // SAFETY: `switchPart`/`instructionsItem` are this app's own
          // narrower `data-context` shapes — the same mismatch the merge
          // itself casts around.
          parts: [
            switchPart as never,
            instructionsItem as never,
            { type: "text", text: "Continue" },
          ],
        },
      ],
    );

    expect(messages[0]?.parts).toEqual([
      switchPart,
      instructionsItem,
      { type: "text", text: "Continue" },
    ]);
  });

  it("removes untrusted live markers when no server marker exists", () => {
    const [message] = mergeTrustedModelContextParts(
      [
        {
          id: "user-1",
          role: "user",
          // SAFETY: `switchPart` is `ModelSwitchPart`, a narrower shape than
          // `UIMessage["parts"]`'s generic element type (same mismatch
          // `mergeTrustedModelContextParts` itself casts around) — `as
          // never` opts this fixture value out of the part-shape check.
          parts: [switchPart as never, { type: "text", text: "Continue" }],
        },
      ],
      [],
    );

    expect(message?.parts).toEqual([{ type: "text", text: "Continue" }]);
  });

  it("overlays the interrupted notice of a delivered user message only", () => {
    const notice = {
      type: "data-context" as const,
      data: {
        v: 1 as const,
        producer: "interrupted" as const,
        form: "notice" as const,
        runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
        payload: { stoppedCalls: [] },
        text: '<system-reminder producer="interrupted" form="notice">The owner interrupted your previous step.</system-reminder>',
      },
    };

    const text = { type: "text" as const, text: "Change of plan" };

    const server = [
      { id: "user-2", role: "user" as const, parts: [notice, text] },
      { id: "assistant-3", role: "assistant" as const, parts: [notice, text] },
    ];

    const live = [
      { id: "user-2", role: "user" as const, parts: [text] },
      { id: "assistant-3", role: "assistant" as const, parts: [text] },
    ];

    const [user, assistant] = mergeTrustedModelContextParts(live, server);

    expect(user?.parts.some(isInterruptedNoticePart)).toBe(true);
    expect(user?.parts.at(0)).toEqual(notice);
    expect(assistant?.parts).toEqual([text]);
    expect(
      isInterruptedNoticePart({
        ...notice,
        data: { ...notice.data, payload: "x" },
      }),
    ).toBe(false);
  });

  it("reads the owner-only run id from completed assistant metadata", () => {
    expect(
      runIdFromMessageMetadata({ usage: { runId: switchPart.data.runId } }),
    ).toBe(switchPart.data.runId);
    expect(runIdFromMessageMetadata({ usage: { runId: "not-a-uuid" } })).toBe(
      null,
    );
  });

  // Streaming re-runs this merge on every token. Returning a fresh object for
  // every idle row forces every ChatMessageRow to reconcile — catastrophic
  // when a prior turn carries 80+ tool parts (see chats 23b5e438 / d0adafa6).
  it("keeps the live message object when the merge changes nothing", () => {
    const idleAssistant: UIMessage = {
      id: "assistant-idle",
      role: "assistant",
      parts: [
        { type: "text", text: "Done." },
        {
          type: "tool-bash",
          toolCallId: "c1",
          state: "output-available",
          input: { command: "true" },
          output: "ok",
        },
      ],
    };

    const streamingTail: UIMessage = {
      id: "assistant-live",
      role: "assistant",
      parts: [{ type: "text", text: "Streaming…" }],
    };

    const first = mergeTrustedModelContextParts(
      [idleAssistant, streamingTail],
      [],
    );

    const nextTail: UIMessage = {
      ...streamingTail,
      parts: [{ type: "text", text: "Streaming… more" }],
    };

    const second = mergeTrustedModelContextParts([idleAssistant, nextTail], []);

    expect(first[0]).toBe(idleAssistant);
    expect(second[0]).toBe(idleAssistant);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]?.parts[0]).toEqual({
      type: "text",
      text: "Streaming… more",
    });
  });

  it("keeps an already-merged message object on a no-op re-merge", () => {
    const live: UIMessage = {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Continue" }],
    };

    const server: UIMessage = {
      id: "user-1",
      role: "user",
      // SAFETY: `switchPart` is narrower than the SDK part union — same cast
      // the merge itself uses at the re-insert boundary.
      parts: [switchPart as never, { type: "text", text: "Continue" }],
    };

    const [merged] = mergeTrustedModelContextParts([live], [server]);
    expect(merged?.parts).toEqual([
      switchPart,
      { type: "text", text: "Continue" },
    ]);
    // A later stream tick re-merges the previous result against the same
    // server page — the control parts are already correct, so identity holds.
    const [again] = mergeTrustedModelContextParts([merged!], [server]);
    expect(again).toBe(merged);
  });
});

describe("instructions context items", () => {
  /** The same item with one nested value replaced, so each rejection below
   *  differs from a valid part in exactly one way. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- test fixture: each case deliberately hands the parser a malformed payload it must reject, so there is no valid domain type to accept here.
  const withPayload = (payload: unknown) => ({
    ...instructionsItem,
    data: { ...instructionsItem.data, payload },
  });

  /** The read call of the step that loaded the files — an in-Run item is
   *  stored directly after the last tool part of that step. */
  const toolPart = {
    type: "dynamic-tool" as const,
    toolCallId: "call-read-instructions",
    toolName: "read",
    state: "output-available" as const,
    input: { path: "apps/api/src/x.ts" },
    output: { status: "success" },
  };

  it("accepts an importedBy link on a file entry", () => {
    expect(
      isInstructionsPart(
        withPayload({
          ...instructionsItem.data.payload,
          files: [
            {
              ...instructionsItem.data.payload.files[0],
              importedBy: "/home/u/repo/AGENTS.md",
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  it("parses only the exact persisted instructions shape", () => {
    expect(isInstructionsPart(instructionsItem)).toBe(true);
    expect(isInstructionsPart({ type: "text", text: "hello" })).toBe(false);
    expect(isInstructionsPart(null)).toBe(false);
  });

  it("keeps metadata-only historical items owner-visible", () => {
    const { v, producer, form, runId, payload } = instructionsItem.data;

    const metadataOnly = {
      ...instructionsItem,
      data: { v, producer, form, runId, payload },
    };

    expect(isInstructionsPart(metadataOnly)).toBe(true);
    expect(
      isInstructionsPart({
        ...instructionsItem,
        data: { ...instructionsItem.data, text: 42 },
      }),
    ).toBe(false);
  });

  it("rejects an extra key at every level rather than rendering an unknown shape", () => {
    expect(isInstructionsPart({ ...instructionsItem, extra: "leak" })).toBe(
      false,
    );
    expect(
      isInstructionsPart({
        ...instructionsItem,
        data: { ...instructionsItem.data, extra: "leak" },
      }),
    ).toBe(false);
    expect(
      isInstructionsPart(
        withPayload({ ...instructionsItem.data.payload, extra: "leak" }),
      ),
    ).toBe(false);
    expect(
      isInstructionsPart(
        withPayload({
          ...instructionsItem.data.payload,
          files: [
            {
              ...instructionsItem.data.payload.files[0],
              importedBy: "/home/u/repo/AGENTS.md",
              extra: "leak",
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isInstructionsPart(
        withPayload({
          ...instructionsItem.data.payload,
          files: [{ ...instructionsItem.data.payload.files[0], extra: "leak" }],
        }),
      ),
    ).toBe(false);
  });

  it("rejects an empty importedBy value", () => {
    expect(
      isInstructionsPart(
        withPayload({
          ...instructionsItem.data.payload,
          files: [
            {
              ...instructionsItem.data.payload.files[0],
              importedBy: "   ",
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it("rejects every other producer's data-context item", () => {
    expect(
      isInstructionsPart({
        ...instructionsItem,
        data: { ...instructionsItem.data, producer: "temporal" },
      }),
    ).toBe(false);
  });

  it("rejects payloads whose paths or flags are not trustworthy", () => {
    // Non-empty files is the api's own invariant (an item exists only for a
    // bundle that loaded something), and a malformed entry must not reach
    // the chip as if it were disclosure.
    expect(isInstructionsPart(withPayload({ files: [], denied: [] }))).toBe(
      false,
    );
    expect(
      isInstructionsPart(
        withPayload({
          files: [{ path: "/srv/AGENTS.md", truncated: false }],
          denied: [],
        }),
      ),
    ).toBe(false);
    expect(
      isInstructionsPart(
        withPayload({
          files: [
            {
              path: "/srv/AGENTS.md",
              canonicalPath: "/srv/AGENTS.md",
              truncated: "yes",
            },
          ],
          denied: [],
        }),
      ),
    ).toBe(false);
    expect(
      isInstructionsPart(
        withPayload({
          files: [
            {
              path: "   ",
              canonicalPath: "/srv/AGENTS.md",
              truncated: false,
            },
          ],
          denied: [],
        }),
      ),
    ).toBe(false);
    expect(
      isInstructionsPart(
        withPayload({
          files: [
            {
              path: "/srv/AGENTS.md",
              canonicalPath: "/srv/AGENTS.md",
              truncated: false,
            },
          ],
          denied: [""],
        }),
      ),
    ).toBe(false);
  });

  it("overlays the server-fetched item at the position the store kept it", () => {
    // The transcript always renders through the merge, so the item must
    // survive it: the live copy is replaced by the one the server vouches
    // for. An in-Run load stored its item AFTER the step's last tool part —
    // where the model actually received it — so the chip must render there
    // too, not at the top of the turn.
    const messages = mergeTrustedModelContextParts(
      [
        {
          id: "assistant-1",
          role: "assistant",
          // SAFETY: a forged/live-streamed context part is deliberately not
          // `UIMessage["parts"]`-shaped — it exercises what the merge must
          // strip, so `as never` opts this one value out of the part check.
          parts: [
            {
              type: "data-context",
              data: { producer: "instructions", forged: true },
            } as never,
            { type: "text", text: "Answer." },
            toolPart,
          ],
        },
      ],
      [
        {
          id: "assistant-1",
          role: "assistant",
          // SAFETY: `instructionsItem` is `InstructionsPart`, a narrower shape
          // than the SDK's generic `data-*` part — the same mismatch the
          // merge itself casts around.
          parts: [
            { type: "text", text: "Answer." },
            toolPart,
            instructionsItem as never,
          ],
        },
      ],
    );

    expect(messages[0]?.parts).toEqual([
      { type: "text", text: "Answer." },
      toolPart,
      instructionsItem,
    ]);
  });

  it("places each in-Run item between the parts the store put it between", () => {
    // Two loads on one turn, at two different positions: the first after the
    // opening text, the second at the end. A context item from a producer
    // this app drops occupies no index either — it is invisible in the merged
    // parts, so it must not push the first item one slot to the right.
    const secondItem = {
      ...instructionsItem,
      data: {
        ...instructionsItem.data,
        runId: "b7ea1c02-9f2d-4b7e-9b0e-1d2f3a4b5c6d",
      },
    };

    const messages = mergeTrustedModelContextParts(
      [
        {
          id: "assistant-1",
          role: "assistant",
          parts: [
            { type: "text", text: "Reading." },
            toolPart,
            { type: "text", text: "Applying." },
          ],
        },
      ],
      [
        {
          id: "assistant-1",
          role: "assistant",
          // SAFETY: as above — the app's own narrower `data-context` shapes.
          parts: [
            { type: "text", text: "Reading." },
            {
              type: "data-context",
              data: { producer: "digest", v: 1 },
            } as never,
            instructionsItem as never,
            toolPart,
            { type: "text", text: "Applying." },
            secondItem as never,
          ],
        },
      ],
    );

    expect(messages[0]?.parts).toEqual([
      { type: "text", text: "Reading." },
      instructionsItem,
      toolPart,
      { type: "text", text: "Applying." },
      secondItem,
    ]);
  });

  it("strips a live instructions copy no server message vouches for", () => {
    const [message] = mergeTrustedModelContextParts(
      [
        {
          id: "assistant-1",
          role: "assistant",
          // SAFETY: `instructionsItem` is `InstructionsPart`, narrower than
          // the SDK's generic `data-*` part shape the merge casts around.
          parts: [instructionsItem as never, { type: "text", text: "Answer." }],
        },
      ],
      [],
    );

    expect(message?.parts).toEqual([{ type: "text", text: "Answer." }]);
  });
});

describe("prompt-imports context items", () => {
  const promptImportsItem = {
    type: "data-context" as const,
    data: {
      v: 1 as const,
      producer: "prompt-imports" as const,
      form: "notice" as const,
      runId: "a5dc235e-1de8-4aad-84d8-e0e247b6a135",
      payload: {
        imports: [
          {
            locator: "docs/GUIDE.md",
            resolved: "/home/u/repo/docs/GUIDE.md",
            outcome: "imported" as const,
          },
          {
            locator: "~/long.md",
            outcome: "imported" as const,
            truncated: true,
          },
          { locator: "/srv/secret.md", outcome: "denied" as const },
          { locator: "missing.md", outcome: "failed" as const },
        ],
        omitted: ["extra.md"],
      },
    },
  };

  /** The same item with one nested value replaced, so each rejection below
   *  differs from a valid part in exactly one way. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- test fixture: each case deliberately hands the parser a malformed payload it must reject, so there is no valid domain type to accept here.
  const withPayload = (payload: unknown) => ({
    ...promptImportsItem,
    data: { ...promptImportsItem.data, payload },
  });

  it("accepts every outcome, the optional fields, and an omitted list", () => {
    expect(isPromptImportsPart(promptImportsItem)).toBe(true);
    expect(
      isPromptImportsPart(
        withPayload({ imports: [{ locator: "a.md", outcome: "imported" }] }),
      ),
    ).toBe(true);
    expect(
      isPromptImportsPart({
        ...promptImportsItem,
        data: { ...promptImportsItem.data, text: "imported 1 file" },
      }),
    ).toBe(true);
  });

  it("accepts an imported image entry carrying its media locator beside every other outcome", () => {
    const image = {
      locator: "shot.png",
      resolved: "/home/u/repo/shot.png",
      outcome: "imported" as const,
      media: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
    };

    const item = withPayload({
      imports: [image, ...promptImportsItem.data.payload.imports],
      omitted: ["extra.md"],
    });

    expect(isPromptImportsPart(item)).toBe(true);

    if (!isPromptImportsPart(item)) return;
    expect(item.data.payload.imports.map((entry) => entry.outcome)).toEqual([
      "imported",
      "imported",
      "imported",
      "denied",
      "failed",
    ]);
  });

  it("accepts an imported image entry carrying its inline thumbnail and the original's size and type", () => {
    const image = {
      locator: "shot.png",
      resolved: "/home/u/repo/shot.png",
      outcome: "imported" as const,
      thumbnail: "data:image/webp;base64,UklGRg==",
      width: 1600,
      height: 900,
      mediaType: "image/png",
    };

    expect(isPromptImportsPart(withPayload({ imports: [image] }))).toBe(true);
  });

  it("accepts an unstored image entry whose thumbnail exceeded the cap and was left out", () => {
    const image = {
      locator: "shot.png",
      outcome: "imported" as const,
      width: 8000,
      height: 6000,
      mediaType: "image/png",
    };

    expect(isPromptImportsPart(withPayload({ imports: [image] }))).toBe(true);
  });

  it("accepts an imported PDF entry, stored or not, through the history decode", () => {
    const item = withPayload({
      imports: [
        {
          locator: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
          outcome: "imported",
          kind: "pdf",
          mediaType: "application/pdf",
          pages: 15,
          byteSize: 2_215_244,
          media: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
        },
        {
          locator: "/home/u/repo/paper.pdf",
          resolved: "/home/u/repo/paper.pdf",
          outcome: "imported",
          kind: "pdf",
          mediaType: "application/pdf",
          pages: 15,
          byteSize: 2_215_244,
        },
      ],
    });

    const [message] = toChatUiMessages(
      normalizeChatMessagesResponse({
        latestRun: null,
        messages: [
          {
            id: "user-1",
            chatId: "chat-1",
            seq: 1,
            role: "user",
            senderUserId: "user-1",
            host: false,
            parts: [item, { type: "text", text: "Summarize @paper.pdf" }],
            attachments: [],
            usage: null,
            inReplyTo: null,
            createdAt: "2026-10-15T00:00:00.000Z",
          },
        ],
      }),
    );

    // The render gate accepts the decoded part, so both chips render.
    expect(message?.parts.some((part) => isPromptImportsPart(part))).toBe(true);
  });

  it("rejects an entry that carries PDF keys but is not exactly the api's PDF shape", () => {
    const pdf = {
      locator: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
      outcome: "imported",
      kind: "pdf",
      mediaType: "application/pdf",
      pages: 15,
      byteSize: 2_215_244,
      media: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
    };

    for (const bad of [
      { ...pdf, kind: "image" },
      {
        locator: "shot.png",
        outcome: "imported",
        kind: "image",
        media: pdf.media,
      },
      { ...pdf, mediaType: "image/png" },
      { ...pdf, mediaType: "application/pdf; charset=binary" },
      { ...pdf, pages: 0 },
      { ...pdf, pages: 101 },
      { ...pdf, pages: 1.5 },
      { ...pdf, pages: "15" },
      { ...pdf, byteSize: 0 },
      { ...pdf, byteSize: 2_215_244.5 },
      { ...pdf, byteSize: "2215244" },
      { ...pdf, outcome: "failed" },
      { ...pdf, outcome: "denied" },
      { ...pdf, truncated: true },
      { ...pdf, truncated: undefined },
      { ...pdf, thumbnail: "data:image/webp;base64,UklGRg==" },
      { ...pdf, width: 1600 },
      { ...pdf, height: 900 },
      { ...pdf, media: "media://not-a-uuid" },
      { ...pdf, media: undefined },
      { ...pdf, resolved: "" },
      { ...pdf, extra: "leak" },
      {
        locator: pdf.locator,
        outcome: "imported",
        mediaType: "application/pdf",
        pages: 15,
        byteSize: 2_215_244,
      },
      {
        locator: pdf.locator,
        outcome: "imported",
        kind: "pdf",
        pages: 15,
        byteSize: 2_215_244,
      },
      {
        locator: pdf.locator,
        outcome: "imported",
        kind: "pdf",
        mediaType: "application/pdf",
        byteSize: 2_215_244,
      },
      {
        locator: pdf.locator,
        outcome: "imported",
        kind: "pdf",
        mediaType: "application/pdf",
        pages: 15,
      },
    ]) {
      expect(isPromptImportsPart(withPayload({ imports: [bad] }))).toBe(false);
    }
  });

  it("rejects a malformed unstored image entry or one carrying both thumbnail and media", () => {
    const image = {
      locator: "shot.png",
      outcome: "imported",
      thumbnail: "data:image/webp;base64,UklGRg==",
      width: 1600,
      height: 900,
      mediaType: "image/png",
    };

    const withoutWidth = {
      locator: image.locator,
      outcome: image.outcome,
      thumbnail: image.thumbnail,
      height: image.height,
      mediaType: image.mediaType,
    };

    for (const bad of [
      { ...image, media: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f" },
      { ...image, thumbnail: "data:image/png;base64,iVBORw0KGgo=" },
      { ...image, thumbnail: "https://example.com/shot.webp" },
      {
        ...image,
        thumbnail: `data:image/webp;base64,${"A".repeat(65_536)}`,
      },
      { ...image, width: 0 },
      { ...image, height: 1.5 },
      { ...image, mediaType: "image/svg+xml" },
      { ...image, outcome: "failed" },
      withoutWidth,
      { locator: image.locator, outcome: image.outcome, width: image.width },
      {
        locator: image.locator,
        outcome: image.outcome,
        height: image.height,
        mediaType: image.mediaType,
      },
      { locator: image.locator, outcome: image.outcome, height: image.height },
      {
        locator: image.locator,
        outcome: image.outcome,
        mediaType: image.mediaType,
      },
      { ...image, thumbnail: undefined },
    ]) {
      expect(isPromptImportsPart(withPayload({ imports: [bad] }))).toBe(false);
    }
  });

  it("accepts empty imports only beside a non-empty omitted list", () => {
    expect(
      isPromptImportsPart(withPayload({ imports: [], omitted: ["a.md"] })),
    ).toBe(true);
    expect(isPromptImportsPart(withPayload({ imports: [] }))).toBe(false);
    expect(isPromptImportsPart(withPayload({ imports: [], omitted: [] }))).toBe(
      false,
    );
  });

  it("rejects an unknown outcome or an untrustworthy field", () => {
    const entry = { locator: "a.md", outcome: "imported" };

    for (const bad of [
      { ...entry, outcome: "skipped" },
      { ...entry, locator: "  " },
      { ...entry, resolved: "" },
      { ...entry, truncated: "yes" },
      { ...entry, resolved: undefined },
      { ...entry, truncated: undefined },
      { ...entry, media: "media://not-a-uuid" },
      { ...entry, media: "MEDIA://0190F5E2-7C1A-7B3E-9D4F-2A6B8C0D1E2F" },
      {
        ...entry,
        outcome: "failed",
        media: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
      },
      {
        ...entry,
        media: "media://0190f5e2-7c1a-7b3e-9d4f-2a6b8c0d1e2f",
        width: 1600,
        height: 900,
        mediaType: "image/png",
      },
    ]) {
      expect(isPromptImportsPart(withPayload({ imports: [bad] }))).toBe(false);
    }

    expect(
      isPromptImportsPart(withPayload({ imports: [entry], omitted: [""] })),
    ).toBe(false);
  });

  it("rejects an extra key in payload or entries rather than rendering an unknown shape", () => {
    const entry = { locator: "a.md", outcome: "imported" };
    expect(
      isPromptImportsPart(withPayload({ imports: [entry], extra: "leak" })),
    ).toBe(false);
    expect(
      isPromptImportsPart(
        withPayload({ imports: [{ ...entry, extra: "leak" }] }),
      ),
    ).toBe(false);
  });

  it("rejects every other producer's data-context item", () => {
    expect(
      isPromptImportsPart({
        ...promptImportsItem,
        data: { ...promptImportsItem.data, producer: "instructions" },
      }),
    ).toBe(false);
    expect(isPromptImportsPart(null)).toBe(false);
  });

  it("overlays the server-fetched item on a user turn and drops it from an assistant one", () => {
    const live = (id: string, role: "user" | "assistant"): UIMessage => ({
      id,
      role,
      parts: [{ type: "text", text: "Read @docs/GUIDE.md" }],
    });

    const stored = (id: string, role: "user" | "assistant"): UIMessage => ({
      id,
      role,
      // SAFETY: `promptImportsItem` is `PromptImportsPart`, narrower than the
      // SDK's generic `data-*` part — the same mismatch the merge casts
      // around.
      parts: [promptImportsItem as never, ...live(id, role).parts],
    });

    const messages = mergeTrustedModelContextParts(
      [live("user-1", "user"), live("assistant-1", "assistant")],
      [stored("user-1", "user"), stored("assistant-1", "assistant")],
    );

    expect(messages[0]?.parts).toEqual(stored("user-1", "user").parts);
    expect(messages[1]?.parts).toEqual(live("assistant-1", "assistant").parts);
  });
});

describe("adoptServerHistory", () => {
  const LIVE_RUN_ID = "a5dc235e-1de8-4aad-84d8-e0e247b6a135";
  const PREVIOUS_RUN_ID = "b6ed346f-2ef9-4bbe-95e9-f1f358c7b246";

  // Durable rows carry the seq toChatUiMessages stamps; live-authored rows
  // (optimistic user turns, streamed answers) carry at most usage metadata.
  const durableUser = (id: string, seq: number): UIMessage => ({
    id,
    role: "user",
    parts: [{ type: "text", text: id }],
    metadata: { seq },
  });

  const durableAssistant = (
    id: string,
    seq: number,
    runId?: string,
  ): UIMessage => ({
    id,
    role: "assistant",
    parts: [{ type: "text", text: id }],
    metadata: runId === undefined ? { seq } : { seq, usage: { runId } },
  });

  const liveUser = (id: string): UIMessage => ({
    id,
    role: "user",
    parts: [{ type: "text", text: id }],
  });

  const liveAssistant = (id: string, runId?: string): UIMessage =>
    runId === undefined
      ? { id, role: "assistant", parts: [{ type: "text", text: id }] }
      : {
          id,
          role: "assistant",
          parts: [{ type: "text", text: id }],
          metadata: { usage: { runId } },
        };

  /** No follow-up in flight: nothing is replacing a turn's reply. */
  const SETTLED: ReplacementContext = {
    streaming: false,
    pendingFollowUpMessageId: null,
  };

  const adopt = (
    status: string,
    serverMessages: ReadonlyArray<UIMessage>,
    liveMessages: ReadonlyArray<UIMessage>,
    replacement: ReplacementContext = SETTLED,
  ) =>
    adoptServerHistory({
      status,
      serverMessages,
      liveMessages,
      replacement,
    });

  it("adopts a strictly longer server history once the turn is settled (#261)", () => {
    // The 204-resume case: the log holds only the user turn, the answer is
    // durable server-side, and nothing else will ever re-read it.
    const server = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2),
    ];

    expect(adopt("ready", server, [durableUser("user-1", 1)])).toEqual(server);
  });

  it("never adopts mid-turn — the live copy legitimately runs ahead (#259)", () => {
    // An optimistic user turn, or an answer still streaming, is newer than
    // anything the server can return; replacing it rewinds the transcript.
    const server = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2),
    ];

    const live = [durableUser("user-1", 1)];

    expect(adopt("streaming", server, live)).toBe(null);
    expect(adopt("submitted", server, live)).toBe(null);
  });

  it("swaps a completed turn's streaming representation for the durable one", () => {
    // Live streaming uses the Run ID as the assistant message ID (and no
    // seq); durable history uses the Message ID and carries the Run ID in
    // metadata. The durable copy advances the newest seq, so it adopts.
    const server = [
      durableUser("user-1", 1),
      durableAssistant("durable-assistant-1", 2, LIVE_RUN_ID),
    ];

    expect(
      adopt("ready", server, [
        durableUser("user-1", 1),
        liveAssistant(LIVE_RUN_ID),
      ]),
    ).toEqual(server);
  });

  it("never resurrects the reply a follow-up stream replaced", () => {
    // The follow-up Run replaced the turn's reply in place, and the client
    // dropped the old reply when it started the stream. A read that lands
    // before the new reply's finalization still lists the old one; adopting
    // it would show the replaced answer beside the stream — and leave it
    // there, because the live streamed reply has no durable seq to outrank
    // it.
    const staleServer = [
      durableUser("user-1", 1),
      // The FAILED Run's reply: still the durable row that this read saw.
      durableAssistant("assistant-1", 2, PREVIOUS_RUN_ID),
    ];

    expect(
      adopt("ready", staleServer, [
        durableUser("user-1", 1),
        liveAssistant(LIVE_RUN_ID),
      ]),
    ).toBe(null);
  });

  it("adopts the finalized reply over a stale row a raced read left behind", () => {
    // The raced read reinserted the replaced reply before the stream attached.
    // It is superseded, so it must not count as the log's newest durable
    // coverage — the finalized read then adopts and drops it.
    const finalized = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, LIVE_RUN_ID),
    ];

    expect(
      adopt("ready", finalized, [
        durableUser("user-1", 1),
        durableAssistant("assistant-1", 2, PREVIOUS_RUN_ID),
        liveAssistant(LIVE_RUN_ID),
      ]),
    ).toEqual(finalized);
  });

  it("adopts the finalized reply of the streamed turn once it lands", () => {
    const finalized = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, LIVE_RUN_ID),
    ];

    expect(
      adopt("ready", finalized, [
        durableUser("user-1", 1),
        liveAssistant(LIVE_RUN_ID),
      ]),
    ).toEqual(finalized);
  });

  it("is idempotent — adopting its own result is a no-op", () => {
    // Adoption writes the live log, so a second pass over an unchanged read
    // must return null: re-setting an equivalent list re-runs the effect and,
    // with the superseded-row rules in play, loops until React aborts.
    const server = [
      durableUser("user-1", 1),
      durableAssistant("durable-assistant-1", 2, LIVE_RUN_ID),
    ];

    const healed = adopt("ready", server, [
      durableUser("user-1", 1),
      liveAssistant(LIVE_RUN_ID),
    ]);

    expect(healed).not.toBe(null);

    if (healed === null) return;
    expect(adopt("ready", server, healed)).toBe(null);
  });

  it("does not re-adopt after the durable history is already live", () => {
    const durable = [
      durableUser("user-1", 1),
      durableAssistant("durable-assistant-1", 2, LIVE_RUN_ID),
    ];

    expect(adopt("ready", durable, durable)).toBe(null);
  });

  it("does not adopt a server read with no new durable coverage", () => {
    // A refetch that raced the send: the server hasn't persisted anything
    // the log doesn't already know, and adopting would delete what the user
    // typed.
    expect(
      adopt(
        "ready",
        [durableUser("user-1", 1)],
        [durableUser("user-1", 1), liveAssistant(LIVE_RUN_ID)],
      ),
    ).toBe(null);
  });

  it("heals a disconnected turn whose partial answer the server completed", () => {
    // Disconnect mid-answer: the SDK keeps the partial assistant message (no
    // seq, its id is the Run id), the durable answer advances the newest seq
    // and carries that Run id in metadata — count comparisons could not tell
    // these apart, and the Run-id join is what proves the partial subsumed.
    const server = [
      durableUser("user-1", 1),
      durableAssistant("durable-assistant-1", 2, LIVE_RUN_ID),
    ];

    expect(
      adopt("error", server, [
        durableUser("user-1", 1),
        liveAssistant(LIVE_RUN_ID),
      ]),
    ).toEqual(server);
  });

  it("keeps a partial answer the server has not persisted yet", () => {
    // Disconnect mid-answer, BEFORE the run terminates: the user turn is
    // durable (committed synchronously at send, under the client-supplied
    // id) but the assistant row does not exist yet. The refetch advances the
    // newest seq, yet wiping the partial would blank the text the reader is
    // looking at until the background poll re-adopts — keep it, replacing
    // only the optimistic user copy with its durable twin.
    const durableUserTurn = durableUser("user-1", 1);

    expect(
      adopt(
        "error",
        [durableUserTurn],
        [liveUser("user-1"), liveAssistant(LIVE_RUN_ID)],
      ),
    ).toEqual([durableUserTurn, liveAssistant(LIVE_RUN_ID)]);
  });

  it("never rewinds on a failed send the server did not persist", () => {
    expect(
      adopt(
        "error",
        [durableUser("user-1", 1)],
        [durableUser("user-1", 1), liveAssistant("partial-assistant-1")],
      ),
    ).toBe(null);
  });

  it("replaces an all-optimistic log once the server holds durable rows", () => {
    // Sent-draft recovery: nothing in the log ever came from the server. The
    // durable user turn persists under the client-supplied id, so the
    // optimistic copy is subsumed by the id join, not by list arithmetic.
    const server = [durableUser("user-1", 1)];

    expect(adopt("ready", server, [liveUser("user-1")])).toEqual(server);
  });

  it("adopts an on-demand older page that extends coverage backwards (#187)", () => {
    // Loading older history grows the window at the head; the newest seq is
    // unchanged.
    const server = [
      durableUser("user-1", 1),
      durableAssistant("assistant-2", 2),
      durableUser("user-3", 3),
      durableAssistant("assistant-4", 4),
    ];

    expect(
      adopt("ready", server, [
        durableUser("user-3", 3),
        durableAssistant("assistant-4", 4),
      ]),
    ).toEqual(server);
  });

  it("keeps live rows older than a slid server window (#187)", () => {
    // The reader loaded older pages, then the chat grew: the refetched
    // window no longer spans the oldest rows the log holds. Those are
    // durable rows adopted once — replacement must not drop them.
    const olderThanWindow = [
      durableUser("user-1", 1),
      durableAssistant("assistant-2", 2),
    ];

    const server = [
      durableUser("user-3", 3),
      durableAssistant("assistant-4", 4),
      durableUser("user-5", 5),
      // The durable copy of the live streamed answer below — the Run-id join
      // is what proves the live representation subsumed.
      durableAssistant("assistant-6", 6, LIVE_RUN_ID),
    ];

    expect(
      adopt("ready", server, [
        ...olderThanWindow,
        durableUser("user-3", 3),
        durableAssistant("assistant-4", 4),
        liveAssistant(LIVE_RUN_ID),
      ]),
    ).toEqual([...olderThanWindow, ...server]);
  });

  it("keeps a just-streamed live tail when only older coverage arrived (#187)", () => {
    // An older page can land right as a turn settles, BEFORE the post-turn
    // refetch: the stale window has no durable copy of the fresh turn yet.
    // Adopting the older coverage must not blink that turn out of the log.
    const olderPage = [
      durableUser("user-1", 1),
      durableAssistant("assistant-2", 2),
    ];

    const staleWindow = [
      durableUser("user-3", 3),
      durableAssistant("assistant-4", 4),
    ];

    const liveTail = [liveUser("optimistic-user"), liveAssistant(LIVE_RUN_ID)];

    expect(
      adopt(
        "ready",
        [...olderPage, ...staleWindow],
        [...staleWindow, ...liveTail],
      ),
    ).toEqual([...olderPage, ...staleWindow, ...liveTail]);
  });

  it("ignores an empty server read", () => {
    expect(adopt("ready", [], [liveUser("optimistic-user-1")])).toBe(null);
  });
});

describe("messageRenderKey", () => {
  const RUN_ID = "a5dc235e-1de8-4aad-84d8-e0e247b6a135";

  it("joins live and durable assistant representations by Run id", () => {
    expect(messageRenderKey({ id: RUN_ID, role: "assistant" })).toBe(
      messageRenderKey({
        id: "durable-assistant-1",
        role: "assistant",
        metadata: { usage: { runId: RUN_ID } },
      }),
    );
  });

  it("keeps user and legacy assistant identity message-id based", () => {
    expect(messageRenderKey({ id: "user-1", role: "user" })).toBe(
      "user:user-1",
    );
    expect(messageRenderKey({ id: "assistant-1", role: "assistant" })).toBe(
      "assistant:assistant-1",
    );
  });
});

// ---------------------------------------------------------------------------
// Follow-up replacement (turn-actions D13): an in-place reply replacement is
// invisible to sequence coverage, and a replacement that never dispatched must
// leave the previous reply standing.
// ---------------------------------------------------------------------------

describe("adoptServerHistory under a follow-up replacement", () => {
  const PREVIOUS_RUN_ID = "b6ed346f-2ef9-4bbe-95e9-f1f358c7b246";
  const FOLLOW_UP_RUN_ID = "c7fe4570-3fa0-4cc7-a6fa-02a469d8c357";

  const durableUser = (id: string, seq: number): UIMessage => ({
    id,
    role: "user",
    parts: [{ type: "text", text: id }],
    metadata: { seq },
  });

  const durableAssistant = (
    id: string,
    seq: number,
    runId: string,
  ): UIMessage => ({
    id,
    role: "assistant",
    parts: [{ type: "text", text: id }],
    metadata: { seq, usage: { runId } },
  });

  /** The empty assistant message the stream's `start` frame creates. */
  const placeholder = (runId: string): UIMessage => ({
    id: runId,
    role: "assistant",
    parts: [],
  });

  const SETTLED: ReplacementContext = {
    streaming: false,
    pendingFollowUpMessageId: null,
  };

  const adopt = (
    serverMessages: ReadonlyArray<UIMessage>,
    liveMessages: ReadonlyArray<UIMessage>,
    replacement: ReplacementContext = SETTLED,
  ) =>
    adoptServerHistory({
      status: "ready",
      serverMessages,
      liveMessages,
      replacement,
    });

  it("restores the reply a follow-up that failed before dispatch preserved", () => {
    // The client dropped the answer when it started the follow-up, and the
    // Run failed before its dispatch, so the api kept the previous reply. The
    // empty placeholder must not supersede it: without that reply the turn
    // shows no answer until a reload.
    const preserved = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, PREVIOUS_RUN_ID),
    ];

    const live = [durableUser("user-1", 1), placeholder(FOLLOW_UP_RUN_ID)];

    expect(adopt(preserved, live)).toEqual([...preserved, ...live.slice(1)]);
  });

  it("drops the preserved reply while its replacement is under way", () => {
    const stale = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, PREVIOUS_RUN_ID),
    ];

    const live = [durableUser("user-1", 1), placeholder(FOLLOW_UP_RUN_ID)];

    expect(adopt(stale, live, { ...SETTLED, streaming: true })).toBe(null);
    expect(
      adopt(stale, live, { ...SETTLED, pendingFollowUpMessageId: "user-1" }),
    ).toBe(null);
  });

  it("adopts a reply replaced in place under the same seq", () => {
    // A follow-up replaces the turn's reply without moving its seq, so
    // coverage alone can never adopt it: a reload that seeded the old reply
    // and a reconnect probe that answered 204 after the follow-up settled
    // would both keep showing the replaced answer.
    const live = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, PREVIOUS_RUN_ID),
    ];

    const regenerated = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, FOLLOW_UP_RUN_ID),
    ];

    expect(adopt(regenerated, live)).toEqual(regenerated);
  });

  it("leaves an unchanged reply of the same Run alone", () => {
    const rows = [
      durableUser("user-1", 1),
      durableAssistant("assistant-1", 2, FOLLOW_UP_RUN_ID),
    ];

    expect(adopt(rows, rows)).toBe(null);
  });
});

describe("replacementContext", () => {
  const run = (
    overrides: Partial<
      import("../../api/generated/models").ChatLatestRunResponse
    >,
  ) =>
    ({
      workspacePin: null,
      kind: "turn",
      id: "11111111-1111-4111-8111-111111111111",
      messageId: "user-1",
      status: "queued",
      followUpAction: "regenerate",
      selector: "system:openai:gpt-5.4-mini",
      modelId: "system:openai:gpt-5.4-mini",
      effort: null,
      permissionMode: "default",
      error: null,
      errorCode: null,
      errorResetsAt: null,
      quotaWait: null,
      ...overrides,
    }) as const;

  it("marks the Chat streaming while a request is in flight", () => {
    expect(
      replacementContext({ status: "submitted", latestRun: null }),
    ).toEqual({ streaming: true, pendingFollowUpMessageId: null });
    expect(
      replacementContext({ status: "streaming", latestRun: null }).streaming,
    ).toBe(true);
    expect(
      replacementContext({ status: "ready", latestRun: null }).streaming,
    ).toBe(false);
  });

  it("names the turn of a follow-up Run that has not settled", () => {
    for (const status of ["queued", "running_model"] as const) {
      expect(
        replacementContext({ status: "ready", latestRun: run({ status }) }),
      ).toEqual({ streaming: false, pendingFollowUpMessageId: "user-1" });
    }
  });

  it("names no turn once the follow-up settled or for a chat send", () => {
    expect(
      replacementContext({
        status: "ready",
        latestRun: run({ status: "failed" }),
      }).pendingFollowUpMessageId,
    ).toBe(null);
    expect(
      replacementContext({
        status: "ready",
        latestRun: run({ status: "running_model", followUpAction: null }),
      }).pendingFollowUpMessageId,
    ).toBe(null);
  });

  it("does not treat a compaction Run as a pending turn replacement", () => {
    expect(
      replacementContext({
        status: "ready",
        latestRun: run({
          kind: "compaction",
          messageId: null,
          followUpAction: null,
        }),
      }).pendingFollowUpMessageId,
    ).toBe(null);
  });
});

describe("supersededReplyIndexes", () => {
  const user = (id: string): UIMessage => ({
    id,
    role: "user",
    parts: [{ type: "text", text: id }],
  });

  const reply = (id: string, seq: number): UIMessage => ({
    id,
    role: "assistant",
    parts: [{ type: "text", text: id }],
    metadata: { seq, usage: { runId: "old-run" } },
  });

  const streamed = (id: string, text: string): UIMessage => ({
    id,
    role: "assistant",
    parts: text === "" ? [] : [{ type: "text", text }],
  });

  const REPLACING: ReplacementContext = {
    streaming: true,
    pendingFollowUpMessageId: null,
  };

  it("hides the durable reply a live stream replaces, wherever it sits", () => {
    expect([
      ...supersededReplyIndexes(
        [user("user-1"), reply("assistant-1", 2), streamed("run-1", "answer")],
        REPLACING,
      ),
    ]).toEqual([1]);
  });

  it("hides a superseded reply per turn", () => {
    expect([
      ...supersededReplyIndexes(
        [
          user("user-1"),
          reply("assistant-1", 2),
          user("user-2"),
          reply("assistant-2", 4),
          streamed("run-2", "answer"),
        ],
        REPLACING,
      ),
    ]).toEqual([3]);
  });

  it("keeps the reply a follow-up that never dispatched preserved", () => {
    // Nothing is streaming and no follow-up is pending, so the empty
    // placeholder is a dead one and the reply beside it is the turn's answer.
    expect(
      supersededReplyIndexes(
        [user("user-1"), reply("assistant-1", 2), streamed("run-1", "")],
        { streaming: false, pendingFollowUpMessageId: null },
      ).size,
    ).toBe(0);
  });

  it("hides nothing once the stream's own reply is the durable one", () => {
    expect(
      supersededReplyIndexes([user("user-1"), reply("assistant-1", 2)], {
        streaming: true,
        pendingFollowUpMessageId: null,
      }).size,
    ).toBe(0);
  });
});
