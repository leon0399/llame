/**
 * A `read` image result, stored or held by the attempt, and an owner PDF
 * attachment on every wire (vision-media D6, pdf-media D4): the real clients
 * and provider adapters serialize the request, and only the transport is
 * stubbed, so each assertion reads the body a provider would receive.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ModelMessage } from 'ai';
import { isRecord, type UnknownRecord } from '@workspace/runtime-safety';

import { toolResultOutput } from '../media/epoch-admission';
import type { RunMediaResolver } from '../media/media-descriptors';
import {
  descriptor,
  fakeResolver,
  pdfDescriptor,
} from '../media/media-fixtures';
import {
  ANTHROPIC_DEFAULT_BASE_URL,
  createAnthropicModelClient,
} from './anthropic-model-client';
import type { ModelInput } from './model-catalog';
import type { ModelClient } from './model-client';
import { createOpenAICodexModelClient } from './openai-codex-model-client';
import { createOpenAICompletionsModelClient } from './openai-completions-model-client';
import { createOpenAIModelClient } from './openai-model-client';
import { createOpenCodeGoModelClient } from './opencode-go-model-client';
import type { CredentialResolverPort } from '../credential-store/credential-request';

const ID = '0192f3a4-5b6c-7d8e-9f01-00000000000a';
const ID2 = '0192f3a4-5b6c-7d8e-9f01-00000000000b';
const CHAT = { id: 'chat-test', lane: 'main' } as const;
const USER_AGENT = 'llame/0.0.0-test';
const ENVELOPE = `{"status":"success","kind":"image","media":"media://${ID}"}`;
const ENVELOPE2 = `{"status":"success","kind":"image","media":"media://${ID2}"}`;

/** The model variant bytes the fake resolver serves for `ID` and `ID2`. */
const VARIANT_BASE64 = Buffer.from([ID.codePointAt(35) ?? 0]).toString(
  'base64',
);

const VARIANT2_BASE64 = Buffer.from([ID2.codePointAt(35) ?? 0]).toString(
  'base64',
);

const VISION: ReadonlyArray<ModelInput> = ['text', 'image'];

const messages: Array<ModelMessage> = [
  { role: 'user', content: 'Look at the screenshot.' },
  {
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'read',
        input: { path: '/work/shot.png' },
      },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'read',
        output: toolResultOutput(ENVELOPE, ID),
      },
    ],
  },
];

/** Two consecutive `read` image results, from one step's two calls. */
const twoReads: Array<ModelMessage> = [
  { role: 'user', content: 'Compare the screenshots.' },
  {
    role: 'assistant',
    content: ['call-1', 'call-2'].map((toolCallId, at) => ({
      type: 'tool-call',
      toolCallId,
      toolName: 'read',
      input: { path: `/work/shot-${at + 1}.png` },
    })),
  },
  ...(
    [
      ['call-1', ENVELOPE, ID],
      ['call-2', ENVELOPE2, ID2],
    ] as const
  ).map(([toolCallId, envelope, id]): ModelMessage => ({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId,
        toolName: 'read',
        output: toolResultOutput(envelope, id),
      },
    ],
  })),
];

