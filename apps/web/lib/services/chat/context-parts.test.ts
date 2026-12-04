import { describe, expect, it } from "vitest";

import {
  isInstructionsPart,
  isPromptImportsPart,
  modelSwitchPart,
} from "./context-parts";
import {
  failoverPart,
  instructionsItem,
  promptImportsItem,
  switchPart,
} from "./context-part-fixtures";

describe("model-switch context items", () => {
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
});

describe("instructions context items", () => {
  /** The same item with one nested value replaced, so each rejection below
   *  differs from a valid part in exactly one way. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- test fixture: each case deliberately hands the parser a malformed payload it must reject, so there is no valid domain type to accept here.
  const withPayload = (payload: unknown) => ({
    ...instructionsItem,
    data: { ...instructionsItem.data, payload },
  });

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
});

describe("prompt-imports context items", () => {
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
});
