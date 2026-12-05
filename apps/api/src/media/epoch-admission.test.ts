import type { ModelMessage } from 'ai';

import type { ModelInput } from '../models/model-catalog';
import {
  admitEpochMedia,
  collectMediaRefs,
  EPOCH_MAX_BASE64_BYTES,
  EPOCH_MAX_IMAGES,
  mediaResultRef,
  loadMediaSizing,
  pdfPageBound,
  submittedLocator,
  toolResultOutput,
  userImagePart,
  type EpochMediaRef,
  type MediaAdmissionContext,
} from './epoch-admission';
import {
  descriptor,
  fakeResolver,
  pdfDescriptor,
} from '../testing/media-fixtures';
import type { MediaDescriptor } from './media-descriptors';

const SHOT = { locator: '/work/shot.png', width: 1600, height: 900 };

/** A canonical media id whose last block is `n`. */
function mediaId(n: number): string {
  return `0192f3a4-5b6c-7d8e-9f01-${n.toString(16).padStart(12, '0')}`;
}

function descriptorMap(
  entries: ReadonlyArray<MediaDescriptor>,
): ReadonlyMap<string, MediaDescriptor> {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

const range = (count: number) => Array.from({ length: count }, (_, n) => n);

/** Raw bytes whose base64 form is exactly 5 MiB. */
const FIVE_MIB_BASE64_RAW = (5 * 1024 * 1024 * 3) / 4;

/** 20 MiB: the largest PDF ingest stores, 27,962,028 bytes of base64. */
const TWENTY_MIB = 20 * 1024 * 1024;

/** A model declaring `input`, with a window and no output reserve by default. */
function model(
  input: ReadonlyArray<ModelInput>,
  contextWindowTokens = 400_000,
  reservedOutputTokens: number | null = null,
): MediaAdmissionContext {
  return { input, contextWindowTokens, reservedOutputTokens };
}

const VISION = model(['text', 'image']);
const VISION_PDF = model(['text', 'image', 'pdf']);

describe('admitEpochMedia', () => {
  const admit = (
    refs: ReadonlyArray<EpochMediaRef>,
    descriptors: ReadonlyArray<MediaDescriptor>,
    ctx: MediaAdmissionContext = VISION,
  ) => admitEpochMedia(refs, descriptorMap(descriptors), ctx);

  it('attaches the 100 oldest images and puts the 101st at the limit', () => {
    const ids = range(101).map(mediaId);

    const statuses = admit(
      ids,
      ids.map((id) => descriptor(id)),
    );

    expect(statuses.slice(0, EPOCH_MAX_IMAGES)).toEqual(
      range(100).map(() => 'attached'),
    );
    expect(statuses[100]).toBe('limit');
  });

  it('stops at the byte bound: six 5 MiB base64 variants attach five', () => {
    const large = range(6).map(mediaId);
    const small = range(3).map((n) => mediaId(100 + n));

    const statuses = admit(
      [...large, ...small],
      [
        ...large.map((id) =>
          descriptor(id, { modelByteSize: FIVE_MIB_BASE64_RAW }),
        ),
        ...small.map((id) => descriptor(id)),
      ],
    );

    expect(statuses).toEqual([
      ...range(5).map(() => 'attached'),
      'limit',
      // Later small images stay out too: the first overflow latches.
      'limit',
      'limit',
      'limit',
    ]);
  });

  it('counts a PDF original toward the byte bound: six 5 MiB base64 PDFs attach five', () => {
    const ids = range(6).map(mediaId);

    const statuses = admit(
      ids,
      ids.map((id) =>
        pdfDescriptor(id, { pages: 10, byteSize: FIVE_MIB_BASE64_RAW }),
      ),
      VISION_PDF,
    );

    expect(statuses).toEqual([...range(5).map(() => 'attached'), 'limit']);
  });

  it('lets images and PDFs share the byte bound', () => {
    const [pdf = '', image = ''] = range(2).map(mediaId);

    const statuses = admit(
      [pdf, image],
      [
        pdfDescriptor(pdf, { byteSize: TWENTY_MIB }),
        descriptor(image, { modelByteSize: 1_200_000 }),
      ],
      model(['text', 'image', 'pdf'], 200_000),
    );

    // 27,962,028 + 1,600,000 base64 bytes exceed 29,360,128.
    expect(statuses).toEqual(['attached', 'limit']);
  });

  it('attaches a variant that fills the byte bound exactly', () => {
    const [first = '', second = ''] = range(2).map(mediaId);

    const statuses = admit(
      [first, second],
      [
        descriptor(first, { modelByteSize: (EPOCH_MAX_BASE64_BYTES * 3) / 4 }),
        descriptor(second, { modelByteSize: 1 }),
      ],
    );

    expect(statuses).toEqual(['attached', 'limit']);
  });

  it('stops at the page bound: an 80-page then a 30-page PDF on a 400,000-token model', () => {
    const [first = '', second = '', image = ''] = range(3).map(mediaId);

    const statuses = admit(
      [first, second, image],
      [
        pdfDescriptor(first, { pages: 80 }),
        pdfDescriptor(second, { pages: 30 }),
        descriptor(image),
      ],
      VISION_PDF,
    );

    expect(statuses).toEqual(['attached', 'limit', 'limit']);
  });

  it('puts a 64-page PDF over the 53-page bound of a 200,000-token model at the limit, and everything after it', () => {
    const [large = '', small = '', image = ''] = range(3).map(mediaId);

    const statuses = admit(
      [large, small, image],
      [
        pdfDescriptor(large, { pages: 64 }),
        pdfDescriptor(small, { pages: 5 }),
        descriptor(image),
      ],
      model(['text', 'image', 'pdf'], 200_000),
    );

    expect(statuses).toEqual(['limit', 'limit', 'limit']);
  });

  it('subtracts the output reserve: 32 pages fit a 200,000-token model with a 64,000-token reserve, 33 do not', () => {
    const ctx = model(['text', 'pdf'], 200_000, 64_000);
    const [fits = '', over = ''] = range(2).map(mediaId);

    expect(admit([fits], [pdfDescriptor(fits, { pages: 32 })], ctx)).toEqual([
      'attached',
    ]);
    expect(admit([over], [pdfDescriptor(over, { pages: 33 })], ctx)).toEqual([
      'limit',
    ]);
  });

  it('omits a 20 MiB PDF on an image-only model without touching the image budget', () => {
    const [pdf = '', ...images] = range(6).map(mediaId);

    const statuses = admit(
      [pdf, ...images],
      [
        pdfDescriptor(pdf, { byteSize: TWENTY_MIB }),
        ...images.map((id) =>
          descriptor(id, { modelByteSize: FIVE_MIB_BASE64_RAW }),
        ),
      ],
    );

    expect(statuses).toEqual(['omitted', ...range(5).map(() => 'attached')]);
  });

  it('omits a retained image on a model without image input, exceeded or not', () => {
    const id = mediaId(1);

    const statuses = admit(
      [
        id,
        { retained: 'image', byteSize: 3 },
        { retained: 'exceeded', kind: 'image' },
      ],
      [descriptor(id)],
      model(['text', 'pdf']),
    );

    expect(statuses).toEqual(['omitted', 'omitted', 'omitted']);
  });

  it('counts images and PDFs separately: 100 images still leave room for a PDF', () => {
    const images = range(100).map(mediaId);
    const [pdf, extra] = [mediaId(500), mediaId(501)];

    const statuses = admit(
      [...images, pdf, extra],
      [...[...images, extra].map((id) => descriptor(id)), pdfDescriptor(pdf)],
      VISION_PDF,
    );

    expect(statuses.slice(0, 101)).toEqual(range(101).map(() => 'attached'));
    expect(statuses[101]).toBe('limit');
  });

  it('never changes an earlier status when a reference is appended', () => {
    const ids = range(100).map(mediaId);
    const next = mediaId(500);
    const descriptors = [...ids, next].map((id) => descriptor(id));

    const before = admit(ids, descriptors);
    const after = admit([...ids, next], descriptors);

    expect(after.slice(0, ids.length)).toEqual(before);
    expect(after.at(-1)).toBe('limit');
  });

  it('counts a repeated id again', () => {
    const id = mediaId(1);

    const statuses = admit(
      range(101).map(() => id),
      [descriptor(id)],
    );

    expect(statuses.filter((status) => status === 'attached')).toHaveLength(
      100,
    );
    expect(statuses[100]).toBe('limit');
  });

  it('marks unresolvable references unavailable without counting them', () => {
    const known = range(100).map(mediaId);
    const unknown = mediaId(999);

    const statuses = admit(
      [unknown, ...known, unknown],
      known.map((id) => descriptor(id)),
    );

    expect(statuses[0]).toBe('unavailable');
    expect(statuses.slice(1, 101)).toEqual(range(100).map(() => 'attached'));
    expect(statuses[101]).toBe('unavailable');
  });

  it('counts a retained read as one image: 99 attachments, a read, and one more', () => {
    const owner = range(100).map(mediaId);

    const statuses = admit(
      [
        ...owner.slice(0, 99),
        { retained: 'image', byteSize: 4 },
        ...owner.slice(99),
      ],
      owner.map((id) => descriptor(id)),
    );

    expect(statuses[99]).toBe('attached');
    expect(statuses.filter((status) => status === 'attached')).toHaveLength(
      100,
    );
    expect(statuses[100]).toBe('limit');
  });

  it('sizes a retained image by its exact base64 length', () => {
    const fiveMiB = 5 * 2 ** 20;

    const retained = {
      retained: 'image',
      byteSize: fiveMiB,
    } as const;

    const statuses = admit(
      range(6).map(() => retained),
      [],
    );

    expect(statuses).toEqual([...range(5).map(() => 'attached'), 'limit']);
  });

  it('sizes a retained PDF by its exact base64 length and its pages', () => {
    const retained = {
      retained: 'pdf',
      byteSize: 5 * 2 ** 20,
      pages: 10,
    } as const;

    const statuses = admit(
      range(6).map(() => retained),
      [],
      VISION_PDF,
    );

    expect(statuses).toEqual([...range(5).map(() => 'attached'), 'limit']);
  });

  it('latches the window at a read past its message bound without costing anything', () => {
    const [image = '', later = ''] = range(2).map(mediaId);

    const statuses = admit(
      [image, { retained: 'exceeded', kind: 'image' }, later],
      [descriptor(image), descriptor(later)],
    );

    expect(statuses).toEqual(['attached', 'limit', 'limit']);
  });
});

describe('pdfPageBound', () => {
  it.each([
    { tokens: 200_000, reserve: null, pages: 53 },
    { tokens: 128_000, reserve: null, pages: 34 },
    { tokens: 375_000, reserve: null, pages: 100 },
    { tokens: 1_000_000, reserve: null, pages: 100 },
    { tokens: 200_000, reserve: 64_000, pages: 32 },
    { tokens: 50_000, reserve: 64_000, pages: 0 },
  ])(
    'bounds a $tokens-token window with a $reserve reserve at $pages pages',
    ({ tokens, reserve, pages }) => {
      expect(pdfPageBound(model(['text', 'pdf'], tokens, reserve))).toBe(pages);
    },
  );
});

describe('collectMediaRefs', () => {
  it('lists user file and tool-result references in request order and skips everything else', () => {
    const messages: Array<ModelMessage> = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          {
            type: 'file',
            data: `media://${mediaId(1)}`,
            mediaType: 'image/png',
          },
          {
            type: 'file',
            data: 'https://example.test/x.png',
            mediaType: 'image/png',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'ok' },
          {
            type: 'file',
            data: `media://${mediaId(3)}`,
            mediaType: 'image/png',
          },
        ],
      },
      { role: 'user', content: 'plain text' },
      {
        role: 'user',
        content: [
          {
            type: 'file',
            data: `media://${mediaId(2)}`,
            mediaType: 'image/png',
          },
          {
            type: 'file',
            data: `media://${mediaId(1)}`,
            mediaType: 'image/png',
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'read', input: {} },
          { type: 'tool-call', toolCallId: 'c2', toolName: 'read', input: {} },
          { type: 'tool-call', toolCallId: 'c3', toolName: 'read', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'read',
            output: toolResultOutput('envelope', mediaId(3)),
          },
          {
            type: 'tool-result',
            toolCallId: 'c2',
            toolName: 'read',
            output: {
              type: 'content',
              value: [
                { type: 'text', text: 'text' },
                { type: 'image-url', url: 'https://example.test/y.png' },
                { type: 'custom', providerOptions: { other: {} } },
              ],
            },
          },
          {
            type: 'tool-result',
            toolCallId: 'c3',
            toolName: 'read',
            output: toolResultOutput('envelope', { ...SHOT, key: 'c3' }),
          },
        ],
      },
    ];

    expect(collectMediaRefs(messages)).toEqual([
      mediaId(1),
      mediaId(2),
      mediaId(1),
      mediaId(3),
      { ...SHOT, key: 'c3' },
    ]);
  });

  it('lists prompt-import image references in place and skips byte images', () => {
    const unstored = { ...SHOT, key: 'prompt-import:run:shot.png' };

    const messages: Array<ModelMessage> = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'imports' },
          userImagePart(unstored),
          userImagePart(mediaId(5)),
          { type: 'image', image: new Uint8Array([1]), mediaType: 'image/png' },
          {
            type: 'file',
            data: `media://${mediaId(6)}`,
            mediaType: 'image/png',
          },
          { type: 'text', text: 'question' },
        ],
      },
    ];

    expect(collectMediaRefs(messages)).toEqual([
      unstored,
      mediaId(5),
      mediaId(6),
    ]);
  });
});

