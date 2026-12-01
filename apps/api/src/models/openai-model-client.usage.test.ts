import type { OpenAIProvider } from '@ai-sdk/openai';
import type {
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from '@ai-sdk/provider';
import {
  simulateReadableStream,
  streamText,
  tool,
  type LanguageModelUsage,
  type ModelMessage,
} from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { z } from 'zod';

import type { ChatIdentity } from './model-client';
import { createOpenAIModelClient } from './openai-model-client';

const CHAT: ChatIdentity = { id: 'usage-test', lane: 'main' };

const messages = [
  { role: 'user', content: 'Use the tool.' },
] satisfies Array<ModelMessage>;

const toolRequestUsage = {
  inputTokens: { total: 111, noCache: 90, cacheRead: 11, cacheWrite: 10 },
  outputTokens: { total: 27, text: 20, reasoning: 7 },
  raw: { request: 'tool' },
} satisfies LanguageModelV3Usage;

const answerRequestUsage = {
  inputTokens: {
    total: 250,
    noCache: undefined,
    cacheRead: 50,
    cacheWrite: undefined,
  },
  outputTokens: { total: 30, text: undefined, reasoning: 4 },
  raw: { request: 'answer' },
} satisfies LanguageModelV3Usage;

function providerResponse(
  content: Array<LanguageModelV3StreamPart>,
  finishReason: 'stop' | 'tool-calls',
  usage: LanguageModelV3Usage,
) {
  return {
    stream: simulateReadableStream<LanguageModelV3StreamPart>({
      chunks: [
        { type: 'stream-start', warnings: [] },
        ...content,
        {
          type: 'finish',
          finishReason: { unified: finishReason, raw: undefined },
          usage,
        },
      ],
    }),
  };
}

describe('provider request usage receipts', () => {
  it('matches SDK step usage and records a tool request before its execution resolves', async () => {
    const responses = [
      providerResponse(
        [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'wait_for_release',
            input: '{"value":"ready"}',
          },
        ],
        'tool-calls',
        toolRequestUsage,
      ),
      providerResponse(
        [
          { type: 'text-start', id: 'answer' },
          { type: 'text-delta', id: 'answer', delta: 'done' },
          { type: 'text-end', id: 'answer' },
        ],
        'stop',
        answerRequestUsage,
      ),
    ];

    let responseIndex = 0;

    const model = new MockLanguageModelV3({
      provider: 'openai.test',
      modelId: 'gpt-test',
      doStream: () => {
        const response = responses[responseIndex++];

        if (response === undefined) {
          throw new Error('Missing scripted provider response');
        }

        return Promise.resolve(response);
      },
    });

    const provider = vi.fn<OpenAIProvider>();
    provider.mockReturnValue(model);

    const client = createOpenAIModelClient(
      {
        requestCredential: { kind: 'config', key: null },
        resolver: null,
        providerModelId: 'gpt-test',
        modelId: 'system:openai:gpt-test',
        contextWindowTokens: 128_000,
        userAgent: 'llame/test',
        requestHeaders: {},
      },
      { createOpenAI: () => provider, streamText },
    );

    const receipts: Array<LanguageModelUsage> = [];
    const onFinish = vi.fn();
    let startTool: () => void = () => undefined;

    const toolStarted = new Promise<void>((resolve) => {
      startTool = resolve;
    });

    let releaseTool: () => void = () => undefined;

    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });

    let toolResolved = false;

    const result = client.streamText({
      chat: CHAT,
      messages,
      maxSteps: 4,
      tools: {
        wait_for_release: tool({
          inputSchema: z.object({ value: z.string() }),
          execute: async ({ value }) => {
            startTool();
            await toolGate;
            toolResolved = true;

            return value;
          },
        }),
      },
      onRequestUsage: (usage) => receipts.push(usage),
      onFinish,
    });

    const text = result.text;

    await toolStarted;
    let receiptCountWhileToolPending = 0;
    let toolWasPendingWhenReceiptWasChecked = false;

    try {
      await vi.waitFor(() => {
        expect(receipts).toHaveLength(1);
      });
      receiptCountWhileToolPending = receipts.length;
      toolWasPendingWhenReceiptWasChecked = !toolResolved;
    } finally {
      releaseTool();
    }

    await expect(text).resolves.toBe('done');
    const steps = await result.steps;
    expect(receiptCountWhileToolPending).toBe(1);
    expect(toolWasPendingWhenReceiptWasChecked).toBe(true);
    expect(receipts).toStrictEqual(steps.map((step) => step.usage));
    expect(receipts).toHaveLength(2);
    expect(onFinish).toHaveBeenCalledWith(
      expect.objectContaining({ stepCount: 2 }),
    );
  });
  it.each([
    [
      'input-only usage',
      {
        ...toolRequestUsage,
        outputTokens: { ...toolRequestUsage.outputTokens, total: undefined },
      },
      111,
    ],
    [
      'output-only usage',
      {
        ...toolRequestUsage,
        inputTokens: { ...toolRequestUsage.inputTokens, total: undefined },
      },
      27,
    ],
    [
      'usage without token counts',
      {
        ...toolRequestUsage,
        inputTokens: { ...toolRequestUsage.inputTokens, total: undefined },
        outputTokens: { ...toolRequestUsage.outputTokens, total: undefined },
      },
      undefined,
    ],
  ] as const)(
    'preserves total tokens for %s',
    async (_name, usage, expectedTotalTokens) => {
      const model = new MockLanguageModelV3({
        provider: 'openai.test',
        modelId: 'gpt-test',
        doStream: () => Promise.resolve(providerResponse([], 'stop', usage)),
      });

      const provider = vi.fn<OpenAIProvider>();
      provider.mockReturnValue(model);

      const client = createOpenAIModelClient(
        {
          requestCredential: { kind: 'config', key: null },
          resolver: null,
          providerModelId: 'gpt-test',
          modelId: 'system:openai:gpt-test',
          contextWindowTokens: 128_000,
          userAgent: 'llame/test',
          requestHeaders: {},
        },
        { createOpenAI: () => provider, streamText },
      );

      const receipts: Array<LanguageModelUsage> = [];

      await expect(
        client.streamText({
          chat: CHAT,
          messages,
          onRequestUsage: (receipt) => receipts.push(receipt),
        }).text,
      ).resolves.toBe('');

      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.totalTokens).toBe(expectedTotalTokens);
    },
  );

  it('exposes billing on the built client only when it is configured', () => {
    const model = new MockLanguageModelV3({
      provider: 'openai.test',
      modelId: 'gpt-test',
    });

    const provider = vi.fn<OpenAIProvider>();
    provider.mockReturnValue(model);

    const config = {
      requestCredential: { kind: 'config', key: null } as const,
      resolver: null,
      providerModelId: 'gpt-test',
      modelId: 'system:openai:gpt-test',
      contextWindowTokens: 128_000,
      userAgent: 'llame/test',
      requestHeaders: {},
    };

    const dependencies = { createOpenAI: () => provider, streamText };

    const configured = createOpenAIModelClient(
      { ...config, billing: 'subscription' },
      dependencies,
    );

    const undeclared = createOpenAIModelClient(config, dependencies);

    expect(configured.billing).toBe('subscription');
    expect(undeclared).not.toHaveProperty('billing');
  });
});