const sse = (events: ReadonlyArray<string>) =>
  new Response(events.map((event) => `data: ${event}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

const RESPONSES_STREAM = () =>
  sse([
    '{"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"item-1"}}',
    '{"type":"response.output_text.delta","item_id":"item-1","delta":"done"}',
    '{"type":"response.completed","response":{"incomplete_details":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
    '[DONE]',
  ]);

const COMPLETIONS_STREAM = () =>
  sse([
    '{"id":"c","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}',
    '{"id":"c","object":"chat.completion.chunk","created":0,"model":"m","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}',
    '[DONE]',
  ]);

const MESSAGES_STREAM = () =>
  sse([
    '{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-test","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}',
    '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}',
    '{"type":"content_block_stop","index":0}',
    '{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
    '{"type":"message_stop"}',
  ]);

const base = {
  requestCredential: { kind: 'config', key: 'sk-test' } as const,
  resolver: null,
  credential: 'sk-test',
  providerModelId: 'model-test',
  modelId: 'system:test:model-test',
  contextWindowTokens: 128_000,
  userAgent: USER_AGENT,
  requestHeaders: {},
};

const codexCredential = {
  credentialName: 'codex',
  resolver: {
    resolve: () =>
      Promise.resolve({
        kind: 'openai-codex' as const,
        version: 1,
        accessToken: 'sk-test',
        accountId: 'acct',
      }),
    recover: () => Promise.resolve(null),
  } satisfies CredentialResolverPort,
};

/** An unstored read image the current attempt holds, or does not. */
const SHOT = { locator: '/work/shot.png', width: 1600, height: 900 };

const UNSTORED_ENVELOPE =
  '{"status":"success","kind":"image","mediaType":"image/png","width":1600,"height":900,"path":"/work/shot.png"}';

const HELD_BYTES = Buffer.from([1, 2, 3, 4]);
const HELD_BASE64 = HELD_BYTES.toString('base64');

const HELD_IMAGE = {
  ...SHOT,
  model: {
    mediaType: 'image/png' as const,
    width: 1600,
    height: 900,
    data: HELD_BASE64,
  },
};

const unstoredMessages: Array<ModelMessage> = messages.map((message) =>
  message.role === 'tool'
    ? {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'read',
            output: toolResultOutput(UNSTORED_ENVELOPE, {
              ...SHOT,
              key: 'call-1',
            }),
          },
        ],
      }
    : message,
);

type Scenario = {
  messages: Array<ModelMessage>;
  held: boolean;
  /** The owner's media; by default the stored images `ID` and `ID2`. */
  media?: RunMediaResolver;
};

/**
 * Streams a scenario's messages (by default one stored read) with `input` and
 * the owner's media through a client built after the transport stub is in
 * place (the fixed transports capture `globalThis.fetch` at construction), and
 * returns the sent body. A `held` scenario's attempt holds the read's model
 * variant.
 */
async function sentBody(
  build: (input: ReadonlyArray<ModelInput>) => ModelClient,
  response: () => Response,
  input: ReadonlyArray<ModelInput> = VISION,
  scenario: Scenario = { messages, held: false },
): Promise<UnknownRecord> {
  const fetchMock = vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(response()),
  );

  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetchMock;

  try {
    const resolver =
      scenario.media ??
      fakeResolver([descriptor(ID), descriptor(ID2)]).resolver;

    if (scenario.held) resolver.retainedMedia.set('call-1', HELD_IMAGE);
    await expect(
      build(input).streamText({
        chat: CHAT,
        messages: scenario.messages,
        media: resolver,
      }).text,
    ).resolves.toBe('done');
    const [request, init] = fetchMock.mock.calls[0] ?? [];

    if (request === undefined) throw new Error('no request was sent');
    const body: unknown = JSON.parse(await new Request(request, init).text());

    if (!isRecord(body)) throw new TypeError('expected a JSON request body');

    return body;
  } finally {
    globalThis.fetch = previousFetch;
  }
}

describe('a replayed read image on each wire', () => {
  it.each([
    [
      'Responses',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenAIModelClient({ ...base, input }),
    ],
    [
      'Codex',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenAICodexModelClient({
          ...base,
          ...codexCredential,
          input,
        }),
    ],
  ])(
    'sends the text and the image in the function call output on the %s wire',
    async (_, build) => {
      const body = await sentBody(build, RESPONSES_STREAM);

      expect(body.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_output',
          call_id: 'call-1',
          output: [
            { type: 'input_text', text: ENVELOPE },
            {
              type: 'input_image',
              image_url: `data:image/png;base64,${VARIANT_BASE64}`,
            },
          ],
        }),
      );
      // The reference itself never reaches the provider as an image URL.
      expect(JSON.stringify(body)).not.toContain('"image_url":"media://');
    },
  );

  it('sends the text and the image in the tool result on the Messages wire', async () => {
    const body = await sentBody(
      (input) =>
        createAnthropicModelClient({
          ...base,
          baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
          reasoningDeclared: false,
          input,
        }),
      MESSAGES_STREAM,
    );

    expect(body.messages).toContainEqual({
      role: 'user',
      content: [
        expect.objectContaining({
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: [
            { type: 'text', text: ENVELOPE },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: VARIANT_BASE64,
              },
            },
          ],
        }),
      ],
    });
  });

  describe.each([
    [
      'openai-completions',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenAICompletionsModelClient({
          ...base,
          baseUrl: 'https://api.example.test/v1',
          input,
        }),
    ],
    [
      'opencode-go',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenCodeGoModelClient({ ...base, input }),
    ],
  ])('on the %s wire', (_, build) => {
    /** The sent `role: tool` messages. */
    const toolMessages = (body: UnknownRecord): Array<UnknownRecord> => {
      const sent: unknown = body.messages;

      return Array.isArray(sent)
        ? sent.filter(isRecord).filter(({ role }) => role === 'tool')
        : [];
    };

    it('moves the labelled images of consecutive tool results into one following user message as image_url parts', async () => {
      const body = await sentBody(build, COMPLETIONS_STREAM, VISION, {
        messages: twoReads,
        held: false,
      });

      expect(Array.isArray(body.messages) && body.messages.slice(2)).toEqual([
        {
          role: 'tool',
          tool_call_id: 'call-1',
          content: ENVELOPE,
        },
        {
          role: 'tool',
          tool_call_id: 'call-2',
          content: ENVELOPE2,
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Files from tool results:' },
            { type: 'text', text: `Image from read "media://${ID}":` },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${VARIANT_BASE64}` },
            },
            { type: 'text', text: `Image from read "media://${ID2}":` },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${VARIANT2_BASE64}` },
            },
          ],
        },
      ]);
    });

    it('gives a text-only model the omitted placeholder and no image message', async () => {
      const body = await sentBody(build, COMPLETIONS_STREAM, ['text']);

      expect(toolMessages(body)).toEqual([
        {
          role: 'tool',
          tool_call_id: 'call-1',
          content: `${ENVELOPE}\n[image media://${ID} 0a.png 1600×900, omitted: this model has no image input]`,
        },
      ]);
      const serialized = JSON.stringify(body);

      for (const absent of [
        'Image from',
        'Files from tool results:',
        'image_url',
      ]) {
        expect(serialized).not.toContain(absent);
      }
    });
  });

  it('gives a text-only model the omitted placeholder on a content wire', async () => {
    const body = await sentBody(
      (input) => createOpenAIModelClient({ ...base, input }),
      RESPONSES_STREAM,
      ['text'],
    );

    expect(body.input).toContainEqual(
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call-1',
        output: `${ENVELOPE}\n[image media://${ID} 0a.png 1600×900, omitted: this model has no image input]`,
      }),
    );
  });
});