describe('imageResultRef', () => {
  it('names the media of a successful media image result', () => {
    const media = `media://${mediaId(4)}`;
    expect(
      mediaResultRef({ status: 'success', kind: 'image', media }, 'x'),
    ).toBe(mediaId(4));
    expect(
      mediaResultRef(
        { status: 'success', kind: 'image', media: `MEDIA://${mediaId(4)}` },
        'x',
      ),
    ).toBeUndefined();
  });

  it('names any other image result by its submitted locator and dimensions', () => {
    const result = {
      status: 'success',
      kind: 'image',
      mediaType: 'image/png',
      width: 1600,
      height: 900,
      path: '/host/projected/shot.png',
      thumbnail: 'data:image/webp;base64,UklGRg==',
    };

    expect(mediaResultRef(result, SHOT.locator)).toEqual(SHOT);
    expect(mediaResultRef(result, undefined)).toBeUndefined();
  });

  it('names nothing for a non-image or failed result', () => {
    const image = { kind: 'image', width: 1, height: 1 };
    expect(
      mediaResultRef({ ...image, status: 'success', kind: 'file' }, 'x'),
    ).toBeUndefined();
    expect(mediaResultRef({ ...image, status: 'error' }, 'x')).toBeUndefined();
    expect(mediaResultRef('media', 'x')).toBeUndefined();
  });

  it('reads the locator a read call submitted', () => {
    expect(submittedLocator({ path: 'docs/shot.png' })).toBe('docs/shot.png');
    expect(submittedLocator({ path: 1 })).toBeUndefined();
    expect(submittedLocator(null)).toBeUndefined();
  });
});

