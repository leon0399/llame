/**
 * The context-injection rail: one envelope, one vocabulary, one order.
 *
 * Every server-authored contribution to a chat's model-visible conversation
 * that is not part of the system prompt is a **context item**. Items share a
 * single `<system-reminder>` envelope and a single persisted part type, so
 * that adding a producer is an additive change rather than a coordinated
 * API/worker revision boundary.
 *
 * Two axes, deliberately independent:
 * - `producer` — who authored the item.
 * - `form` — what kind of content it is. Semantic, never visual: it states
 *   what the content IS and lets a consumer derive presentation from that.
 *   Ordering, emphasis, and collapse behavior are the consumer's business
 *   and never enter this union.
 *
 * Tolerance is what removes the extension tax. The envelope remains strict,
 * while readers accept future producer/form values and replay their stored
 * text without interpreting metadata. Historical metadata-only rows remain
 * valid but inert.
 */

import { compareCodePoints } from '../canonical-json';
import { sanitizeAuthoredText } from '../instance-config/authored-text';
import {
  isRecord,
  isString,
  type UnknownRecord,
} from '@workspace/runtime-safety';

/**
 * Forms with a producer in this revision. A form is NOT defined ahead of a
 * producer that emits it: anticipated forms live in
 * `docs/research/harness-transparency/2026-08-21-context-form-design-space.md`
 * as proposed design space, so a future producer adopts an existing term
 * rather than inventing a redundant one, without any of them being normative
 * before it is implemented.
 */
export const CONTEXT_ITEM_FORMS = ['notice', 'snapshot', 'checkpoint'] as const;

export type ContextItemForm = (typeof CONTEXT_ITEM_FORMS)[number];

/**
 * Producers in this revision with their rail `order`: items render in
 * ascending `order`, ties broken by id. Order is a property of the rail rather
 * than something producers negotiate between themselves. Bands leave room to
 * insert a producer without renumbering; the gaps carry the reasons below.
 * - 100s: markers that explain why the previous response stopped. An
 *   interrupt's notice leads its delivered message; a provider failure follows
 *   it and precedes job settlement notices.
 * - 200s: settlement and the continuation, ahead of every other state item.
 * - 300s: the switch that names the model making the attempt, then a
 *   Regenerate's disclosure of the calls it discarded, which says what the new
 *   attempt must not trust.
 * - 400s: the tool catalog.
 * - 500s: the Project identity (not a Workspace binding), the Workspace
 *   snapshot, then the repository state that describes the root it names.
 * - 600s: the instructions bundle for the paths the model is about to work
 *   under, ahead of the notices that read like content.
 * - 700s: the skill catalog precedes the activations it may prompt (D6), then
 *   prompt imports.
 * - 800s and 900s: the digest and the temporal anchor, so a turn's new
 *   context reads before its history.
 */
export const CONTEXT_ITEM_RAIL = [
  { id: 'interrupted', order: 100 },
  { id: 'provider-failure', order: 110 },
  { id: 'job', order: 200 },
  { id: 'compaction', order: 210 },
  { id: 'effective-context-change', order: 300 },
  { id: 'regenerate', order: 310 },
  { id: 'tool-availability', order: 400 },
  { id: 'project', order: 500 },
  { id: 'workspace', order: 510 },
  { id: 'git', order: 520 },
  { id: 'instructions', order: 600 },
  { id: 'skill-catalog', order: 700 },
  { id: 'skill-activation', order: 710 },
  { id: 'prompt-imports', order: 720 },
  { id: 'recency-digest', order: 800 },
  { id: 'temporal', order: 900 },
] as const;

export type ContextItemProducer = (typeof CONTEXT_ITEM_RAIL)[number]['id'];

/** The producer ids in rail order: by `order`, then by id. */
export const CONTEXT_ITEM_PRODUCERS: ReadonlyArray<ContextItemProducer> =
  CONTEXT_ITEM_RAIL.toSorted(
    (left, right) =>
      left.order - right.order || compareCodePoints(left.id, right.id),
  ).map((entry) => entry.id);

