import { z } from "zod";

import { inlineThumbnailSchema } from "@workspace/ui/lib/inline-thumbnail";

import { mediaIdFromLocator } from "../media/urls";
import {
  isNonNullObject,
  isString,
  contextItemEnvelope,
  keysMatch,
} from "./context-item-envelope";
import {
  isModelSwitchPayload,
  type ModelSwitchPayload,
} from "./model-switch-payload";

/**
 * A server-authored context item carrying a model change.
 *
 * Every injected context item shares the `data-context` part type; the
 * `producer` tells them apart. This app renders only the model-change
 * boundary, so it narrows to that one producer and treats every other item as
 * something it does not display.
 *
 * Cause `model` marks a change before a user message; cause `failover` marks a
 * switch inside a Run after the prior model failed, and carries the closed
 * failure class the boundary labels.
 */
export type ModelSwitchPart = {
  type: "data-context";
  data: {
    v: 1;
    producer: "effective-context-change";
    form: "notice";
    runId: string;
    payload: ModelSwitchPayload;
    text?: string;
  };
};

/**
 * A server-authored context item carrying the project instruction files one
 * trigger loaded. `payload.files` is the model-visible set — the API's seen
 * set keys on `canonicalPath` — and `importedBy` identifies an imported
 * file's immediate importer. `payload.denied` is owner-only metadata: the
 * paths the `read` permission group rejected, which the model-visible text
 * never names.
 */
export type InstructionsPart = {
  type: "data-context";
  data: {
    v: 1;
    producer: "instructions";
    form: "notice";
    runId: string;
    payload: {
      files: ReadonlyArray<{
        path: string;
        canonicalPath: string;
        truncated: boolean;
        importedBy?: string;
      }>;
      denied: ReadonlyArray<string>;
    };
    text?: string;
  };
};

/** The private payload of an instructions item: what the owner chip renders. */
export type InstructionsPayload = InstructionsPart["data"]["payload"];

/**
 * A server-authored context item on a USER message disclosing how the `@`
 * import markers in the prompt resolved. `imports` lists each marker's
 * locator as written with its outcome (`resolved` is the path it resolved
 * to, `truncated` marks a file cut at the cap, `media` names the stored
 * `media://` locator of an imported image or PDF, and an image that was not
 * stored carries the original's `width`, `height`, and `mediaType` with its
 * display-only inline `thumbnail`, absent when it would exceed the cap; an
 * imported PDF carries `kind` `pdf` with its own `mediaType`, `pages`, and
 * `byteSize` instead); `omitted` lists the locators past the per-prompt
 * marker cap, present only when non-empty. The model-visible text names
 * denied/failed targets only as not imported and lists omitted locators;
 * outcome detail and resolved paths are owner-only metadata.
 */
export type PromptImportsPart = {
  type: "data-context";
  data: {
    v: 1;
    producer: "prompt-imports";
    form: "notice";
    runId: string;
    payload: {
      imports: ReadonlyArray<z.infer<typeof promptImportEntrySchema>>;
      omitted?: ReadonlyArray<string>;
    };
    text?: string;
  };
};

/** The private payload of a prompt-imports item: what the owner chip renders. */
export type PromptImportsPayload = PromptImportsPart["data"]["payload"];

/**
 * A server-authored context item on a USER message recording that an earlier
 * attempt at this turn was discarded after it ran calls whose effects stay
 * (turn-actions D9). It is an accepted-turn item: every later Run of the turn
 * carries it, and it stays on the triggering user message for good.
 */
export type RegenerateNoticePart = {
  type: "data-context";
  data: {
    v: 1;
    producer: "regenerate";
    form: "notice";
    runId: string;
    payload: {
      reason: "non_read_only_calls";
    };
    text?: string;
  };
};

/**
 * A server-authored context item on the delivered USER message of an
 * interrupt (run-steering): the owner stopped the previous step. The model
 * reads its `text`, naming the calls the interrupt stopped; the owner sees one
 * fixed sentence, so the payload stays opaque here.
 */
export type InterruptedNoticePart = {
  type: "data-context";
  data: {
    v: 1;
    producer: "interrupted";
    form: "notice";
    runId: string;
    payload: object;
    text?: string;
  };
};

export function isModelSwitchPart(value: unknown): value is ModelSwitchPart {
  return isModelSwitchPayload(
    contextItemEnvelope(value, "effective-context-change")?.payload,
  );
}

export function modelSwitchPart(message: {
  parts: ReadonlyArray<unknown>;
}): ModelSwitchPart | null {
  return message.parts.find(isModelSwitchPart) ?? null;
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.trim().length > 0;
}

/** One `payload.files` entry, validated on its own — the owner chip renders
 *  these, so a shape mismatch must not reach it. */
function isInstructionsFileEntry(
  value: unknown,
): value is InstructionsPart["data"]["payload"]["files"][number] {
  if (!isNonNullObject(value)) return false;
  const hasImportedBy = Object.hasOwn(value, "importedBy");

  if (
    !keysMatch(Object.keys(value), [
      "path",
      "canonicalPath",
      "truncated",
      ...(hasImportedBy ? ["importedBy"] : []),
    ])
  ) {
    return false;
  }

  // SAFETY: `keysMatch` above confirmed `value` has exactly the accepted
  // file-entry shape; each field is validated individually below.
  const { path, canonicalPath, truncated, importedBy } = value as {
    path: unknown;
    canonicalPath: unknown;
    truncated: unknown;
    importedBy?: unknown;
  };

  return (
    isNonEmptyString(path) &&
    isNonEmptyString(canonicalPath) &&
    typeof truncated === "boolean" &&
    (!hasImportedBy || isNonEmptyString(importedBy))
  );
}

