import { describe, expect, it } from "vitest";

import { liveUpdatesUrl, parseLiveMessage } from "./live-messages";

const chatId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";

describe("parseLiveMessage", () => {
  it("parses records and run messages the server sends", () => {
    const run = {
      workspacePin: null,
      id: runId,
      kind: "compaction",
      chatId,
      messageId: null,
      selector: "m",
      modelId: "m",
      permissionMode: "default",
      status: "failed",
      error: { code: "stream_broken" },
      quotaWait: null,
      createdAt: "2026-10-16T12:00:00.000Z",
      startedAt: null,
      finishedAt: "2026-10-16T12:01:00.000Z",
    };

    expect(
      parseLiveMessage(JSON.stringify({ type: "run.updated", run })),
    ).toEqual({ type: "run.updated", run });
    expect(
      parseLiveMessage(
        JSON.stringify({
          type: "run.progress",
          runId,
          chatId,
          phase: "tool",
          step: 2,
        }),
      ),
    ).toEqual({ type: "run.progress", runId, chatId, phase: "tool", step: 2 });
    expect(
      parseLiveMessage(JSON.stringify({ type: "chat.deleted", chatId })),
    ).toEqual({ type: "chat.deleted", chatId });
    expect(parseLiveMessage(JSON.stringify({ type: "resync" }))).toEqual({
      type: "resync",
    });
  });

  it.each([
    ["a binary frame", new ArrayBuffer(4)],
    ["malformed JSON", "{"],
    ["an unknown type", JSON.stringify({ type: "user.changed" })],
    [
      "an unknown run phase",
      JSON.stringify({
        type: "run.progress",
        runId,
        chatId,
        phase: "exploded",
        step: 0,
      }),
    ],
    ["a missing field", JSON.stringify({ type: "chat.deleted" })],
  ])("ignores %s", (_label, data) => {
    expect(parseLiveMessage(data)).toBeUndefined();
  });
});

describe("liveUpdatesUrl", () => {
  it("maps the API origin to the matching WebSocket scheme", () => {
    expect(liveUpdatesUrl("http://localhost:3001")).toBe(
      "ws://localhost:3001/api/v1/live",
    );
    expect(liveUpdatesUrl("https://api.example.com")).toBe(
      "wss://api.example.com/api/v1/live",
    );
  });
});