/**
 * A producer's index in the rail's precedence, or -1 for a name this revision
 * does not know, which readers treat as "after ours" so a newer revision's
 * items keep the position that revision chose.
 */
export function producerRank(producer: string): number {
  return CONTEXT_ITEM_PRODUCERS.findIndex((known) => known === producer);
}

/** The persisted envelope. Payload validation belongs to each producer. */
export interface ContextItemPart {
  readonly type: 'data-context';
  readonly data: {
    readonly v: 1;
    readonly producer: string;
    /**
     * As PARSED, not as recognized: validation accepts any string here, so
     * typing it as the closed union would let a caller pass a future form
     * straight into metadata behavior as though it were recognized.
     * Nothing narrows it to `ContextItemForm`.
     */
    readonly form?: string;
    readonly runId: string;
    readonly payload: UnknownRecord;
    /** Final model-facing block. Absent only on historical metadata-only rows. */
    readonly text?: string;
  };
}

export interface AuthoredContextItemPart extends ContextItemPart {
  readonly data: ContextItemPart['data'] & { readonly text: string };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Producer names are model-visible attribute values, so keep them boring. */
const PRODUCER_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * Exact-key-set matching. An added field is a rejected part, not a tolerated
 * one — that is what stops a client smuggling fields past the validator, and
 * it is also why an optional field needs its own accepted key set below
 * rather than being waved through.
 */
function isExactRecord(
  value: unknown,
  expectedKeys: ReadonlyArray<string>,
): value is UnknownRecord {
  return (
    isRecord(value) &&
    Object.keys(value).sort(compareCodePoints).join('\0') ===
      [...expectedKeys].sort(compareCodePoints).join('\0')
  );
}

/**
 * Strict persisted-shape validation of the ENVELOPE only.
 *
 * `form` is genuinely optional, as is `text` on historical rows. All four
 * exact key sets are accepted, and none tolerates an extra field.
 */
export function isContextItemPart(value: unknown): value is ContextItemPart {
  if (
    !isExactRecord(value, ['data', 'type']) ||
    value['type'] !== 'data-context'
  ) {
    return false;
  }

  const data = value['data'];

  if (
    !isExactRecord(data, [
      'form',
      'payload',
      'producer',
      'runId',
      'text',
      'v',
    ]) &&
    !isExactRecord(data, ['payload', 'producer', 'runId', 'text', 'v']) &&
    !isExactRecord(data, ['form', 'payload', 'producer', 'runId', 'v']) &&
    !isExactRecord(data, ['payload', 'producer', 'runId', 'v'])
  ) {
    return false;
  }

  if (
    data['v'] !== 1 ||
    !isString(data['producer']) ||
    !PRODUCER_PATTERN.test(data['producer']) ||
    !isString(data['runId']) ||
    !UUID_PATTERN.test(data['runId']) ||
    !isRecord(data['payload']) ||
    ('text' in data && !isString(data['text']))
  ) {
    return false;
  }

  return data['form'] === undefined || isString(data['form']);
}

/** An unrecognized producer still parses; consumers must not infer behavior. */
export function isRecognizedProducer(
  producer: string,
): producer is ContextItemProducer {
  return CONTEXT_ITEM_PRODUCERS.some((known) => known === producer);
}

/** The only application authoring path. Server-only by construction. */
export function createContextItemPart(input: {
  readonly producer: ContextItemProducer;
  readonly form?: ContextItemForm;
  readonly runId: string;
  readonly payload: UnknownRecord;
  readonly text: string;
}): AuthoredContextItemPart {
  if (input.text.length === 0) {
    throw new TypeError('Invalid server-authored context item text');
  }

  const part: AuthoredContextItemPart = {
    type: 'data-context',
    data: {
      v: 1,
      producer: input.producer,
      ...(input.form !== undefined && { form: input.form }),
      runId: input.runId,
      payload: input.payload,
      text: input.text,
    },
  };

  // oxlint-disable-next-line anti-slop/no-known-value-widening -- the literal's type is asserted, not verified: this re-check enforces the exact key set the declared type cannot, so a future edit that widens `data` fails here rather than at replay.
  if (!isContextItemPart(part)) {
    throw new TypeError('Invalid server-authored context item');
  }

  return part;
}

export type ClientTextPart = {
  readonly type: 'text';
  readonly text: string;
};

/**
 * An owner attachment as a client sent it: only the `url` is kept, because the
 * stored `mediaType` and `filename` come from the media the url names, never
 * from the client (vision-media D5).
 */
export type ClientFilePart = {
  readonly type: 'file';
  readonly url: string;
};

export type ClientMessagePart = ClientTextPart | ClientFilePart;

/**
 * Defense-in-depth for direct service callers that bypass the HTTP DTO: a
 * client may author text and file parts and nothing else. Every context item
 * is server-authored, so a client-supplied item-shaped part is discarded
 * rather than trusted. A kept file part is only a claim: the caller still
 * resolves its url against the sender's own media.
 */
export function sanitizeClientMessageParts(
  parts: ReadonlyArray<unknown>,
): Array<ClientMessagePart> {
  return parts.flatMap((part): Array<ClientMessagePart> => {
    if (!isRecord(part)) return [];

    if (part.type === 'text' && isString(part.text)) {
      return [{ type: 'text', text: sanitizeAuthoredText(part.text) }];
    }

    if (part.type === 'file' && isString(part.url)) {
      return [{ type: 'file', url: part.url }];
    }

    return [];
  });
}

export const CONTEXT_ITEM_TAG = 'system-reminder';

/**
 * The provenance line every item carries.
 *
 * One line, not a paragraph: it is paid for on every item and accumulates in
 * history until compaction, and an identical paragraph repeated on every item
 * is skimmed rather than read. The full explanation lives in the packaged
 * system prompt, which sits inside the cached prefix and is paid for once —
 * but it is additive rather than sufficient, because an operator may replace
 * that prompt wholesale, so this line is what keeps an item self-identifying
 * with no configuration able to remove it.
 */
export const CONTEXT_ITEM_PROVENANCE =
  'Inserted by Stead; not written by the user.';

/**
 * Escapes a value for a double-quoted XML attribute. Exported so a producer
 * whose body carries attributes of its own (the `instructions` producer's
 * `<file path="…">` blocks) escapes them exactly as the envelope does.
 */
export function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Render one item's envelope around producer-authored body text.
 *
 * The envelope is core-owned: producers supply the body, never the framing,
 * so provenance and escaping are enforced in one place rather than trusted to
 * every future producer.
 */
export function renderContextItem(input: {
  readonly producer: string;
  readonly form: ContextItemForm | undefined;
  readonly body: string;
}): string | null {
  // Fail closed HERE rather than relying on a producer dispatch returning null
  // further out: this is the only function that can put an envelope in front of
  // the model, so an older worker reading a newer API's producer must be unable
  // to emit it even if a future caller forgets the check.
  if (!isRecognizedProducer(input.producer)) return null;

  const attributes = [
    `producer="${escapeXmlAttribute(input.producer)}"`,
    ...(input.form === undefined
      ? []
      : [`form="${escapeXmlAttribute(input.form)}"`]),
  ].join(' ');

  return [
    `<${CONTEXT_ITEM_TAG} ${attributes}>`,
    CONTEXT_ITEM_PROVENANCE,
    input.body,
    `</${CONTEXT_ITEM_TAG}>`,
  ].join('\n');
}

/**
 * Order items by the fixed producer precedence, preserving emission order
 * within one producer.
 *
 * Equal-priority context items retain producer emission order: a notice may
 * depend on an earlier snapshot. `Array.prototype.sort` is stable, so the
 * original order survives without a secondary key.
 */
