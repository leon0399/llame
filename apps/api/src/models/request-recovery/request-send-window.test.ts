import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProviderFailure } from '../provider-failure/provider-failure';
import { SendWindow } from './request-send-window';

afterEach(() => vi.useRealTimers());

describe('SendWindow', () => {
  it('passes through a pending result and leaves the signal active', async () => {
    const request = new AbortController();
    const window = new SendWindow(request.signal);

    const result = await window.wait(
      Promise.resolve('complete'),
      1000,
      'stream_broken',
    );

    expect(result).toBe('complete');
    expect(window.signal.aborted).toBe(false);
  });

  it('rejects with the request abort reason and clears its timer', async () => {
    vi.useFakeTimers();
    const request = new AbortController();
    const window = new SendWindow(request.signal);
    const reason = new Error('request cancelled');
    const pending = new Promise<string>(() => undefined);
    const result = window.wait(pending, 1000, 'stream_broken');

    request.abort(reason);

    await expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(1000);
    expect(window.signal.reason).toBe(reason);
  });

  it.each([
    [
      'first_token_timeout',
      'The provider produced no content before its deadline.',
    ],
    ['stream_broken', 'The provider stream stopped producing parts.'],
  ] as const)('aborts the send at its deadline (%s)', async (code, message) => {
    vi.useFakeTimers();
    const window = new SendWindow(new AbortController().signal);
    const pending = new Promise<string>(() => undefined);
    const result = window.wait(pending, 25, code);

    const rejection = result.then(
      () => {
        throw new Error('Expected the send window to expire');
      },
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(25);

    await expect(rejection).resolves.toMatchObject({
      name: 'ProviderFailure',
      code,
      message,
    });
    expect(window.signal.reason).toBeInstanceOf(ProviderFailure);
    expect(window.signal.aborted).toBe(true);
  });
  it('keeps waiting after a maximum timer interval until the remaining time expires', async () => {
    vi.useFakeTimers();
    const window = new SendWindow(new AbortController().signal);
    const pending = new Promise<string>(() => undefined);

    const expired = window.wait(pending, 2_147_483_648, 'stream_broken').then(
      () => false,
      () => true,
    );

    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(window.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(expired).resolves.toBe(true);
    expect(window.signal.aborted).toBe(true);
  });

  it('rejects immediately with an already-aborted request signal reason', async () => {
    const request = new AbortController();
    const reason = new Error('already cancelled');
    request.abort(reason);
    const window = new SendWindow(request.signal);

    await expect(
      window.wait(Promise.resolve('must not win'), 1000, 'stream_broken'),
    ).rejects.toBe(reason);
  });
});
