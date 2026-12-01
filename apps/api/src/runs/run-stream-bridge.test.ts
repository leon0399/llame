import { toolTerminationMessage } from './tool-settlement';
/**
 * Run-event → UI-chunk translator unit tests (#50) — pure state machine.
 */

import { parseJsonEventStream } from '@ai-sdk/provider-utils';
import {
  readUIMessageStream,
  uiMessageChunkSchema,
  type UIMessage,
  type UIMessageChunk,
} from 'ai';
import { afterEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';

import { TenantDbService, type Db } from '../db/tenant-db.service';
import type { ProjectBoundPayload } from './project-selection';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import {
  createRunEventTranslator,
  RunStreamBridgeService,
} from './run-stream-bridge';
import type { Run, RunEvent } from '../db/schema/chats';

afterEach(() => {
  vi.restoreAllMocks();
});

const RUN_ID = '00000000-0000-4000-8000-000000000001';
const CHAT_ID = '00000000-0000-4000-8000-000000000002';
const STREAM_INPUT = { chatId: CHAT_ID, runId: RUN_ID, userId: 'user-1' };

/**
 * A realistic committed `run.project_bound` payload (project-discovery): the
 * frozen selection carries owner-private instructions, so no chunk of the
 * owner's stream may render any field of it.
 */
const PROJECT_BOUND_PAYLOAD = {
  v: 1,
  project: {
    id: '8f2a1f0e-4c94-4f0a-9a10-2b6c8e2d7a11',
    name: 'Private launch review',
    description: 'Internal notes for the launch review.',
    instructions: 'Only mention UNRELEASED-CODENAME when the owner asks.',
    locator: 'projects://8f2a1f0e-4c94-4f0a-9a10-2b6c8e2d7a11',
  },
} as const satisfies ProjectBoundPayload;

const RUN_STARTED_FRAME = `data: ${JSON.stringify({
  type: 'RUN_STARTED',
  threadId: CHAT_ID,
  runId: RUN_ID,
})}\n\n`;

const RUN_FINISHED_FRAME = `data: ${JSON.stringify({
  type: 'RUN_FINISHED',
  threadId: CHAT_ID,
  runId: RUN_ID,
})}\n\n`;

function runEvent(
  sequence: number,
  eventType: string,
  payload: RunEvent['payload'],
): RunEvent {
  return {
    sequence,
    runId: RUN_ID,
    eventType,
    payload,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function bridgeFixture() {
  const db: Db = drizzle.mock();

  const tenantDb = new TenantDbService({
    transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
  });

  vi.spyOn(tenantDb, 'runAs').mockImplementation(
    async <T>(_userId: string, callback: (tx: Db) => Promise<T>) =>
      callback(db),
  );

  return {
    bridge: new RunStreamBridgeService(tenantDb),
    tenantDb,
  };
}

describe('createRunEventTranslator', () => {
  it('emits prelude at most once from translate when the bridge has not called it', () => {
    const t = createRunEventTranslator('run-1');

    expect(t.translate({ eventType: 'run.created', payload: null })).toEqual(
      [],
    );
    expect(t.translate({ eventType: 'run.started', payload: null })).toEqual(
      [],
    );
    expect(t.translate({ eventType: 'model.requested', payload: {} })).toEqual(
      [],
    );

    expect(
      t.translate({ eventType: 'model.delta', payload: { text: 'Hel' } }),
    ).toEqual([
      { type: 'start', messageId: 'run-1' },
      expect.objectContaining({ type: 'text-start', id: 'text-1' }),
      { type: 'text-delta', id: 'text-1', delta: 'Hel' },
    ]);
    expect(
      t.translate({ eventType: 'model.delta', payload: { text: 'lo' } }),
    ).toEqual([{ type: 'text-delta', id: 'text-1', delta: 'lo' }]);

    expect(t.finished()).toBe(false);
    expect(t.translate({ eventType: 'run.completed', payload: null })).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    expect(t.finished()).toBe(true);
  });
  it('projects only generated parts opened in a valid superseded sequence window', () => {
    const t = createRunEventTranslator('run-superseded');
    t.translate({
      eventType: 'model.delta',
      sequence: 2,
      payload: { text: 'kept' },
    });
    t.translate({
      eventType: 'reasoning.delta',
      sequence: 4,
      payload: { text: 'discard', partId: 'adapter-1' },
    });
    expect(
      t.translate({
        eventType: 'model.superseded',
        sequence: 6,
        payload: { fromSequence: 3, step: 1 },
      }),
    ).toEqual([
      { type: 'reasoning-end', id: 'reasoning-1' },
      { type: 'data-superseded', data: { partIds: ['reasoning-1'] } },
    ]);
    expect(
      t.translate({
        eventType: 'model.delta',
        sequence: 7,
        payload: { text: 'retry' },
      }),
    ).toContainEqual(
      expect.objectContaining({ type: 'text-start', id: 'text-2' }),
    );
    expect(
      t.translate({
        eventType: 'model.superseded',
        sequence: 8,
        payload: { fromSequence: 9, step: 2 },
      }),
    ).toEqual([]);
  });
  it('tracks only positive integer part starts inside the superseded window', () => {
    const t = createRunEventTranslator('run-sequence-window');

    const textChunks = t.translate({
      eventType: 'model.delta',
      sequence: 1,
      payload: { text: 'kept text' },
    });

    const allChunks = [
      ...textChunks,
      ...t.translate({
        eventType: 'reasoning.delta',
        sequence: 3,
        payload: { text: 'discarded reasoning', partId: 'reasoning-from' },
      }),
      ...t.translate({
        eventType: 'model.delta',
        sequence: 7,
        payload: { text: 'discarded text' },
      }),
      ...t.translate({
        eventType: 'reasoning.delta',
        sequence: 10,
        payload: { text: 'kept reasoning', partId: 'reasoning-to' },
      }),
      ...t.translate({
        eventType: 'model.delta',
        sequence: 11,
        payload: { text: 'opened beyond the exclusive upper bound' },
      }),
    ];

    // Invalid starts cannot be attached to a later supersession window.
    for (const sequence of [0, -1, 1.5]) {
      const invalid = createRunEventTranslator(`run-invalid-${sequence}`);
      invalid.translate({
        eventType: 'model.delta',
        sequence,
        payload: { text: 'untracked text' },
      });
      invalid.translate({
        eventType: 'reasoning.delta',
        sequence,
        payload: { text: 'untracked reasoning', partId: 'invalid' },
      });
      expect(
        invalid.translate({
          eventType: 'model.superseded',
          sequence: 10,
          payload: { fromSequence: 1, step: 1 },
        }),
      ).not.toContainEqual(
        expect.objectContaining({ type: 'data-superseded' }),
      );
    }

    expect(
      allChunks.flatMap((chunk) =>
        chunk.type === 'text-delta' ? [chunk.delta] : [],
      ),
    ).toEqual([
      'kept text',
      'discarded text',
      'opened beyond the exclusive upper bound',
    ]);
    expect(
      allChunks.flatMap((chunk) =>
        chunk.type === 'reasoning-delta' ? [chunk.delta] : [],
      ),
    ).toEqual(['discarded reasoning', 'kept reasoning']);

    const superseded = t.translate({
      eventType: 'model.superseded',
      sequence: 10,
      payload: { fromSequence: 3, step: 1 },
    });

    expect(superseded).toEqual([
      { type: 'text-end', id: 'text-3' },
      {
        type: 'data-superseded',
        data: { partIds: ['reasoning-1', 'text-2'] },
      },
    ]);

    // Repeating the same window closes no new parts and cannot invent a chunk.
    expect(
      t.translate({
        eventType: 'model.superseded',
        sequence: 10,
        payload: { fromSequence: 3, step: 2 },
      }),
    ).toEqual([]);
  });

  it('prelude() returns start once, so a later translate adds no second start', () => {
    const t = createRunEventTranslator('run-1');

    expect(t.prelude()).toEqual([{ type: 'start', messageId: 'run-1' }]);
    expect(t.prelude()).toEqual([]);
    expect(
      t.translate({ eventType: 'model.delta', payload: { text: 'Hi' } }),
    ).toEqual([
      expect.objectContaining({ type: 'text-start', id: 'text-1' }),
      { type: 'text-delta', id: 'text-1', delta: 'Hi' },
    ]);
    expect(
      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'c1',
          toolName: 'read',
          input: { path: '/tmp/x' },
        },
      }),
    ).not.toContainEqual({ type: 'start', messageId: 'run-1' });
    expect(
      t.translate({ eventType: 'run.completed', payload: null }),
    ).not.toContainEqual({ type: 'start', messageId: 'run-1' });
  });

  it.each([undefined, 'Reading the source file'])(
    'keeps the live step title separate from arguments: %s',
    (intent) => {
      const translator = createRunEventTranslator('intent-run');
      translator.prelude();

      expect(
        translator.translate({
          eventType: 'tool.requested',
          payload: {
            toolCallId: 'intent-call',
            toolName: 'read',
            input: { path: '/work/a.txt' },
            ...(intent !== undefined && { intent }),
          },
        }),
      ).toEqual([
        {
          type: 'tool-input-available',
          toolCallId: 'intent-call',
          toolName: 'read',
          input: { path: '/work/a.txt' },
          dynamic: true,
          ...(intent !== undefined && { intent }),
        },
      ]);
    },
  );

  it('emits no UI chunk for system-origin skill activation', () => {
    const t = createRunEventTranslator('run-activation');

    // Skill activation is llame's own read, not a call the model made, so it
    // has no tool part in the UI. Both events must be inert: a completion chunk
    // without its request would be an orphan the client cannot attach.
    expect(
      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'activation-1',
          toolName: 'read',
          input: { path: 'skill://pdf:raw' },
          origin: 'skill-activation',
        },
      }),
    ).toEqual([]);
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'activation-1',
          toolName: 'read',
          status: 'success',
          output: { status: 'success', content: 'instructions' },
          origin: 'skill-activation',
        },
      }),
    ).toEqual([]);
  });

  it('emits no UI chunk for an instructions-origin system read', () => {
    const t = createRunEventTranslator('run-instructions');

    // The instruction-file reads are llame's own, so they have no tool part
    // in the UI either: both events must be inert.
    expect(
      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'instructions-1',
          toolName: 'read',
          input: { path: '/repo/AGENTS.md:raw:L1-2000' },
          origin: 'instructions',
        },
      }),
    ).toEqual([]);
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'instructions-1',
          toolName: 'read',
          status: 'success',
          output: { status: 'success', content: 'repo rules' },
          origin: 'instructions',
        },
      }),
    ).toEqual([]);
  });

  it('emits no UI chunk for a prompt-import-origin system read', () => {
    const t = createRunEventTranslator('run-prompt-import');

    // The owner's `@path` imports are llame's own reads; the model never asked
    // for them, so the live stream shows no tool part for either event.
    expect(
      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'prompt-import-1',
          toolName: 'read',
          input: { path: '/repo/README.md:30-35' },
          origin: 'prompt-import',
        },
      }),
    ).toEqual([]);
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'prompt-import-1',
          toolName: 'read',
          status: 'success',
          output: { status: 'success', content: 'readme' },
          origin: 'prompt-import',
        },
      }),
    ).toEqual([]);
  });

  it('a run that fails before any delta emits start + error only', () => {
    const t = createRunEventTranslator('run-2');

    expect(
      t.translate({
        eventType: 'run.failed',
        payload: { message: 'model exploded' },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-2' },
      { type: 'error', errorText: 'model exploded' },
    ]);
    expect(t.finished()).toBe(true);
  });

  it('a cancelled run closes any open text part and finishes', () => {
    const t = createRunEventTranslator('run-3');

    t.translate({ eventType: 'model.delta', payload: { text: 'partial' } });
    expect(t.translate({ eventType: 'run.cancelled', payload: null })).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'finish', finishReason: 'stop', cancelled: true },
    ]);
  });

  it('settles an in-flight tool call when the run is cancelled', () => {
    const t = createRunEventTranslator('run-3b');

    t.translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'c1',
        toolName: 'search_conversations',
        input: { query: 'budget' },
      },
    });
    t.translate({
      eventType: 'tool.started',
      payload: { toolCallId: 'c1', toolName: 'search_conversations' },
    });

    // The tool part is open ("running"). Terminating without settling it
    // leaves the UI spinning forever, so the terminal event must close it
    // before finishing.
    expect(t.translate({ eventType: 'run.cancelled', payload: null })).toEqual([
      {
        type: 'tool-output-error',
        toolCallId: 'c1',
        errorText: toolTerminationMessage('cancelled'),
        providerMetadata: { llame: { cancelled: true } },
        dynamic: true,
      },
      { type: 'finish', finishReason: 'stop', cancelled: true },
    ]);
  });

  it.each([
    [
      'a cancelled result the owner interrupt settled',
      true,
      { status: 'error', type: 'cancelled', message: 'stopped' },
      { llame: { cancelled: true, interrupted: true } },
    ],
    [
      'an unknown result the owner interrupt settled',
      true,
      { status: 'error', type: 'outcome_unknown', message: 'unknown' },
      { llame: { interrupted: true } },
    ],
    [
      'a cancelled result no interrupt settled',
      undefined,
      { status: 'error', type: 'cancelled', message: 'stopped' },
      { llame: { cancelled: true } },
    ],
    [
      'a failed result no interrupt settled',
      false,
      { status: 'error', type: 'failed', message: 'broke' },
      undefined,
    ],
  ])('marks %s', (_name, interrupted, output, providerMetadata) => {
    const t = createRunEventTranslator('run-interrupt');
    t.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c1', toolName: 'bash', input: {} },
    });

    const chunks = t.translate({
      eventType: 'tool.completed',
      payload: {
        toolCallId: 'c1',
        toolName: 'bash',
        status: 'error',
        output,
        ...(interrupted !== undefined && { interrupted }),
      },
    });

    expect(chunks.at(-1)).toEqual({
      type: 'tool-output-error',
      toolCallId: 'c1',
      errorText: output.message,
      ...(providerMetadata !== undefined && { providerMetadata }),
      dynamic: true,
    });
  });

  it('survives the AI SDK transport parser and reconstructs a cancelled tool part', async () => {
    const t = createRunEventTranslator('run-transport');

    const chunks = [
      ...t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'transport-call',
          toolName: 'search_conversations',
          input: { query: 'budget' },
        },
      }),
      ...t.translate({ eventType: 'run.cancelled', payload: null }),
    ];

    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);

    const parsed = parseJsonEventStream({
      stream: new Blob(body).stream(),
      schema: uiMessageChunkSchema,
    }).pipeThrough(
      new TransformStream<
        | { success: true; value: UIMessageChunk }
        | { success: false; error: Error },
        UIMessageChunk
      >({
        transform(result, controller) {
          if (!result.success) {
            throw result.error;
          }

          controller.enqueue(result.value);
        },
      }),
    );

    let reconstructed: UIMessage | undefined;

    for await (const message of readUIMessageStream({ stream: parsed })) {
      reconstructed = message;
    }

    expect(reconstructed?.parts).toContainEqual(
      expect.objectContaining({
        type: 'dynamic-tool',
        toolCallId: 'transport-call',
        state: 'output-error',
        resultProviderMetadata: { llame: { cancelled: true } },
      }),
    );
  });

  it.each([
    ['run.expired', toolTerminationMessage('expired')],
    ['run.failed', toolTerminationMessage('failed')],
  ] as const)(
    'settles an in-flight tool call on %s',
    (eventType, errorText) => {
      const t = createRunEventTranslator(`run-3c-${eventType}`);

      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'c9',
          toolName: 'search_conversations',
          input: { query: 'q' },
        },
      });

      expect(
        t.translate({ eventType, payload: { message: 'boom' } }),
      ).toContainEqual({
        type: 'tool-output-error',
        toolCallId: 'c9',
        errorText,
        providerMetadata: { llame: { cancelled: true } },
        dynamic: true,
      });
    },
  );

  it('does not settle a tool call that already completed', () => {
    const t = createRunEventTranslator('run-3d');

    t.translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'c2',
        toolName: 'search_conversations',
        input: {},
      },
    });
    t.translate({
      eventType: 'tool.completed',
      payload: {
        toolCallId: 'c2',
        toolName: 'search_conversations',
        status: 'success',
        output: { status: 'success' },
      },
    });

    // Already settled — the terminal event must not emit a second outcome.
    expect(t.translate({ eventType: 'run.cancelled', payload: null })).toEqual([
      { type: 'finish', finishReason: 'stop', cancelled: true },
    ]);
  });

  it('ignores a late tool.completed after the run already finished', () => {
    const t = createRunEventTranslator('run-3e');

    t.translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'c1',
        toolName: 'search_conversations',
        input: {},
      },
    });
    // Termination settles the call, then the run finishes.
    t.translate({
      eventType: 'tool.completed',
      payload: {
        toolCallId: 'c1',
        toolName: 'search_conversations',
        status: 'error',
        output: { status: 'error', type: 'cancelled', message: 'cancelled' },
      },
    });
    t.translate({ eventType: 'run.cancelled', payload: null });
    expect(t.finished()).toBe(true);

    // A tool that ignored cancellation completes afterwards. Its event must
    // not emit a second outcome for a call the viewer already saw settled.
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'c1',
          toolName: 'search_conversations',
          status: 'success',
          output: { status: 'success', results: [] },
        },
      }),
    ).toEqual([]);
  });

  // 1.7 / 1.8 — the live view and a reload must agree. The translator owns the
  // live half and the part collector owns history; this pins that a call
  // settled by termination is reported by the live stream for every terminal
  // path, so neither surface can silently diverge from the other.
  it.each([
    ['run.cancelled', toolTerminationMessage('cancelled')],
    ['run.expired', toolTerminationMessage('expired')],
    ['run.failed', toolTerminationMessage('failed')],
  ] as const)(
    'reports a settled outcome on the live stream for %s',
    (eventType, errorText) => {
      const t = createRunEventTranslator(`parity-${eventType}`);

      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'c1',
          toolName: 'search_conversations',
          input: { query: 'q' },
        },
      });
      t.translate({
        eventType: 'tool.started',
        payload: { toolCallId: 'c1', toolName: 'search_conversations' },
      });

      const chunks = t.translate({ eventType, payload: { message: 'x' } });

      const outcome = chunks.filter(
        (c) => 'toolCallId' in c && c.toolCallId === 'c1',
      );

      // Exactly one outcome, and it names the terminal path — not a generic
      // failure, which is what an audit would need to tell them apart.
      expect(outcome).toEqual([
        {
          type: 'tool-output-error',
          toolCallId: 'c1',
          errorText,
          providerMetadata: { llame: { cancelled: true } },
          dynamic: true,
        },
      ]);
    },
  );

  it('translates valid retry notices and rejects malformed retry fields', () => {
    const t = createRunEventTranslator('run-retrying');
    expect(
      t.translate({
        eventType: 'model.retrying',
        payload: { code: 'rate_limited', retry: 2, delayMs: 500 },
      }),
    ).toContainEqual({
      type: 'data-model-retrying',
      data: { code: 'rate_limited', retry: 2, delayMs: 500 },
    });

    for (const payload of [
      { code: 42, retry: 2, delayMs: 500 },
      { code: 'rate_limited', retry: 0, delayMs: 500 },
      { code: 'rate_limited', retry: 2, delayMs: -1 },
      { code: 'rate_limited', retry: 2.5, delayMs: 500 },
      { code: 'rate_limited', retry: 2, delayMs: '500' },
      { code: 'rate_limited', retry: 2 },
      null,
    ]) {
      expect(t.translate({ eventType: 'model.retrying', payload })).toEqual([]);
    }
  });

  it('keeps resumed text after the retry notice through the UI stream parser', async () => {
    const t = createRunEventTranslator('run-retrying-transport');

    const chunks = [
      ...t.translate({
        eventType: 'model.delta',
        payload: { text: 'prefix' },
      }),
      ...t.translate({
        eventType: 'model.retrying',
        payload: { code: 'server_error', retry: 1, delayMs: 750 },
      }),
      ...t.translate({
        eventType: 'model.delta',
        payload: { text: 'recovered' },
      }),
      ...t.translate({ eventType: 'run.completed', payload: null }),
    ];

    const parsed = parseJsonEventStream({
      stream: new Blob(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
      ).stream(),
      schema: uiMessageChunkSchema,
    }).pipeThrough(
      new TransformStream<
        | { success: true; value: UIMessageChunk }
        | { success: false; error: Error },
        UIMessageChunk
      >({
        transform(result, controller) {
          if (!result.success) throw result.error;
          controller.enqueue(result.value);
        },
      }),
    );

    let reconstructed: UIMessage | undefined;

    for await (const message of readUIMessageStream({ stream: parsed })) {
      reconstructed = message;
    }

    expect(reconstructed?.parts).toEqual([
      expect.objectContaining({ type: 'text', text: 'prefix' }),
      {
        type: 'data-model-retrying',
        data: { code: 'server_error', retry: 1, delayMs: 750 },
      },
      expect.objectContaining({ type: 'text', text: 'recovered' }),
    ]);
  });

  it('does not close open model parts for an invalid retry notice', () => {
    const translator = createRunEventTranslator('run-invalid-retrying');
    translator.translate({
      eventType: 'model.delta',
      payload: { text: 'prefix' },
    });

    expect(
      translator.translate({
        eventType: 'model.retrying',
        payload: { code: 'server_error', retry: 0, delayMs: 750 },
      }),
    ).toEqual([]);
    expect(
      translator.translate({
        eventType: 'model.delta',
        payload: { text: 'suffix' },
      }),
    ).toEqual([{ type: 'text-delta', id: 'text-1', delta: 'suffix' }]);
  });

  it('closes reasoning before a retry notice', () => {
    const translator = createRunEventTranslator('run-retrying-reasoning');
    translator.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'thought', partId: 'wire-1' },
    });

    expect(
      translator.translate({
        eventType: 'model.retrying',
        payload: { code: 'server_error', retry: 1, delayMs: 750 },
      }),
    ).toEqual([
      { type: 'reasoning-end', id: 'reasoning-1' },
      {
        type: 'data-model-retrying',
        data: { code: 'server_error', retry: 1, delayMs: 750 },
      },
    ]);
  });

  it('ignores empty or malformed delta payloads', () => {
    const t = createRunEventTranslator('run-4');

    expect(
      t.translate({ eventType: 'model.delta', payload: { text: '' } }),
    ).toEqual([]);
    expect(t.translate({ eventType: 'model.delta', payload: null })).toEqual(
      [],
    );
  });

  it('translates reasoning then answer as ordered parts (reasoning closes before text)', () => {
    const t = createRunEventTranslator('run-6');

    expect(
      t.translate({
        eventType: 'reasoning.delta',
        payload: { text: 'let me think ' },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-6' },
      expect.objectContaining({ type: 'reasoning-start', id: 'reasoning-1' }),
      { type: 'reasoning-delta', id: 'reasoning-1', delta: 'let me think ' },
    ]);

    // A text delta closes the open reasoning part, then opens the answer part.
    expect(
      t.translate({
        eventType: 'model.delta',
        payload: { text: 'The answer.' },
      }),
    ).toEqual([
      { type: 'reasoning-end', id: 'reasoning-1' },
      expect.objectContaining({ type: 'text-start', id: 'text-1' }),
      { type: 'text-delta', id: 'text-1', delta: 'The answer.' },
    ]);

    expect(t.translate({ eventType: 'run.completed', payload: null })).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'finish', finishReason: 'stop' },
    ]);
  });

  it('re-opens a fresh reasoning part after text (think → answer → think)', () => {
    const t = createRunEventTranslator('run-7');
    t.translate({ eventType: 'reasoning.delta', payload: { text: 'a' } }); // reasoning-1
    t.translate({ eventType: 'model.delta', payload: { text: 'b' } }); // closes r-1, opens text-1
    // reasoning again → closes text-1, opens reasoning-2 (distinct id).
    expect(
      t.translate({ eventType: 'reasoning.delta', payload: { text: 'c' } }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      expect.objectContaining({ type: 'reasoning-start', id: 'reasoning-2' }),
      { type: 'reasoning-delta', id: 'reasoning-2', delta: 'c' },
    ]);
  });

  it('opens a new UI reasoning part when a reasoning.delta changes its partId', () => {
    const t = createRunEventTranslator('run-identity');

    expect(
      t.translate({
        eventType: 'reasoning.delta',
        payload: { text: '**Investigating**', partId: 'rs_1:0' },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-identity' },
      expect.objectContaining({ type: 'reasoning-start', id: 'reasoning-1' }),
      {
        type: 'reasoning-delta',
        id: 'reasoning-1',
        delta: '**Investigating**',
      },
    ]);

    // The UI id stays llame-owned (a wire can reuse one adapter id for
    // several parts), but the boundary matches the persisted one.
    expect(
      t.translate({
        eventType: 'reasoning.delta',
        payload: { text: '**Inspecting**', partId: 'rs_1:1' },
      }),
    ).toEqual([
      { type: 'reasoning-end', id: 'reasoning-1' },
      expect.objectContaining({ type: 'reasoning-start', id: 'reasoning-2' }),
      { type: 'reasoning-delta', id: 'reasoning-2', delta: '**Inspecting**' },
    ]);
  });

  it('opens a new UI text part when a text.delta changes its partId', () => {
    const t = createRunEventTranslator('run-text-identity');

    expect(
      t.translate({
        eventType: 'model.delta',
        payload: { text: 'The answer', partId: '0:msg_1' },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-text-identity' },
      expect.objectContaining({ type: 'text-start', id: 'text-1' }),
      { type: 'text-delta', id: 'text-1', delta: 'The answer' },
    ]);

    // Two defined ids that differ name different parts even while the wire is
    // still inside the same step.
    expect(
      t.translate({
        eventType: 'model.delta',
        payload: { text: ' continues', partId: '0:msg_1#1' },
      }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      expect.objectContaining({ type: 'text-start', id: 'text-2' }),
      { type: 'text-delta', id: 'text-2', delta: ' continues' },
    ]);
  });

  it('keeps one UI reasoning part for a constant partId and an absent one', () => {
    const t = createRunEventTranslator('run-constant-id');
    t.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'a', partId: 'reasoning-0' },
    });

    // Same constant id (the compatible wire's shape) appends.
    expect(
      t.translate({
        eventType: 'reasoning.delta',
        payload: { text: 'b', partId: 'reasoning-0' },
      }),
    ).toEqual([{ type: 'reasoning-delta', id: 'reasoning-1', delta: 'b' }]);

    // An absent id is "no information": append, and do not forget the id.
    expect(
      t.translate({ eventType: 'reasoning.delta', payload: { text: 'c' } }),
    ).toEqual([{ type: 'reasoning-delta', id: 'reasoning-1', delta: 'c' }]);
    expect(
      t.translate({
        eventType: 'reasoning.delta',
        payload: { text: 'd', partId: 'reasoning-0' },
      }),
    ).toEqual([{ type: 'reasoning-delta', id: 'reasoning-1', delta: 'd' }]);
  });

  it('re-opens a fresh UI reasoning part after a tool under a repeated partId', () => {
    const t = createRunEventTranslator('run-tool-split');
    t.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'before', partId: 'reasoning-0' },
    });
    t.translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'c1',
        toolName: 'search_conversations',
        input: { query: 'q' },
      },
    });

    // The tool part closed the reasoning part, so the same adapter id opens a
    // fresh UI part — occurrence order, not hoisting (D8 rule (a)).
    expect(
      t.translate({
        eventType: 'reasoning.delta',
        payload: { text: 'after', partId: 'reasoning-0' },
      }),
    ).toEqual([
      expect.objectContaining({ type: 'reasoning-start', id: 'reasoning-2' }),
      { type: 'reasoning-delta', id: 'reasoning-2', delta: 'after' },
    ]);
  });

  it('a reasoning-only run closes the reasoning part on terminal', () => {
    const t = createRunEventTranslator('run-8');
    t.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'thinking' },
    });
    expect(t.translate({ eventType: 'run.completed', payload: null })).toEqual([
      { type: 'reasoning-end', id: 'reasoning-1' },
      { type: 'finish', finishReason: 'stop' },
    ]);
  });

  it('keeps the original tool output while omitting consumed job notice ids from live chunks', () => {
    const t = createRunEventTranslator('run-notices');
    const output = { status: 'success', content: 'Job finished.' };

    const chunks = t.translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'call-notice',
        toolName: 'wait',
        input: { jobs: ['job-1'] },
      },
    });

    chunks.push(
      ...t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'call-notice',
          toolName: 'wait',
          status: 'success',
          output,
          consumedJobNoticeIds: ['delivery-1'],
        },
      }),
    );

    expect(
      chunks.find((chunk) => chunk.type === 'tool-output-available'),
    ).toEqual({
      type: 'tool-output-available',
      toolCallId: 'call-notice',
      output,
      dynamic: true,
    });
    expect(JSON.stringify(chunks)).not.toContain('consumedJobNoticeIds');
  });

  it('translates a tool call between text into ordered parts (text → tool → text)', () => {
    const t = createRunEventTranslator('run-9');

    // Pre-tool text → text-1.
    expect(
      t.translate({
        eventType: 'model.delta',
        payload: { text: 'Let me check ' },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-9' },
      expect.objectContaining({ type: 'text-start', id: 'text-1' }),
      { type: 'text-delta', id: 'text-1', delta: 'Let me check ' },
    ]);

    // tool.requested closes the open text part, then opens the tool part.
    expect(
      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'c1',
          toolName: 'search_conversations',
          input: { query: 'budget' },
        },
      }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      {
        type: 'tool-input-available',
        toolCallId: 'c1',
        toolName: 'search_conversations',
        input: { query: 'budget' },
        dynamic: true,
      },
    ]);

    // tool.started has no UI representation of its own (the part is
    // already "running" from tool-input-available above).
    expect(
      t.translate({
        eventType: 'tool.started',
        payload: { toolCallId: 'c1', toolName: 'search_conversations' },
      }),
    ).toEqual([]);

    // tool.completed → output, correlated by toolCallId.
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'c1',
          toolName: 'search_conversations',
          status: 'success',
          output: { status: 'success', results: [] },
        },
      }),
    ).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'c1',
        output: { status: 'success', results: [] },
        dynamic: true,
      },
    ]);

    // Post-tool text is a NEW part (text-2), not merged into text-1.
    expect(
      t.translate({
        eventType: 'model.delta',
        payload: { text: 'It is time.' },
      }),
    ).toEqual([
      expect.objectContaining({ type: 'text-start', id: 'text-2' }),
      { type: 'text-delta', id: 'text-2', delta: 'It is time.' },
    ]);

    expect(t.translate({ eventType: 'run.completed', payload: null })).toEqual([
      { type: 'text-end', id: 'text-2' },
      { type: 'finish', finishReason: 'stop' },
    ]);
  });

  it('surfaces model.completed telemetry as a non-terminal message-metadata chunk, closing text early so run.completed does not double-close it', () => {
    const t = createRunEventTranslator('run-6');

    const telemetry = {
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      costUsd: 0.0001,
      latencyMs: 900,
      modelId: 'system:openai:gpt-4o-mini',
      status: 'completed',
    };

    t.translate({ eventType: 'model.delta', payload: { text: 'Hi' } });
    expect(
      t.translate({
        eventType: 'model.completed',
        payload: { usage: {}, finishReason: 'stop', telemetry },
      }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'message-metadata', messageMetadata: { usage: telemetry } },
    ]);
    expect(t.finished()).toBe(false);

    // run.completed's own text-end is a no-op — model.completed already closed it.
    expect(t.translate({ eventType: 'run.completed', payload: null })).toEqual([
      { type: 'finish', finishReason: 'stop' },
    ]);
    expect(t.finished()).toBe(true);
  });

  it('emits message-metadata with no text-end when no text ever started', () => {
    const t = createRunEventTranslator('run-7');

    const telemetry = {
      totalTokens: 0,
      modelId: 'system:openai:gpt-4o-mini',
      status: 'completed',
    };

    expect(
      t.translate({
        eventType: 'model.completed',
        payload: { usage: {}, finishReason: 'stop', telemetry },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-7' },
      { type: 'message-metadata', messageMetadata: { usage: telemetry } },
    ]);
    expect(t.finished()).toBe(false);
  });

  it('ignores a model.completed without telemetry (legacy events)', () => {
    const t = createRunEventTranslator('run-8');

    expect(
      t.translate({
        eventType: 'model.completed',
        payload: { usage: {}, finishReason: 'stop' },
      }),
    ).toEqual([]);
    expect(t.finished()).toBe(false);
  });

  it('a tool call before any text emits start + tool part (no dangling text-end)', () => {
    const t = createRunEventTranslator('run-10');

    expect(
      t.translate({
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'c9',
          toolName: 'search_conversations',
          input: {},
        },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-10' },
      {
        type: 'tool-input-available',
        toolCallId: 'c9',
        toolName: 'search_conversations',
        input: {},
        dynamic: true,
      },
    ]);
  });

  it('drops tool events missing their correlation id', () => {
    const t = createRunEventTranslator('run-11');
    expect(
      t.translate({ eventType: 'tool.requested', payload: { toolName: 'x' } }),
    ).toEqual([]);
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: { status: 'success' },
      }),
    ).toEqual([]);
  });

  it('a structured tool error maps to tool-output-error, not tool-output-available (so the live view shows an error, not "done")', () => {
    const t = createRunEventTranslator('run-12');
    t.translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'c2',
        toolName: 'search_conversations',
        input: {},
      },
    });
    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'c2',
          toolName: 'search_conversations',
          status: 'error',
          output: { status: 'error', type: 'timeout', message: 'timed out' },
        },
      }),
    ).toContainEqual({
      type: 'tool-output-error',
      toolCallId: 'c2',
      errorText: 'timed out',
      dynamic: true,
    });
  });

  it('a step-cap event emits a data-cap-notice chunk, closing any open text part first', () => {
    const t = createRunEventTranslator('run-13');
    t.translate({ eventType: 'model.delta', payload: { text: 'partial' } });
    expect(
      t.translate({
        eventType: 'run.step_cap_reached',
        payload: { stepsUsed: 8, maxSteps: 8 },
      }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'data-cap-notice', data: { stepsUsed: 8, maxSteps: 8 } },
    ]);
  });

  it('streams a compaction failure as a persisted live-reply part', () => {
    const t = createRunEventTranslator('run-15');
    t.translate({ eventType: 'model.delta', payload: { text: 'answer' } });

    expect(
      t.translate({ eventType: 'run.compaction_failed', payload: {} }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'data-compaction-failed', data: {} },
    ]);
  });

  it('streams a disabled compaction note as a persisted live-reply part', () => {
    const t = createRunEventTranslator('run-16');
    t.translate({ eventType: 'model.delta', payload: { text: 'answer' } });

    expect(
      t.translate({ eventType: 'run.compaction_disabled', payload: {} }),
    ).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'data-compaction-disabled', data: {} },
    ]);
  });

  it('drops a step-cap event missing its numeric fields', () => {
    const t = createRunEventTranslator('run-14');
    expect(
      t.translate({ eventType: 'run.step_cap_reached', payload: {} }),
    ).toEqual([]);
  });

  it('accepts a committed Project selection between real parts without any UI output or state change', () => {
    const selection = {
      eventType: 'run.project_bound',
      payload: PROJECT_BOUND_PAYLOAD,
    };

    // The event contributes no chunk at all — not even the stream prelude —
    // and it is not treated as the end of the Run.
    const bare = createRunEventTranslator('run-project');
    expect(bare.translate(selection)).toEqual([]);
    expect(bare.finished()).toBe(false);

    // The same Run streamed with a selection event before every real event
    // must produce exactly the chunks of the stream that never saw one, so the
    // event neither starts nor closes a text, reasoning, or tool part.
    const control = createRunEventTranslator('run-project');
    const observed = createRunEventTranslator('run-project');
    const expected: Array<unknown> = [];
    const actual: Array<unknown> = [];

    const realEvents = [
      { eventType: 'run.started', payload: null },
      { eventType: 'model.delta', payload: { text: 'Checking' } },
      {
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'call-1',
          toolName: 'read',
          input: { path: 'README.md' },
        },
      },
      {
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'call-1',
          toolName: 'read',
          status: 'success',
          output: { status: 'success', text: 'body' },
        },
      },
      {
        eventType: 'reasoning.delta',
        payload: { text: 'Second look', partId: 'r-1' },
      },
      { eventType: 'model.delta', payload: { text: 'Answer' } },
    ] as const;

    for (const event of realEvents) {
      expected.push(...control.translate(event));
      expect(observed.translate(selection)).toEqual([]);
      actual.push(...observed.translate(event));
    }

    expect(actual).toEqual(expected);
    expect(observed.finished()).toBe(false);
    expect(observed.translate(selection)).toEqual([]);

    const terminal = { eventType: 'run.completed', payload: null };

    expected.push(...control.translate(terminal));
    actual.push(...observed.translate(terminal));

    expect(actual).toEqual(expected);
    expect(observed.finished()).toBe(true);

    // The consumer-visible shape survives the interleaved events: the answer
    // opens a second text part after the tool and reasoning, and the terminal
    // closes it.
    expect(actual).toContainEqual({
      type: 'text-delta',
      id: 'text-2',
      delta: 'Answer',
    });
    expect(actual).toContainEqual({ type: 'text-end', id: 'text-2' });
    expect(actual).toContainEqual({ type: 'finish', finishReason: 'stop' });

    const serialized = JSON.stringify(actual);

    for (const value of Object.values(PROJECT_BOUND_PAYLOAD.project)) {
      expect(serialized).not.toContain(value);
    }
  });
});

