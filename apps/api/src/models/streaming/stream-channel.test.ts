import { describe, expect, it } from 'vitest';

import type { ModelStreamInput } from '../model-client';
import { hasStreamChannel, trackAbortSettlement } from './stream-channel';

const input: ModelStreamInput = {
  messages: [],
  chat: { id: 'chat', lane: 'main' },
};

describe('stream channel', () => {
  it.each([
    ['text deltas', { onTextDelta: () => undefined }],
    ['reasoning deltas', { onReasoningDelta: () => undefined }],
    ['tool-call metadata', { onToolCallMetadata: () => undefined }],
    ['tool calls', { onToolCall: () => undefined }],
  ] as const)('is enabled for %s callbacks', (_name, callback) => {
    expect(hasStreamChannel({ ...input, ...callback })).toBe(true);
  });

  it('is disabled when no channel callbacks are configured', () => {
    expect(hasStreamChannel(input)).toBe(false);
  });

  it('settles an abort without a caller reason as AbortError', async () => {
    let receivedError: unknown;

    const settlement = trackAbortSettlement({
      ...input,
      onError: ({ error }) => {
        receivedError = error;
      },
    });

    settlement.onAbort();
    await settlement.wait();

    expect(receivedError).toMatchObject({
      name: 'AbortError',
      message: 'Aborted',
    });
  });
});