/** The `data.payload` shape of an instructions context item, validated on its
 *  own — a real sub-boundary of `isInstructionsPart`, not an arbitrary split.
 *  `files` is non-empty because the api authors an item only for a bundle
 *  that loaded at least one file; an empty list is a shape this build does
 *  not know, and rendering a chip from it would claim disclosure of nothing. */
function isInstructionsPayload(
  value: unknown,
): value is InstructionsPart["data"]["payload"] {
  if (
    !isNonNullObject(value) ||
    !keysMatch(Object.keys(value), ["files", "denied"])
  ) {
    return false;
  }

  // SAFETY: `keysMatch` above confirmed `value` has exactly the `files` and
  // `denied` keys; both stay `unknown` and are validated individually below.
  const { files, denied } = value as { files: unknown; denied: unknown };

  return (
    Array.isArray(files) &&
    files.length > 0 &&
    files.every(isInstructionsFileEntry) &&
    Array.isArray(denied) &&
    denied.every(isNonEmptyString)
  );
}

export function isInstructionsPart(value: unknown): value is InstructionsPart {
  return isInstructionsPayload(
    contextItemEnvelope(value, "instructions")?.payload,
  );
}

const nonEmptyStringSchema = z.string().refine(isNonEmptyString);

/** Fields every `payload.imports` entry may carry. */
const promptImportEntryFields = {
  locator: nonEmptyStringSchema,
  resolved: nonEmptyStringSchema.exactOptional(),
  truncated: z.boolean().exactOptional(),
};

/** One `payload.imports` entry, exactly: a non-empty locator, a known
 *  outcome, and the optional `resolved` / `truncated` fields. An imported
 *  image entry carries either its `media://` locator as `media`, or, when it
 *  was not stored, the original's `width`, `height`, and `mediaType` with its
 *  inline `thumbnail` when that fit the cap; never both. An imported PDF
 *  entry carries `kind` `pdf` with its own `mediaType`, `pages`, and
 *  `byteSize`, and `media` only when its target was a `media://` locator —
 *  never `truncated`, a `thumbnail`, or an image's size. */
const promptImportEntrySchema = z.union([
  z.strictObject({
    ...promptImportEntryFields,
    outcome: z.enum(["imported", "denied", "failed"]),
  }),
  z.strictObject({
    ...promptImportEntryFields,
    outcome: z.literal("imported"),
    media: z.string().refine((media) => mediaIdFromLocator(media) !== null),
  }),
  z.strictObject({
    ...promptImportEntryFields,
    outcome: z.literal("imported"),
    thumbnail: inlineThumbnailSchema.exactOptional(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  }),
  z.strictObject({
    locator: nonEmptyStringSchema,
    resolved: nonEmptyStringSchema.exactOptional(),
    outcome: z.literal("imported"),
    kind: z.literal("pdf"),
    mediaType: z.literal("application/pdf"),
    // Mirrors the API's per-PDF page cap.
    pages: z.number().int().min(1).max(100),
    byteSize: z.number().int().positive(),
    media: z
      .string()
      .refine((media) => mediaIdFromLocator(media) !== null)
      .exactOptional(),
  }),
]);

function isPromptImportEntry(
  value: unknown,
): value is PromptImportsPayload["imports"][number] {
  return promptImportEntrySchema.safeParse(value).success;
}

/** The `data.payload` shape of a prompt-imports context item, validated on
 *  its own. `imports` may be empty only beside a non-empty `omitted`: the api
 *  authors an item only when a marker was resolved or skipped, so an item
 *  disclosing nothing is a shape this build does not know. */
function isPromptImportsPayload(value: unknown): value is PromptImportsPayload {
  if (!isNonNullObject(value)) return false;
  const hasOmitted = Object.hasOwn(value, "omitted");
  const expectedKeys = hasOmitted ? ["imports", "omitted"] : ["imports"];

  if (!keysMatch(Object.keys(value), expectedKeys)) return false;
  // SAFETY: `keysMatch` above confirmed `value` has exactly the `imports` key
  // (plus `omitted` when present); both stay `unknown` and are validated
  // individually below.
  const { imports, omitted } = value as { imports: unknown; omitted?: unknown };

  if (!Array.isArray(imports) || !imports.every(isPromptImportEntry)) {
    return false;
  }

  if (!hasOmitted) return imports.length > 0;

  return (
    Array.isArray(omitted) &&
    omitted.length > 0 &&
    omitted.every(isNonEmptyString)
  );
}

export function isPromptImportsPart(
  value: unknown,
): value is PromptImportsPart {
  return isPromptImportsPayload(
    contextItemEnvelope(value, "prompt-imports")?.payload,
  );
}

/** The `data.payload` shape of a regenerate notice, validated on its own: the
 *  one reason this build knows. */
function isRegenerateNoticePayload(
  value: unknown,
): value is RegenerateNoticePart["data"]["payload"] {
  if (!isNonNullObject(value) || !keysMatch(Object.keys(value), ["reason"])) {
    return false;
  }

  if (!("reason" in value)) return false;

  return value.reason === "non_read_only_calls";
}

export function isRegenerateNoticePart(
  value: unknown,
): value is RegenerateNoticePart {
  return isRegenerateNoticePayload(
    contextItemEnvelope(value, "regenerate")?.payload,
  );
}

export function isInterruptedNoticePart(
  value: unknown,
): value is InterruptedNoticePart {
  return isNonNullObject(contextItemEnvelope(value, "interrupted")?.payload);
}