describe('loadMediaSizing', () => {
  it('describes the stored references through the resolver and admits them', async () => {
    const { resolver, loads } = fakeResolver([descriptor(mediaId(1))]);
    const describeSpy = vi.spyOn(resolver, 'describe');

    const sizing = await loadMediaSizing(
      [
        {
          role: 'user',
          content: [
            {
              type: 'file',
              data: `media://${mediaId(1)}`,
              mediaType: 'image/png',
            },
            {
              type: 'file',
              data: `media://${mediaId(2)}`,
              mediaType: 'image/png',
            },
          ],
        },
      ],
      resolver,
      VISION,
    );

    expect(describeSpy).toHaveBeenCalledWith([mediaId(1), mediaId(2)]);
    expect(sizing).toMatchObject({
      refs: [mediaId(1), mediaId(2)],
      statuses: ['attached', 'unavailable'],
      context: VISION,
    });
    expect(loads).toEqual([]);
  });

  it('admits retained references by the entries the attempt holds', async () => {
    const { resolver } = fakeResolver([]);
    const variant = Buffer.alloc((EPOCH_MAX_BASE64_BYTES * 3) / 4);

    const entry = {
      ...SHOT,
      model: {
        mediaType: 'image/png' as const,
        width: 1600,
        height: 900,
        data: variant.toString('base64'),
      },
    };

    resolver.retainedMedia.set('c1', entry);
    resolver.retainedMedia.set('c2', entry);

    const result = (toolCallId: string): ModelMessage => ({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId,
          toolName: 'read',
          output: toolResultOutput('envelope', { ...SHOT, key: toolCallId }),
        },
      ],
    });

    const sizing = await loadMediaSizing(
      [result('c1'), result('c2')],
      resolver,
      VISION,
    );

    expect(sizing.statuses).toEqual(['attached', 'limit']);
    expect([...sizing.retained.keys()]).toEqual(['c1', 'c2']);
  });

  it('throws for a marker the attempt holds no entry for', async () => {
    const { resolver } = fakeResolver([]);

    await expect(
      loadMediaSizing(
        [
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c1',
                toolName: 'read',
                output: toolResultOutput('envelope', { ...SHOT, key: 'c1' }),
              },
            ],
          },
        ],
        resolver,
        VISION,
      ),
    ).rejects.toThrow('Retained media entry missing for c1');
  });

  it('keeps a retained PDF beyond the append-only byte window', async () => {
    const byteSize = 12 * 1024 * 1024;

    const { resolver } = fakeResolver([
      pdfDescriptor(mediaId(1), { pages: 1, byteSize }),
    ]);

    resolver.retainedMedia.set('c2', {
      locator: '/work/second.pdf',
      pages: 1,
      data: Buffer.alloc(byteSize).toString('base64'),
    });

    const sizing = await loadMediaSizing(
      [
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'read',
              output: toolResultOutput('', { kind: 'pdf', id: mediaId(1) }),
            },
            {
              type: 'tool-result',
              toolCallId: 'c2',
              toolName: 'read',
              output: toolResultOutput('', {
                locator: '/work/second.pdf',
                pages: 1,
                key: 'c2',
              }),
            },
          ],
        },
      ],
      resolver,
      VISION_PDF,
    );

    expect(sizing.statuses).toEqual(['attached', 'limit']);
  });
});