describe('an unstored read image on each wire', () => {
  const held = { messages: unstoredMessages, held: true };

  /** An attempt whose read recorded that its message bound is exceeded. */
  const exceededEntry = {
    messages: unstoredMessages,
    media: (() => {
      const resolver = fakeResolver([descriptor(ID), descriptor(ID2)]).resolver;
      resolver.retainedMedia.set('call-1', { ...SHOT, exceeded: true });

      return resolver;
    })(),
    held: false,
  };

  it.each([
    [
      'Responses',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenAIModelClient({ ...base, input }),
    ],
    [
      'Codex',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenAICodexModelClient({
          ...base,
          ...codexCredential,
          input,
        }),
    ],
  ])(
    "sends the attempt's variant in the function call output on the %s wire",
    async (_, build) => {
      const body = await sentBody(build, RESPONSES_STREAM, VISION, held);

      expect(body.input).toContainEqual(
        expect.objectContaining({
          type: 'function_call_output',
          call_id: 'call-1',
          output: [
            { type: 'input_text', text: UNSTORED_ENVELOPE },
            {
              type: 'input_image',
              image_url: `data:image/png;base64,${HELD_BASE64}`,
            },
          ],
        }),
      );
      expect(JSON.stringify(body)).not.toContain('llameUnstoredMedia');
    },
  );

  it("sends the attempt's variant in the tool result on the Messages wire", async () => {
    const body = await sentBody(
      (input) =>
        createAnthropicModelClient({
          ...base,
          baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
          reasoningDeclared: false,
          input,
        }),
      MESSAGES_STREAM,
      VISION,
      held,
    );

    expect(body.messages).toContainEqual({
      role: 'user',
      content: [
        expect.objectContaining({
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: [
            { type: 'text', text: UNSTORED_ENVELOPE },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: HELD_BASE64,
              },
            },
          ],
        }),
      ],
    });
  });

  it('sends the limit placeholder for a read past its message bound', async () => {
    const body = await sentBody(
      (input) => createOpenAIModelClient({ ...base, input }),
      RESPONSES_STREAM,
      VISION,
      exceededEntry,
    );

    expect(body.input).toContainEqual(
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call-1',
        output: `${UNSTORED_ENVELOPE}\n[image "/work/shot.png" 1600×900, not attached: this context's image limit is reached]`,
      }),
    );
  });

  describe.each([
    [
      'openai-completions',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenAICompletionsModelClient({
          ...base,
          baseUrl: 'https://api.example.test/v1',
          input,
        }),
    ],
    [
      'opencode-go',
      (input: ReadonlyArray<ModelInput>) =>
        createOpenCodeGoModelClient({ ...base, input }),
    ],
  ])('on the %s wire', (_, build) => {
    it("moves the attempt's variant, labelled by its submitted locator, into the following user message as an image_url part", async () => {
      const body = await sentBody(build, COMPLETIONS_STREAM, VISION, held);

      expect(Array.isArray(body.messages) && body.messages.slice(2)).toEqual([
        {
          role: 'tool',
          tool_call_id: 'call-1',
          content: UNSTORED_ENVELOPE,
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Files from tool results:' },
            { type: 'text', text: 'Image from read "/work/shot.png":' },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${HELD_BASE64}` },
            },
          ],
        },
      ]);
      expect(JSON.stringify(body)).not.toContain('llameUnstoredMedia');
    });

    it('keeps the limit placeholder in the tool message and adds no image message', async () => {
      const body = await sentBody(
        build,
        COMPLETIONS_STREAM,
        VISION,
        exceededEntry,
      );

      expect(Array.isArray(body.messages) && body.messages.slice(2)).toEqual([
        {
          role: 'tool',
          tool_call_id: 'call-1',
          content: `${UNSTORED_ENVELOPE}\n[image "/work/shot.png" 1600×900, not attached: this context's image limit is reached]`,
        },
      ]);
      const serialized = JSON.stringify(body);

      for (const absent of [
        'Image from',
        'Files from tool results:',
        'image_url',
      ]) {
        expect(serialized).not.toContain(absent);
      }
    });
  });
});