describe('RunStreamBridgeService', () => {
  it('replays terminal run events as a complete AG-UI stream', async () => {
    const events = [
      runEvent(1, 'model.delta', { text: 'answer' }),
      runEvent(2, 'run.completed', null),
    ];

    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue(events);

    const { bridge } = bridgeFixture();

    const response = bridge.createUiMessageStreamResponse(STREAM_INPUT);

    const body = await response.text();

    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(body.startsWith(RUN_STARTED_FRAME)).toBe(true);
    expect(body).toContain('"type":"TEXT_MESSAGE_CONTENT"');
    expect(body).toContain('"delta":"answer"');
    expect(body.endsWith(RUN_FINISHED_FRAME)).toBe(true);
    expect(listByRunId).toHaveBeenCalledWith(RUN_ID, 'user-1', {
      afterSequence: 0,
    });
  });

  it('A live client sees the delivery', async () => {
    // One poll returns the delivery and the next segment's first delta: the
    // stream of the first segment must end at the delivery.
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      runEvent(1, 'model.delta', { text: 'first' }),
      runEvent(2, 'run.delivered', { messageId: 'delivered-message' }),
      runEvent(3, 'model.delta', { text: 'second' }),
    ]);
    const { bridge } = bridgeFixture();

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    const messageId = `${RUN_ID}:text-1`;

    const frames = [
      { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: 'first' },
      { type: 'TEXT_MESSAGE_END', messageId },
      {
        type: 'CUSTOM',
        name: 'llame.run-delivered',
        value: { messageId: 'delivered-message' },
      },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`);

    expect(body).toBe(
      `${RUN_STARTED_FRAME}${frames.join('')}${RUN_FINISHED_FRAME}`,
    );
  });

  it('A resume after a delivery replays only the current segment', async () => {
    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue([
        runEvent(3, 'model.delta', { text: 'second' }),
        runEvent(4, 'run.completed', null),
      ]);

    const { bridge } = bridgeFixture();

    const body = await bridge
      .createUiMessageStreamResponse({ ...STREAM_INPUT, afterSequence: 2 })
      .text();

    // The Run id leads the stream, as on any resume, and the replay starts
    // after the latest delivery.
    expect(body.startsWith(RUN_STARTED_FRAME)).toBe(true);
    expect(body).toContain('"delta":"second"');
    expect(body).not.toContain('llame.run-delivered');
    expect(listByRunId).toHaveBeenCalledWith(RUN_ID, 'user-1', {
      afterSequence: 2,
    });
  });

  it('emits start before the first poll and never emits a second start', async () => {
    let polls = 0;
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockImplementation(
      () => {
        polls += 1;

        if (polls === 1) {
          return Promise.resolve([runEvent(1, 'run.created', null)]);
        }

        return Promise.resolve([
          runEvent(2, 'model.delta', { text: 'Hi' }),
          runEvent(3, 'run.completed', null),
        ]);
      },
    );
    const { bridge } = bridgeFixture();

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    expect(body.startsWith(RUN_STARTED_FRAME)).toBe(true);
    expect(body.match(/"type":"RUN_STARTED"/g)).toHaveLength(1);
    expect(body).toContain('"delta":"Hi"');
    expect(body.endsWith(RUN_FINISHED_FRAME)).toBe(true);
  });

  it('stops when the run is terminal but has no terminal event', async () => {
    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue([]);

    const findById = vi
      .spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValue({
        workspacePin: null,
        id: RUN_ID,
        kind: 'turn',
        origin: 'owner',
        chatId: '00000000-0000-4000-8000-000000000002',
        messageId: null,
        userId: 'user-1',
        modelId: 'model-1',
        selector: 'model-1',
        activeAttemptId: null,
        completedAttemptId: null,
        turnToolAvailability: null,
        status: 'completed',
        workerId: null,
        cancelRequestedAt: null,
        error: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        startedAt: null,
        finishedAt: null,
        wakeGeneration: 0,
        currentJobId: null,
        awaiting: null,
        effort: null,
        selectedEffort: null,
        selectionRevision: null,
        permissionMode: 'default' as const,
        followUpAction: null,
        sourceRunId: null,
      });

    const { bridge } = bridgeFixture();

    const response = bridge.createUiMessageStreamResponse(STREAM_INPUT);

    await expect(response.text()).resolves.toBe(RUN_STARTED_FRAME);
    // The pass that saw no events, then the re-drain after the terminal row.
    expect(listByRunId).toHaveBeenCalledTimes(2);
    expect(findById).toHaveBeenCalledWith(RUN_ID, 'user-1');
  });

  it('emits the terminal event that commits between the drain and the row read', async () => {
    // The pickup-cancel transaction commits after the first drain read no
    // events but before the row read, which then already sees `cancelled`.
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce([])
      .mockResolvedValue([runEvent(1, 'run.cancelled', null)]);
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      workspacePin: null,
      id: RUN_ID,
      kind: 'turn',
      origin: 'owner',
      chatId: '00000000-0000-4000-8000-000000000002',
      messageId: null,
      userId: 'user-1',
      modelId: 'model-1',
      selector: 'model-1',
      activeAttemptId: null,
      completedAttemptId: null,
      turnToolAvailability: null,
      status: 'cancelled',
      workerId: null,
      cancelRequestedAt: new Date('2026-01-01T00:00:00.000Z'),
      error: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      startedAt: null,
      finishedAt: new Date('2026-01-01T00:00:00.000Z'),
      wakeGeneration: 0,
      currentJobId: null,
      awaiting: null,
      effort: null,
      selectedEffort: null,
      selectionRevision: null,
      permissionMode: 'default' as const,
      followUpAction: null,
      sourceRunId: null,
    });
    const { bridge } = bridgeFixture();

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    const terminal = body.trim().split('\n\n').at(-1)?.slice('data: '.length);

    expect(JSON.parse(terminal ?? '')).toMatchObject({
      type: 'RUN_FINISHED',
      outcome: { type: 'cancelled' },
    });
  });

  it('keeps a quiet, still-executing run open instead of ending its stream', async () => {
    // A long turn: the first three polls find no events at all (the worker is
    // thinking, or a tool call is running), the last streams and completes.
    // Elapsed time alone must never end the stream — the old wall-clock window
    // cut exactly this case off with a `Stream window elapsed` error. The clock
    // steps 5s per read, so the first two polls sit below the keepalive
    // interval, the third lands exactly on it, and the exact count below pins
    // both that boundary and the direction of the elapsed-time arithmetic.
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5000));

    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([runEvent(1, 'run.completed', null)]);

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      workspacePin: null,
      id: RUN_ID,
      kind: 'turn',
      origin: 'owner',
      chatId: '00000000-0000-4000-8000-000000000002',
      messageId: null,
      userId: 'user-1',
      modelId: 'model-1',
      selector: 'model-1',
      activeAttemptId: null,
      completedAttemptId: null,
      turnToolAvailability: null,
      status: 'running_model',
      workerId: null,
      cancelRequestedAt: null,
      error: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      startedAt: null,
      finishedAt: null,
      wakeGeneration: 0,
      currentJobId: null,
      awaiting: null,
      effort: null,
      selectedEffort: null,
      selectionRevision: null,
      permissionMode: 'default' as const,
      followUpAction: null,
      sourceRunId: null,
    });
    const { bridge } = bridgeFixture();

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    // One comment across the quiet stretch, not one per poll, and everything
    // the run produced still reaches the client before its own terminal chunk.
    expect(body.match(/: keepalive\n\n/g)).toHaveLength(1);
    expect(body).not.toContain('Stream window elapsed');
    expect(body.endsWith(RUN_FINISHED_FRAME)).toBe(true);
    expect(listByRunId).toHaveBeenCalledTimes(4);
  });
  it('closes a quota-waiting stream when cancelled during its poll delay', async () => {
    const firstPoll = Promise.withResolvers<void>();
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue(
      [],
    );
    vi.spyOn(RunsRepository.prototype, 'findById').mockImplementation(() => {
      firstPoll.resolve();

      return Promise.resolve({
        workspacePin: null,
        id: RUN_ID,
        kind: 'turn',
        origin: 'owner',
        chatId: '00000000-0000-4000-8000-000000000002',
        messageId: null,
        userId: 'user-1',
        modelId: 'model-1',
        selector: 'model-1',
        activeAttemptId: null,
        completedAttemptId: null,
        turnToolAvailability: null,
        status: 'awaiting_quota',
        workerId: null,
        cancelRequestedAt: null,
        error: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        startedAt: null,
        finishedAt: null,
        wakeGeneration: 3,
        currentJobId: 'quota-wake-job',
        awaiting: {
          kind: 'quota',
          failureClass: 'quota_exhausted',
          resetsAt: '2026-11-19T14:00:00.000Z',
          wakeAt: '2026-11-19T14:01:00.000Z',
          resumeAt: 'request',
          waitCount: 1,
        },
        effort: null,
        selectedEffort: null,
        selectionRevision: null,
        permissionMode: 'default',
        followUpAction: null,
        sourceRunId: null,
      });
    });
    const controller = new AbortController();
    const { bridge } = bridgeFixture();

    const body = bridge
      .createUiMessageStreamResponse({
        ...STREAM_INPUT,
        abortSignal: controller.signal,
      })
      .text();

    try {
      await firstPoll.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort();
      expect(
        await Promise.race([
          body.then(() => true),
          new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
        ]),
      ).toBe(true);
      expect(await body).toBe(RUN_STARTED_FRAME);
    } finally {
      controller.abort();
      await body;
    }
  });

  it('closes without output when the client aborts before polling', async () => {
    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue([]);

    const controller = new AbortController();
    controller.abort();
    const { bridge } = bridgeFixture();

    const response = bridge.createUiMessageStreamResponse({
      ...STREAM_INPUT,
      abortSignal: controller.signal,
    });

    await expect(response.text()).resolves.toBe(RUN_STARTED_FRAME);
    expect(listByRunId).not.toHaveBeenCalled();
  });
});

describe('createRunEventTranslator part identity and error text', () => {
  it('never carries reasoning provider metadata into the UI chunk stream', () => {
    const build = () => {
      const t = createRunEventTranslator('run-1');
      t.translate({ eventType: 'run.started', payload: null });

      return t;
    };

    const plain = build();
    const withMetadata = build();

    const metadata = {
      openai: { itemId: 'rs_1', reasoningEncryptedContent: 'enc-1' },
    };

    const plainChunks = plain.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'think', partId: 'rs_1:0' },
    });

    const metadataChunks = withMetadata.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'think', partId: 'rs_1:0', providerMetadata: metadata },
    });

    // The metadata is provider plumbing the browser must never receive: the
    // chunks (and therefore the part boundaries) are identical either way.
    expect(metadataChunks).toEqual(plainChunks);
    expect(JSON.stringify(metadataChunks)).not.toContain('itemId');

    // A metadata-only event (the adapter's reasoning END, which carries no
    // delta text) emits nothing and moves no boundary.
    expect(
      withMetadata.translate({
        eventType: 'reasoning.delta',
        payload: { partId: 'rs_1:1', providerMetadata: metadata },
      }),
    ).toEqual([]);

    // The stream that saw the metadata-only event keeps the exact boundaries
    // of the one that never did: a changed adapter id still opens its own part.
    const nextPlain = plain.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'more', partId: 'rs_1:1' },
    });

    const nextWithMetadata = withMetadata.translate({
      eventType: 'reasoning.delta',
      payload: { text: 'more', partId: 'rs_1:1' },
    });

    expect(nextWithMetadata).toEqual(nextPlain);
    expect(nextWithMetadata).toContainEqual({
      type: 'reasoning-delta',
      id: 'reasoning-2',
      delta: 'more',
    });
  });

  it('never carries text or tool-call provider metadata into the UI chunk stream', () => {
    const build = () => {
      const t = createRunEventTranslator('run-1');
      t.translate({ eventType: 'run.started', payload: null });

      return t;
    };

    const metadata = { openai: { itemId: 'msg_1' } };

    // A metadata-only `model.delta` (a text part's start) emits nothing: the
    // browser receives neither the opaque value nor a boundary it did not
    // already see (design A7).
    expect(
      build().translate({
        eventType: 'model.delta',
        payload: { partId: '0:msg_1', providerMetadata: metadata },
      }),
    ).toEqual([]);

    const plain = build().translate({
      eventType: 'model.delta',
      payload: { text: 'answer', partId: '0:msg_1' },
    });

    const withMetadata = build().translate({
      eventType: 'model.delta',
      payload: {
        text: 'answer',
        partId: '0:msg_1',
        providerMetadata: metadata,
      },
    });

    expect(withMetadata).toEqual(plain);
    expect(JSON.stringify(withMetadata)).not.toContain('itemId');

    // The tool-call metadata rides the request event, which the bridge renders
    // without it.
    const callChunks = build().translate({
      eventType: 'tool.requested',
      payload: {
        toolCallId: 'call-1',
        toolName: 'echo',
        input: {},
        providerMetadata: metadata,
      },
    });

    expect(JSON.stringify(callChunks)).not.toContain('itemId');
  });

  it('uses a generic error text only when the tool output carries none', () => {
    const withMessage = createRunEventTranslator('run-1');
    withMessage.translate({ eventType: 'run.started', payload: null });
    withMessage.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c1', toolName: 'demo', input: {} },
    });
    expect(
      withMessage.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'c1',
          toolName: 'demo',
          status: 'error',
          output: { status: 'error', type: 'failed', message: 'disk full' },
        },
      }),
    ).toContainEqual({
      type: 'tool-output-error',
      toolCallId: 'c1',
      errorText: 'disk full',
      dynamic: true,
    });

    const withoutMessage = createRunEventTranslator('run-1');
    withoutMessage.translate({ eventType: 'run.started', payload: null });
    withoutMessage.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c2', toolName: 'demo', input: {} },
    });
    expect(
      withoutMessage.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'c2',
          toolName: 'demo',
          status: 'error',
          output: { status: 'error', type: 'failed' },
        },
      }),
    ).toContainEqual({
      type: 'tool-output-error',
      toolCallId: 'c2',
      errorText: 'The tool failed.',
      dynamic: true,
    });
  });

  it('marks only a cancellation with the cancelled provider metadata', () => {
    const t = createRunEventTranslator('run-1');
    t.translate({ eventType: 'run.started', payload: null });
    t.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c1', toolName: 'demo', input: {} },
    });

    expect(
      t.translate({
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'c1',
          toolName: 'demo',
          status: 'error',
          output: {
            status: 'error',
            type: 'cancelled',
            message: 'stopped',
          },
        },
      }),
    ).toContainEqual({
      type: 'tool-output-error',
      toolCallId: 'c1',
      errorText: 'stopped',
      providerMetadata: { llame: { cancelled: true } },
      dynamic: true,
    });
  });

  it('distinguishes a cancelled run from a failed one when settling open tools', () => {
    const cancelled = createRunEventTranslator('run-1');
    cancelled.translate({ eventType: 'run.started', payload: null });
    cancelled.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c1', toolName: 'demo', input: {} },
    });
    expect(
      cancelled.translate({ eventType: 'run.cancelled', payload: null }),
    ).toContainEqual({
      type: 'tool-output-error',
      toolCallId: 'c1',
      errorText: toolTerminationMessage('cancelled'),
      providerMetadata: { llame: { cancelled: true } },
      dynamic: true,
    });

    const completed = createRunEventTranslator('run-1');
    completed.translate({ eventType: 'run.started', payload: null });
    completed.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c2', toolName: 'demo', input: {} },
    });
    expect(
      completed.translate({ eventType: 'run.completed', payload: null }),
    ).toContainEqual({
      type: 'tool-output-error',
      toolCallId: 'c2',
      errorText: toolTerminationMessage('failed'),
      providerMetadata: { llame: { cancelled: true } },
      dynamic: true,
    });
  });

  it('falls back to a generic run-failure message when the event carries none', () => {
    const withMessage = createRunEventTranslator('run-1');
    withMessage.translate({ eventType: 'run.started', payload: null });
    expect(
      withMessage.translate({
        eventType: 'run.failed',
        payload: { message: 'provider exploded' },
      }),
    ).toContainEqual({ type: 'error', errorText: 'provider exploded' });

    const withoutMessage = createRunEventTranslator('run-1');
    withoutMessage.translate({ eventType: 'run.started', payload: null });
    expect(
      withoutMessage.translate({ eventType: 'run.expired', payload: null }),
    ).toContainEqual({ type: 'error', errorText: 'Run failed.' });
  });

  it('emits nothing for a lifecycle event with no UI representation', () => {
    const t = createRunEventTranslator('run-1');
    t.translate({ eventType: 'run.started', payload: null });
    t.translate({
      eventType: 'tool.requested',
      payload: { toolCallId: 'c1', toolName: 'demo', input: {} },
    });

    expect(
      t.translate({
        eventType: 'tool.started',
        payload: { toolCallId: 'c1', toolName: 'demo' },
      }),
    ).toEqual([]);
    expect(
      t.translate({ eventType: 'model.requested', payload: { modelId: 'm' } }),
    ).toEqual([]);
  });
});

describe('RunStreamBridgeService response contract', () => {
  it('sets the SSE headers on the response', () => {
    const { bridge } = bridgeFixture();
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      runEvent(1, 'run.completed', null),
    ]);

    const response = bridge.createUiMessageStreamResponse(STREAM_INPUT);

    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('connection')).toBe('keep-alive');
  });

  it('ends at a terminal event so a client can tell a finished turn from a dropped stream', async () => {
    const { bridge } = bridgeFixture();
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      runEvent(1, 'run.started', null),
      runEvent(2, 'model.delta', { text: 'hi' }),
      runEvent(3, 'run.completed', null),
    ]);

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    // Nothing follows the terminal event: a stream that stops anywhere else
    // is a dropped connection, not a finished turn.
    expect(body.endsWith(RUN_FINISHED_FRAME)).toBe(true);
  });

  it('ends a failed run with RUN_ERROR and no RUN_FINISHED', async () => {
    const { bridge } = bridgeFixture();
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      runEvent(1, 'run.failed', { message: 'provider refused' }),
    ]);

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    expect(
      body.endsWith(
        `data: ${JSON.stringify({ type: 'RUN_ERROR', message: 'provider refused' })}\n\n`,
      ),
    ).toBe(true);
    expect(body).not.toContain('RUN_FINISHED');
  });

  it('replays an owner SSE stream around a committed Project selection without exposing its payload', async () => {
    const { bridge } = bridgeFixture();

    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue([
        runEvent(1, 'run.project_bound', PROJECT_BOUND_PAYLOAD),
        runEvent(2, 'run.started', null),
        runEvent(3, 'model.delta', { text: 'Working' }),
        runEvent(4, 'run.project_bound', PROJECT_BOUND_PAYLOAD),
        runEvent(5, 'model.delta', { text: ' done' }),
        runEvent(6, 'run.project_bound', PROJECT_BOUND_PAYLOAD),
        runEvent(7, 'run.completed', null),
      ]);

    const body = await bridge
      .createUiMessageStreamResponse(STREAM_INPUT)
      .text();

    // The owner still receives one ordinary assistant text part around the
    // interleaved selection events, then the terminal event.
    expect(body.match(/"type":"TEXT_MESSAGE_START"/g)).toHaveLength(1);
    expect(body).toContain('"delta":"Working"');
    expect(body).toContain('"delta":" done"');
    expect(body).toContain('"type":"TEXT_MESSAGE_END"');
    expect(body.endsWith(RUN_FINISHED_FRAME)).toBe(true);

    // None of the private selection reaches the browser, and the event adds no
    // reasoning or tool part of its own.
    for (const value of Object.values(PROJECT_BOUND_PAYLOAD.project)) {
      expect(body).not.toContain(value);
    }

    expect(body).not.toContain('run.project_bound');
    expect(body).not.toContain('REASONING_');
    expect(body).not.toContain('TOOL_CALL_');

    // Owner scoping is unchanged: the bridge still reads the event log through
    // the caller's own user id.
    expect(listByRunId).toHaveBeenCalledWith(RUN_ID, 'user-1', {
      afterSequence: 0,
    });
  });

  it('surfaces a polling failure as a stream error rather than a silent close', async () => {
    const { bridge } = bridgeFixture();
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockRejectedValue(
      new Error('event log unavailable'),
    );

    await expect(
      bridge.createUiMessageStreamResponse(STREAM_INPUT).text(),
    ).rejects.toThrow('event log unavailable');
  });
});

describe('RunStreamBridgeService terminal-status fallbacks', () => {
  const terminalRun = (status: Run['status']): Run => ({
    workspacePin: null,
    id: RUN_ID,
    kind: 'turn',
    origin: 'owner',
    chatId: '00000000-0000-4000-8000-000000000002',
    messageId: null,
    userId: 'user-1',
    modelId: 'model-1',
    selector: 'model-1',
    activeAttemptId: null,
    completedAttemptId: null,
    turnToolAvailability: null,
    status,
    workerId: null,
    cancelRequestedAt: null,
    error: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    startedAt: null,
    finishedAt: null,
    effort: null,
    selectedEffort: null,
    selectionRevision: null,
    permissionMode: 'default' as const,
    followUpAction: null,
    sourceRunId: null,
    wakeGeneration: 0,
    currentJobId: null,
    awaiting: null,
  });

  it('stops on a terminal run row that never published a terminal event', async () => {
    for (const status of ['cancelled', 'expired'] as const) {
      vi.restoreAllMocks();
      vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue(
        [],
      );

      const findById = vi
        .spyOn(RunsRepository.prototype, 'findById')
        .mockResolvedValue(terminalRun(status));

      const { bridge } = bridgeFixture();

      await expect(
        bridge.createUiMessageStreamResponse(STREAM_INPUT).text(),
      ).resolves.toBe(RUN_STARTED_FRAME);
      expect(findById).toHaveBeenCalledWith(RUN_ID, 'user-1');
    }
  });

  it('replays the kept parts of a Continue Run before the first new part', () => {
    const t = createRunEventTranslator('run-1');

    expect(
      t.translate({
        eventType: 'run.created',
        payload: { chatId: 'c', messageId: 'm' },
      }),
    ).toEqual([]);
    expect(
      t.translate({
        eventType: 'run.continued',
        payload: {
          sourceRunId: 'run-0',
          steps: { 'call-1': 0 },
          parts: [
            {
              type: 'reasoning',
              text: 'thinking first',
              providerMetadata: { anthropic: { signature: 'SIG_1' } },
            },
            {
              type: 'text',
              text: 'reading',
              providerMetadata: { openai: { itemId: 'msg_1' } },
            },
            {
              type: 'tool-read',
              toolCallId: 'call-1',
              state: 'output-available',
              input: { path: '/tmp/file.txt' },
              output: { status: 'success', text: 'file body' },
              outcome: 'success',
              providerMetadata: { openai: { itemId: 'fc_1' } },
            },
            // A kept in-Run item has no chunk of its own.
            {
              type: 'data-context',
              data: {
                v: 1,
                producer: 'instructions',
                runId: '00000000-0000-4000-8000-000000000009',
                payload: {},
                text: 'kept item',
              },
            },
          ],
        },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-1' },
      expect.objectContaining({ type: 'reasoning-start', id: 'reasoning-1' }),
      { type: 'reasoning-delta', id: 'reasoning-1', delta: 'thinking first' },
      { type: 'reasoning-end', id: 'reasoning-1' },
      expect.objectContaining({ type: 'text-start', id: 'text-1' }),
      { type: 'text-delta', id: 'text-1', delta: 'reading' },
      { type: 'text-end', id: 'text-1' },
      {
        type: 'tool-input-available',
        toolCallId: 'call-1',
        toolName: 'read',
        input: { path: '/tmp/file.txt' },
        dynamic: true,
      },
      {
        type: 'tool-output-available',
        toolCallId: 'call-1',
        output: { status: 'success', text: 'file body' },
        dynamic: true,
      },
    ]);

    // The new parts continue the kept numbering rather than restarting it.
    expect(
      t.translate({ eventType: 'model.delta', payload: { text: 'done' } }),
    ).toEqual([
      expect.objectContaining({ type: 'text-start', id: 'text-2' }),
      { type: 'text-delta', id: 'text-2', delta: 'done' },
    ]);
  });

  it('replays a kept failed call as its recorded error', () => {
    const t = createRunEventTranslator('run-1');

    expect(
      t.translate({
        eventType: 'run.continued',
        payload: {
          sourceRunId: 'run-0',
          steps: {},
          parts: [
            {
              type: 'tool-bash',
              toolCallId: 'call-2',
              state: 'output-error',
              input: { command: 'ls' },
              errorText: 'the command timed out',
              outcome: 'timeout',
            },
          ],
        },
      }),
    ).toEqual([
      { type: 'start', messageId: 'run-1' },
      {
        type: 'tool-input-available',
        toolCallId: 'call-2',
        toolName: 'bash',
        input: { command: 'ls' },
        dynamic: true,
      },
      {
        type: 'tool-output-error',
        toolCallId: 'call-2',
        errorText: 'the command timed out',
        dynamic: true,
      },
    ]);
  });

  it('emits nothing for an empty reasoning delta', () => {
    const t = createRunEventTranslator('run-1');
    t.translate({ eventType: 'run.started', payload: null });

    expect(
      t.translate({ eventType: 'reasoning.delta', payload: { text: '' } }),
    ).toEqual([]);
    expect(t.translate({ eventType: 'reasoning.delta', payload: {} })).toEqual(
      [],
    );
  });
});

/**
 * The cut of a failed send (continue-after-broken-send D3, provider-failures),
 * in the order the continue path records it when the tail was still buffered
 * at the break: `persistCutAnchor` flushes the deltas ahead of the call and
 * reads the next sequence before the gate releases it, so the call's own
 * `tool.requested` takes that anchor; the Run waits, the call settles, and the
 * buffered tail flushes at the next step's start. The live view must remove
 * only the text and reasoning parts opened after the anchor, and keep the
 * prefix and the calls.
 */
describe('a failed send cut at its last complete tool call', () => {
  /**
   * The `tool.requested` → `tool.started` → `tool.completed` events of one
   * read-only call that succeeded. The caller places each event, because a
   * completion can land after later events while the Run waits for the call.
   */
  const readCall = (
    requested: number,
    completed: number,
    call: {
      readonly toolCallId: string;
      readonly toolName: 'read' | 'grep';
      readonly input: RunEvent['payload'];
      readonly output: RunEvent['payload'];
    },
  ) => ({
    requested: runEvent(requested, 'tool.requested', {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
      stepNumber: 0,
    }),
    started: runEvent(requested + 1, 'tool.started', {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      classification: 'read_only',
    }),
    completed: runEvent(completed, 'tool.completed', {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      status: 'success',
      output: call.output,
    }),
  });

  const translateAll = (events: ReadonlyArray<RunEvent>) => {
    const translator = createRunEventTranslator('run-cut');

    return events.flatMap((event) => translator.translate(event));
  };

  it('The text after the last tool call is not kept', () => {
    const call = readCall(2, 4, {
      toolCallId: 'call-a',
      toolName: 'read',
      input: { path: '/work/a.txt' },
      output: { status: 'success', content: 'file body' },
    });

    const chunks = translateAll([
      runEvent(1, 'model.delta', { text: 'Hi' }),
      call.requested,
      call.started,
      call.completed,
      runEvent(5, 'model.delta', { text: ' trailing' }),
      runEvent(6, 'reasoning.delta', { text: 'think' }),
      // The anchor the call's own `tool.requested` took at sequence 2.
      runEvent(7, 'model.superseded', { fromSequence: 2, step: 0 }),
    ]);

    // The short buffered prefix stayed below the anchor, so it is kept, and
    // the call with its result is a kept part rather than a removed one.
    expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
      { type: 'text-delta', id: 'text-1', delta: 'Hi' },
      { type: 'text-delta', id: 'text-2', delta: ' trailing' },
    ]);
    expect(chunks).toContainEqual({
      type: 'tool-input-available',
      toolCallId: 'call-a',
      toolName: 'read',
      input: { path: '/work/a.txt' },
      dynamic: true,
    });
    expect(chunks).toContainEqual({
      type: 'tool-output-available',
      toolCallId: 'call-a',
      output: { status: 'success', content: 'file body' },
      dynamic: true,
    });
    expect(chunks).toContainEqual({
      type: 'reasoning-delta',
      id: 'reasoning-1',
      delta: 'think',
    });
    // The live view removes only the parts opened inside the window.
    expect(chunks).toContainEqual({
      type: 'data-superseded',
      data: { partIds: ['text-2', 'reasoning-1'] },
    });
  });

  it('The text after a tool call is a new part', () => {
    // The wire keeps one text id for the whole step, so the Run names the text
    // after a tool call apart: it opens at its own sequence and a cut removes
    // only that part, never the text before the call.
    const call = readCall(2, 4, {
      toolCallId: 'call-a',
      toolName: 'read',
      input: { path: '/work/a.txt' },
      output: { status: 'success', content: 'file body' },
    });

    const chunks = translateAll([
      runEvent(1, 'model.delta', { text: 'Hi', partId: '0:answer' }),
      call.requested,
      runEvent(3, 'model.delta', {
        text: ' trailing',
        partId: '0:answer#1',
      }),
      call.completed,
      runEvent(5, 'model.superseded', { fromSequence: 2, step: 0 }),
    ]);

    expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
      { type: 'text-delta', id: 'text-1', delta: 'Hi' },
      { type: 'text-delta', id: 'text-2', delta: ' trailing' },
    ]);
    expect(chunks).toContainEqual({
      type: 'data-superseded',
      data: { partIds: ['text-2'] },
    });
  });

  it('Text between two kept calls stays', () => {
    const read = readCall(2, 7, {
      toolCallId: 'call-a',
      toolName: 'read',
      input: { path: '/work/a.txt' },
      output: { status: 'success', content: 'a body' },
    });

    const grep = readCall(5, 8, {
      toolCallId: 'call-b',
      toolName: 'grep',
      input: { pattern: 'needle' },
      output: { status: 'success', value: 'hit' },
    });

    const chunks = translateAll([
      runEvent(1, 'model.delta', { text: 'one' }),
      read.requested,
      read.started,
      // The second call's cut anchor flushed this text ahead of itself.
      runEvent(4, 'model.delta', { text: 'two' }),
      grep.requested,
      grep.started,
      // Both calls settle while the Run waits, before the next step's start.
      read.completed,
      grep.completed,
      runEvent(9, 'model.delta', { text: 'three' }),
      runEvent(10, 'model.superseded', { fromSequence: 5, step: 0 }),
    ]);

    expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
      { type: 'text-delta', id: 'text-1', delta: 'one' },
      { type: 'text-delta', id: 'text-2', delta: 'two' },
      { type: 'text-delta', id: 'text-3', delta: 'three' },
    ]);
    expect(
      chunks.filter((chunk) => chunk.type === 'tool-input-available'),
    ).toEqual([
      {
        type: 'tool-input-available',
        toolCallId: 'call-a',
        toolName: 'read',
        input: { path: '/work/a.txt' },
        dynamic: true,
      },
      {
        type: 'tool-input-available',
        toolCallId: 'call-b',
        toolName: 'grep',
        input: { pattern: 'needle' },
        dynamic: true,
      },
    ]);
    expect(
      chunks.filter((chunk) => chunk.type === 'tool-output-available'),
    ).toEqual([
      {
        type: 'tool-output-available',
        toolCallId: 'call-a',
        output: { status: 'success', content: 'a body' },
        dynamic: true,
      },
      {
        type: 'tool-output-available',
        toolCallId: 'call-b',
        output: { status: 'success', value: 'hit' },
        dynamic: true,
      },
    ]);
    // Only the text after the second call is superseded.
    expect(chunks).toContainEqual({
      type: 'data-superseded',
      data: { partIds: ['text-3'] },
    });
  });

  it('The text after the last tool call is not kept when the call settles after the trailing text', () => {
    // The tail can reach the log before a deferred call settles (a reasoning
    // delta, the size or age flush, or `onFinish` after the wait), so the
    // completion lands inside the cut's window and must not forget the parts
    // opened before it.
    const call = readCall(2, 6, {
      toolCallId: 'call-a',
      toolName: 'read',
      input: { path: '/work/a.txt' },
      output: { status: 'success', content: 'file body' },
    });

    const chunks = translateAll([
      runEvent(1, 'model.delta', { text: 'Hi' }),
      call.requested,
      call.started,
      runEvent(4, 'model.delta', { text: ' trailing' }),
      runEvent(5, 'reasoning.delta', { text: 'think' }),
      call.completed,
      runEvent(7, 'model.superseded', { fromSequence: 2, step: 0 }),
    ]);

    expect(chunks.filter((chunk) => chunk.type === 'text-delta')).toEqual([
      { type: 'text-delta', id: 'text-1', delta: 'Hi' },
      { type: 'text-delta', id: 'text-2', delta: ' trailing' },
    ]);
    expect(chunks).toContainEqual({
      type: 'tool-output-available',
      toolCallId: 'call-a',
      output: { status: 'success', content: 'file body' },
      dynamic: true,
    });
    expect(chunks).toContainEqual({
      type: 'data-superseded',
      data: { partIds: ['text-2', 'reasoning-1'] },
    });
  });

  it('does not name a part whose step already completed', () => {
    // `model.completed` ends the step, so the parts behind it are no longer
    // candidates: a later window starts after every sequence this step wrote,
    // and a stale or malformed one cannot remove a committed part.
    const chunks = translateAll([
      runEvent(1, 'model.delta', { text: 'kept' }),
      runEvent(2, 'model.completed', null),
      runEvent(3, 'model.superseded', { fromSequence: 1, step: 0 }),
    ]);

    expect(chunks).not.toContainEqual(
      expect.objectContaining({ type: 'data-superseded' }),
    );
    expect(chunks.at(-1)).toEqual({ type: 'text-end', id: 'text-1' });
  });
});
