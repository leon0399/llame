import { getEventListeners } from 'node:events';
import { create } from '@bufbuild/protobuf';
import { createClient, createRouterTransport } from '@connectrpc/connect';
import {
  JobService,
  JobState,
  WatchJobsResponseSchema,
} from '@workspace/machine-protocol';
import { waitForSettlement } from './bash-job-registry-wait';

it('disposes the foreground timeout and listeners after early settlement', async () => {
  vi.useFakeTimers();

  try {
    const move = new AbortController();
    const cancel = new AbortController();

    const response = create(WatchJobsResponseSchema, {
      event: { case: 'job', value: { id: 'job', state: JobState.SUCCEEDED } },
    });

    const watch = Promise.withResolvers<typeof response>();

    const client = createClient(
      JobService,
      createRouterTransport((router) => {
        router.service(JobService, {
          async *watchJobs() {
            yield await watch.promise;
          },
        });
      }),
    );

    const waiting = waitForSettlement({
      client,
      callOptions: (options) => ({ signal: options?.signal }),
      ended: new Promise<never>(() => undefined),
      jobId: 'job',
      waitMs: 30_000,
      moveSignal: move.signal,
      abortSignal: cancel.signal,
    });

    watch.resolve(response);

    await expect(waiting).resolves.toMatchObject({ kind: 'settled' });
    expect(getEventListeners(move.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(cancel.signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['move', 'message' as const],
  ['cancel', 'cancelled' as const],
])(
  'returns when the %s signal aborts before settlement',
  async (_name, kind) => {
    const signal = new AbortController();

    const client = createClient(
      JobService,
      createRouterTransport((router) => {
        router.service(JobService, {
          async *watchJobs(_request, context) {
            if (context.signal.aborted) return;

            await new Promise<void>((resolve) => {
              context.signal.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
            yield* [];
          },
        });
      }),
    );

    const waiting = waitForSettlement({
      client,
      callOptions: (options) => ({ signal: options?.signal }),
      ended: new Promise<never>(() => undefined),
      jobId: 'job',
      waitMs: 30_000,
      moveSignal: kind === 'message' ? signal.signal : undefined,
      abortSignal: kind === 'cancelled' ? signal.signal : undefined,
    });

    signal.abort();

    await expect(waiting).resolves.toEqual(
      kind === 'message'
        ? { kind: 'moved', cause: 'message' }
        : { kind: 'cancelled' },
    );
  },
);