describe('an owner PDF attachment on each wire', () => {
  const PDF_BYTES = readFileSync(
    join(__dirname, '../media/testing/pdf/one-page.pdf'),
  );

  const PDF_DATA_URL = `data:application/pdf;base64,${PDF_BYTES.toString('base64')}`;
  const LABEL = { type: 'text', text: `PDF 1 (media://${ID}):` };
  const PROMPT = 'Summarize the paper.';
  const READS_PDF: ReadonlyArray<ModelInput> = ['text', 'pdf'];

  /** The owner's one stored 1-page `paper.pdf`, whose original is served. */
  const paperResolver = (): RunMediaResolver => {
    const { resolver } = fakeResolver([
      pdfDescriptor(ID, {
        name: 'paper.pdf',
        pages: 1,
        byteSize: PDF_BYTES.length,
      }),
    ]);

    return {
      ...resolver,
      loadModelBytes: (ids) =>
        Promise.resolve(
          new Map(ids.filter((id) => id === ID).map((id) => [id, PDF_BYTES])),
        ),
    };
  };

  const attached = (): Scenario => ({
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            data: `media://${ID}`,
            mediaType: 'application/pdf',
            filename: 'paper.pdf',
          },
          { type: 'text', text: PROMPT },
        ],
      },
    ],
    held: false,
    media: paperResolver(),
  });

  const responses = (input: ReadonlyArray<ModelInput>) =>
    createOpenAIModelClient({ ...base, input });

  const codex = (input: ReadonlyArray<ModelInput>) =>
    createOpenAICodexModelClient({ ...base, ...codexCredential, input });

  const completions = (input: ReadonlyArray<ModelInput>) =>
    createOpenAICompletionsModelClient({
      ...base,
      baseUrl: 'https://api.example.test/v1',
      input,
    });

  const openCodeGo = (input: ReadonlyArray<ModelInput>) =>
    createOpenCodeGoModelClient({ ...base, input });

  const anthropic = (input: ReadonlyArray<ModelInput>) =>
    createAnthropicModelClient({
      ...base,
      baseUrl: ANTHROPIC_DEFAULT_BASE_URL,
      reasoningDeclared: false,
      input,
    });

  it.each([
    ['Responses', responses],
    ['Codex', codex],
  ])(
    'sends the label and an input_file after it on the %s wire',
    async (_, build) => {
      const body = await sentBody(
        build,
        RESPONSES_STREAM,
        READS_PDF,
        attached(),
      );

      expect(body.input).toContainEqual({
        role: 'user',
        content: [
          { type: 'input_text', text: LABEL.text },
          {
            type: 'input_file',
            filename: 'paper.pdf',
            file_data: PDF_DATA_URL,
          },
          { type: 'input_text', text: PROMPT },
        ],
      });
    },
  );

  it.each([
    ['openai-completions', completions],
    ['opencode-go', openCodeGo],
  ])(
    'sends the label and a file part after it on the %s wire',
    async (_, build) => {
      const body = await sentBody(
        build,
        COMPLETIONS_STREAM,
        READS_PDF,
        attached(),
      );

      expect(body.messages).toContainEqual({
        role: 'user',
        content: [
          LABEL,
          {
            type: 'file',
            file: { filename: 'paper.pdf', file_data: PDF_DATA_URL },
          },
          { type: 'text', text: PROMPT },
        ],
      });
    },
  );

  it('sends the label and a base64 document block after it on the Messages wire', async () => {
    const body = await sentBody(
      anthropic,
      MESSAGES_STREAM,
      READS_PDF,
      attached(),
    );

    expect(body.messages).toContainEqual({
      role: 'user',
      content: [
        LABEL,
        expect.objectContaining({
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: PDF_BYTES.toString('base64'),
          },
        }),
        { type: 'text', text: PROMPT },
      ],
    });
  });

  describe('a read PDF', () => {
    const locator = '/work/paper.pdf';

    const envelope = JSON.stringify({
      status: 'success',
      kind: 'pdf',
      mediaType: 'application/pdf',
      pages: 1,
      byteSize: PDF_BYTES.length,
      path: locator,
    });

    const read = (): Scenario => {
      const media = paperResolver();
      media.retainedMedia.set('call-1', {
        locator,
        pages: 1,
        data: PDF_BYTES.toString('base64'),
      });

      return {
        media,
        held: false,
        messages: [
          ...messages.slice(0, 2),
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'call-1',
                toolName: 'read',
                output: toolResultOutput(envelope, {
                  locator,
                  pages: 1,
                  key: 'call-1',
                }),
              },
            ],
          },
        ],
      };
    };

    it.each([
      ['Responses', responses],
      ['Codex', codex],
    ])(
      'sends the native text envelope and named input_file on %s',
      async (_, build) => {
        const body = await sentBody(build, RESPONSES_STREAM, READS_PDF, read());
        expect(body.input).toContainEqual(
          expect.objectContaining({
            type: 'function_call_output',
            call_id: 'call-1',
            output: [
              { type: 'input_text', text: envelope },
              {
                type: 'input_file',
                filename: 'paper.pdf',
                file_data: PDF_DATA_URL,
              },
            ],
          }),
        );
      },
    );

    it.each([
      ['openai-completions', completions],
      ['opencode-go', openCodeGo],
    ])(
      'moves the PDF behind the text-only tool output on %s',
      async (_, build) => {
        const body = await sentBody(
          build,
          COMPLETIONS_STREAM,
          READS_PDF,
          read(),
        );

        expect(Array.isArray(body.messages) && body.messages.slice(2)).toEqual([
          { role: 'tool', tool_call_id: 'call-1', content: envelope },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Files from tool results:' },
              { type: 'text', text: 'PDF from read "/work/paper.pdf":' },
              {
                type: 'file',
                file: { filename: 'paper.pdf', file_data: PDF_DATA_URL },
              },
            ],
          },
        ]);
      },
    );

    it('sends a native document beside the text envelope on Messages', async () => {
      const body = await sentBody(
        anthropic,
        MESSAGES_STREAM,
        READS_PDF,
        read(),
      );

      expect(body.messages).toContainEqual({
        role: 'user',
        content: [
          expect.objectContaining({
            type: 'tool_result',
            tool_use_id: 'call-1',
            content: [
              { type: 'text', text: envelope },
              expect.objectContaining({
                type: 'document',
                source: {
                  type: 'base64',
                  media_type: 'application/pdf',
                  data: PDF_BYTES.toString('base64'),
                },
              }),
            ],
          }),
        ],
      });
    });
  });

  it.each([
    ['Responses', responses, RESPONSES_STREAM],
    ['Codex', codex, RESPONSES_STREAM],
    ['openai-completions', completions, COMPLETIONS_STREAM],
    ['opencode-go', openCodeGo, COMPLETIONS_STREAM],
    ['Messages', anthropic, MESSAGES_STREAM],
  ])(
    'gives a model without PDF input the omitted placeholder and no document on the %s wire',
    async (_, build, stream) => {
      const body = await sentBody(build, stream, ['text'], attached());

      const serialized = JSON.stringify(body);
      expect(serialized).toContain(
        JSON.stringify(
          `[pdf media://${ID} paper.pdf 1 pages, omitted: this model has no PDF input]`,
        ),
      );
      expect(serialized).toContain(JSON.stringify(LABEL.text));

      for (const absent of [
        'application/pdf',
        'file_data',
        'input_file',
        '"document"',
      ]) {
        expect(serialized).not.toContain(absent);
      }
    },
  );
});
