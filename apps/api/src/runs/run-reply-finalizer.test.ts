import { drizzle } from 'drizzle-orm/postgres-js';

import { MessagesRepository } from '../chats/chats-repository';
import {
  createContextItemPart,
  isContextItemPart,
} from '../chats/context-item';
import { type Message, type Run, type RunEvent } from '../db/schema';
import { type Db, type TenantRunner } from '../db/tenant-db.service';
import {
  failRunTransactionally,
  finalizeRunReply,
  placeStoredContextItems,
  runningReplyUsage,
  type AssistantTurnTelemetry,
} from './run-reply-finalizer';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { attemptWindow } from './wake-projection';

const runId = '11111111-1111-4111-8111-111111111111';
const chatId = '22222222-2222-4222-8222-222222222222';
const messageId = '33333333-3333-4333-8333-333333333333';
const userId = 'user-1';
const now = new Date('2026-10-10T00:00:00.000Z');

const run: Run = {
  workspacePin: null,
  id: runId,
  kind: 'turn',
  origin: 'owner',
  chatId,
  messageId,
  userId,
  modelId: 'fake-model',
  selector: 'fake-model',
  selectedEffort: null,
  selectionRevision: null,
  activeAttemptId: null,
  completedAttemptId: null,
  turnToolAvailability: null,
  status: 'failed',
  workerId: null,
  cancelRequestedAt: null,
  error: null,
  createdAt: now,
  startedAt: now,
  finishedAt: now,
  wakeGeneration: 0,
  currentJobId: null,
  awaiting: null,
  effort: null,
  permissionMode: 'default',
  followUpAction: null,
  sourceRunId: null,
};

const userMessage: Message = {
  id: messageId,
  chatId,
  seq: 1,
  role: 'user',
  senderUserId: userId,
  parts: [{ type: 'text', text: 'hello' }],
  attachments: [],
  usage: null,
  absorbedThroughSeq: null,
  inReplyTo: null,
  createdAt: now,
  revisedAt: null,
};

const models = [{ id: 'fake-model', billing: 'subscription' as const }];

function event(
  sequence: number,
  eventType: string,
  payload: RunEvent['payload'],
): RunEvent {
  return { sequence, runId, eventType, payload, createdAt: now };
}

function requested(sequence: number, attemptId?: string): RunEvent {
  return event(sequence, 'model.requested', {
    modelId: 'fake-model',
    ...(attemptId !== undefined && { attemptId }),
  });
}

function toolCall(sequence: number, toolCallId: string): Array<RunEvent> {
  return [
    event(sequence, 'tool.requested', {
      toolCallId,
      toolName: 'search',
      input: { q: toolCallId },
    }),
    event(sequence + 1, 'tool.completed', {
      toolCallId,
      toolName: 'search',
      status: 'success',
      output: { status: 'success', value: 'ok' },
    }),
  ];
}

function toolPart(toolCallId: string) {
  return { type: 'tool-search', toolCallId };
}

function contextItem(text: string) {
  return createContextItemPart({
    producer: 'instructions',
    runId,
    payload: {},
    text,
  });
}

function reply(input: {
  usage: Message['usage'];
  parts?: Message['parts'];
}): Message {
  return {
    ...userMessage,
    id: '44444444-4444-4444-8444-444444444444',
    seq: 2,
    role: 'assistant',
    senderUserId: null,
    parts: input.parts ?? [],
    usage: input.usage,
    inReplyTo: messageId,
  };
}

function telemetry(attemptId: string): AssistantTurnTelemetry {
  return {
    runId,
    attemptId,
    modelId: 'fake-model',
    latencyMs: 10,
    finishReason: null,
    status: 'error',
    complete: false,
  };
}

describe('attemptWindow', () => {
  it("spans the named attempt's request up to the next attempt's start", () => {
    const log = [
      event(1, 'run.started', null),
      requested(2, 'a'),
      event(3, 'model.delta', { text: 'from a' }),
      event(4, 'run.started', null),
      requested(5, 'b'),
      event(6, 'model.delta', { text: 'from b' }),
      event(7, 'run.started', null),
      event(8, 'model.delta', { text: 'never dispatched' }),
    ];

    expect(attemptWindow(log, 'a').map(({ sequence }) => sequence)).toEqual([
      2, 3,
    ]);
    expect(attemptWindow(log, 'b').map(({ sequence }) => sequence)).toEqual([
      5, 6,
    ]);
  });

  it('runs to the end of the log for the last attempt and skips legacy requests', () => {
    const log = [
      event(1, 'run.started', null),
      requested(2),
      event(3, 'model.delta', { text: 'legacy' }),
      event(4, 'run.started', null),
      requested(5, 'a'),
      event(6, 'model.delta', { text: 'from a' }),
    ];

    expect(attemptWindow(log, 'a').map(({ sequence }) => sequence)).toEqual([
      5, 6,
    ]);
    expect(attemptWindow(log, 'unknown')).toEqual([]);
    expect(attemptWindow(log.slice(4), 'unknown')).toEqual([]);
  });
});

describe('placeStoredContextItems', () => {
  it('places an item after the last surviving tool part that preceded it', () => {
    const item = contextItem('rules');

    expect(
      placeStoredContextItems(
        [toolPart('t2'), toolPart('t1')],
        [toolPart('t1'), toolPart('t2'), item],
      ),
    ).toEqual([toolPart('t2'), toolPart('t1'), item]);
  });

  it('places an item first when none of its preceding tool parts survive', () => {
    const item = contextItem('rules');
    const text = { type: 'text', text: 'answer' };

    expect(
      placeStoredContextItems([text], [toolPart('t1'), toolPart('t2'), item]),
    ).toEqual([item, text]);
  });

  it('keeps the snapshot order of items sharing an anchor', () => {
    const first = contextItem('first');
    const second = contextItem('second');

    expect(
      placeStoredContextItems(
        [toolPart('t1'), toolPart('t2')],
        [toolPart('t1'), first, second],
      ),
    ).toEqual([toolPart('t1'), first, second, toolPart('t2')]);
  });

  it('anchors each item on the tool parts that preceded it alone', () => {
    const first = contextItem('first');
    const second = contextItem('second');
    const text = { type: 'text', text: 'answer' };

    expect(
      placeStoredContextItems(
        [toolPart('t1'), toolPart('t2'), text],
        [toolPart('t1'), first, toolPart('t2'), second],
      ),
    ).toEqual([toolPart('t1'), first, toolPart('t2'), second, text]);
  });
});

describe('finalizeRunReply', () => {
  const tx: Db = drizzle.mock();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serve(input: { log: Array<RunEvent>; reply?: Message }) {
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue(
      input.log,
    );

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockImplementation((appendedRunId, eventType, payload) =>
        Promise.resolve({
          sequence: 99,
          runId: appendedRunId,
          eventType,
          payload,
          createdAt: now,
        }),
      );

    vi.spyOn(MessagesRepository.prototype, 'findTurnState').mockResolvedValue({
      userMessage,
      assistantMessage: input.reply,
    });

    const update = vi
      .spyOn(MessagesRepository.prototype, 'updateAssistantReply')
      .mockImplementation(() => Promise.resolve(input.reply));

    const create = vi
      .spyOn(MessagesRepository.prototype, 'createAssistantReplyIfAbsent')
      .mockResolvedValue(reply({ usage: { status: 'error' } }));

    return { append, update, create };
  }

  it('writes no reply and no usage for a Run that never dispatched', async () => {
    const { update, create } = serve({ log: [event(1, 'run.started', null)] });

    await expect(
      finalizeRunReply(tx, { run, status: 'cancelled', models }),
    ).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("creates a legacy Run's reply from its full log with token-less usage", async () => {
    const { create } = serve({
      log: [requested(1), event(2, 'model.delta', { text: 'legacy answer' })],
    });

    await finalizeRunReply(tx, {
      run: { ...run, effort: 'high' },
      status: 'expired',
      models,
    });

    expect(create).toHaveBeenCalledWith({
      chatId,
      inReplyTo: messageId,
      parts: [{ type: 'text', text: 'legacy answer' }],
      usage: {
        status: 'aborted',
        complete: false,
        runId,
        modelId: 'fake-model',
        effort: 'high',
        billing: 'subscription',
        costUsd: null,
      },
    });
  });

  it('omits the cost of a token-less reply on a priced model', async () => {
    const { create } = serve({
      log: [requested(1), event(2, 'model.delta', { text: 'priced answer' })],
    });

    await finalizeRunReply(tx, {
      run,
      status: 'failed',
      models: [
        {
          id: 'fake-model',
          billing: 'usage',
          pricingUsdPer1M: { input: 1, output: 4 },
        },
      ],
    });

    expect(create).toHaveBeenCalledWith({
      chatId,
      inReplyTo: messageId,
      parts: [{ type: 'text', text: 'priced answer' }],
      usage: {
        status: 'error',
        complete: false,
        runId,
        modelId: 'fake-model',
        billing: 'usage',
      },
    });
  });

  it('records unknown cost for a model whose pricing is incomplete', async () => {
    const { create } = serve({
      log: [requested(1), event(2, 'model.delta', { text: 'partial price' })],
    });

    await finalizeRunReply(tx, {
      run,
      status: 'failed',
      models: [
        { id: 'fake-model', billing: 'usage', pricingUsdPer1M: { input: 1 } },
      ],
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: {
          status: 'error',
          complete: false,
          runId,
          modelId: 'fake-model',
          billing: 'usage',
          costUsd: null,
        },
      }),
    );
  });

  it('rebuilds a Continue reply from its kept parts and places only its own item', async () => {
    const keptItem = createContextItemPart({
      producer: 'instructions',
      runId: '55555555-5555-4555-8555-555555555555',
      payload: {},
      text: 'kept item',
    });

    const ownItem = contextItem('own item');

    const running = runningReplyUsage({
      runId,
      attemptId: 'a',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        event(1, 'run.continued', {
          sourceRunId: '55555555-5555-4555-8555-555555555555',
          parts: [toolPart('t1'), keptItem],
          steps: {},
          results: {},
        }),
        requested(2, 'a'),
        event(3, 'model.delta', { text: 'half' }),
      ],
      reply: reply({
        usage: running,
        parts: [toolPart('t1'), keptItem, ownItem],
      }),
    });

    await finalizeRunReply(tx, { run, status: 'failed', models });

    // The kept parts once, then the attempt's own item — no rebuilt part holds
    // a kept call id, so it goes first among them — then its output.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          toolPart('t1'),
          keptItem,
          ownItem,
          { type: 'text', text: 'half' },
        ],
      }),
    );
  });

  it("rebuilds the named attempt's reply around its stored items with that attempt's identity", async () => {
    const item = contextItem('rules');

    const running = runningReplyUsage({
      runId,
      attemptId: 'a',
      modelId: 'fake-model',
      effort: 'high',
      permissionMode: 'bypass',
    });

    const { update } = serve({
      log: [
        event(1, 'run.started', null),
        requested(2, 'a'),
        ...toolCall(3, 't1'),
        event(5, 'model.completed', {
          attemptId: 'a',
          telemetry: {
            ...telemetry('a'),
            inputTokens: 100,
            outputTokens: 10,
            totalTokens: 110,
          },
        }),
        event(6, 'model.delta', { text: 'after the rules' }),
        // Attempt b started and failed before its own dispatch.
        event(7, 'run.started', null),
      ],
      reply: reply({ usage: running, parts: [toolPart('t1'), item] }),
    });

    await finalizeRunReply(tx, {
      run,
      status: 'failed',
      attemptId: 'b',
      models,
    });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          expect.objectContaining({ toolCallId: 't1' }),
          item,
          { type: 'text', text: 'after the rules' },
        ],
        usage: {
          status: 'error',
          complete: false,
          runId,
          attemptId: 'a',
          modelId: 'fake-model',
          effort: 'high',
          permissionMode: 'bypass',
          billing: 'subscription',
          costUsd: null,
        },
      }),
    );
  });

  it.each([true, false])(
    'keeps the first claimed wait result before usage advances (explicit attempt: %s)',
    async (explicitAttempt) => {
      const running = runningReplyUsage({
        runId,
        attemptId: 'prior',
        modelId: 'fake-model',
        effort: undefined,
        permissionMode: 'default',
      });

      const measured = {
        ...telemetry('prior'),
        inputTokens: 17,
        outputTokens: 5,
        totalTokens: 22,
        status: 'completed' as const,
        complete: true,
      };

      const { update } = serve({
        log: [
          requested(0, 'prior'),
          event(1, 'model.delta', { text: 'checkpoint' }),
          event(2, 'model.completed', {
            attemptId: 'prior',
            telemetry: measured,
          }),
          event(3, 'tool.requested', {
            toolCallId: 'wait-call',
            toolName: 'wait',
            input: { jobs: ['job://executor-1'] },
            providerMetadata: { provider: { marker: 'kept' } },
          }),
          event(4, 'tool.started', {
            toolCallId: 'wait-call',
            classification: 'read_only',
          }),
          event(5, 'run.suspended', {
            generation: 1,
            toolCallId: 'wait-call',
            parts: [{ type: 'text', text: 'checkpoint' }],
            steps: {},
            awaiting: {
              toolCallId: 'wait-call',
              toolInput: { jobs: ['job://executor-1'] },
              jobIds: ['job://executor-1'],
              deadline: '2026-10-10T01:00:00.000Z',
            },
          }),
          event(6, 'run.resumed', { generation: 1, cause: 'settled' }),
          event(7, 'run.started', { attemptId: 'wake' }),
          event(8, 'tool.completed', {
            toolCallId: 'wait-call',
            toolName: 'wait',
            output: { status: 'success', value: 'finished' },
          }),
        ],
        reply: reply({ usage: running }),
      });

      await finalizeRunReply(tx, {
        run: { ...run, activeAttemptId: 'wake' },
        status: 'failed',
        ...(explicitAttempt && { attemptId: 'wake' }),
        models,
      });

      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [
            { type: 'text', text: 'checkpoint' },
            {
              type: 'tool-wait',
              toolCallId: 'wait-call',
              state: 'output-available',
              step: 0,
              input: { jobs: ['job://executor-1'] },
              output: { status: 'success', value: 'finished' },
              outcome: 'success',
              classification: 'read_only',
              providerMetadata: { provider: { marker: 'kept' } },
            },
          ],
          usage: { ...measured, status: 'error', complete: false },
        }),
      );
    },
  );

  it('keeps unrelated wake completions while replacing the suspended wait result', async () => {
    const running = runningReplyUsage({
      runId,
      attemptId: 'prior',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        requested(1, 'prior'),
        event(2, 'tool.requested', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          input: { jobs: ['job://executor-1'] },
        }),
        event(3, 'run.suspended', {
          generation: 1,
          toolCallId: 'wait-call',
          parts: [{ type: 'text', text: 'checkpoint' }],
          steps: {},
          awaiting: {
            toolCallId: 'wait-call',
            toolInput: { jobs: ['job://executor-1'] },
            jobIds: ['job-id'],
            deadline: '2026-10-10T01:00:00.000Z',
          },
        }),
        event(4, 'run.resumed', { generation: 1, cause: 'settled' }),
        event(5, 'run.started', { attemptId: 'wake' }),
        requested(6, 'wake'),
        event(7, 'tool.requested', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          input: { jobs: ['job://executor-1'] },
        }),
        event(8, 'tool.completed', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          output: { status: 'success', value: 'finished' },
        }),
        ...toolCall(9, 'other-call'),
      ],
      reply: reply({ usage: running }),
    });

    await finalizeRunReply(tx, {
      run: { ...run, activeAttemptId: 'wake' },
      status: 'failed',
      attemptId: 'wake',
      models,
    });

    expect(update.mock.calls[0]?.[0]?.parts).toEqual([
      { type: 'text', text: 'checkpoint' },
      expect.objectContaining({ type: 'tool-wait', toolCallId: 'wait-call' }),
      expect.objectContaining({
        type: 'tool-search',
        toolCallId: 'other-call',
      }),
    ]);
    expect(update.mock.calls[0]?.[0]?.usage).toMatchObject({
      status: 'error',
      complete: false,
      attemptId: 'prior',
    });
  });

  it('keeps wake reply usage to the seeded attempt, not the suspended attempt', async () => {
    const running = runningReplyUsage({
      runId,
      attemptId: 'wake',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const beforeWake = {
      ...telemetry('prior'),
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    };

    const afterWake = {
      ...telemetry('wake'),
      inputTokens: 20,
      outputTokens: 5,
      totalTokens: 25,
    };

    const { update } = serve({
      log: [
        requested(0, 'prior'),
        event(1, 'model.completed', {
          attemptId: 'prior',
          telemetry: beforeWake,
        }),
        event(2, 'tool.requested', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          input: { jobs: ['job://executor-1'] },
        }),
        event(3, 'run.suspended', {
          generation: 1,
          toolCallId: 'wait-call',
          parts: [],
          steps: {},
          awaiting: {
            toolCallId: 'wait-call',
            toolInput: { jobs: ['job://executor-1'] },
            jobIds: ['job-id'],
            deadline: '2026-10-10T01:00:00.000Z',
          },
        }),
        event(4, 'run.resumed', { generation: 1, cause: 'settled' }),
        event(5, 'run.started', { attemptId: 'wake' }),
        event(6, 'tool.completed', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          output: { status: 'success', jobs: [] },
        }),
        requested(7, 'wake'),
      ],
      reply: reply({ usage: running }),
    });

    await finalizeRunReply(tx, {
      run: { ...run, activeAttemptId: 'wake' },
      status: 'completed',
      attemptId: 'wake',
      telemetry: afterWake,
      models,
    });

    expect(update.mock.calls[0]?.[0]?.usage).toMatchObject({
      inputTokens: 20,
      outputTokens: 5,
      complete: false,
      attemptId: 'wake',
    });
  });

  it('deduplicates a wake prefix item and retains a distinct new item', async () => {
    const item = contextItem('wake instructions');
    const distinctItem = contextItem('new instructions');

    const running = runningReplyUsage({
      runId,
      attemptId: 'prior',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        requested(0, 'prior'),
        event(1, 'model.completed', {
          attemptId: 'prior',
          telemetry: { ...telemetry('prior'), status: 'completed' },
        }),
        event(2, 'tool.requested', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          input: { jobs: ['job://executor-1'] },
        }),
        event(3, 'run.suspended', {
          generation: 1,
          toolCallId: 'wait-call',
          parts: [item, distinctItem],
          awaiting: {
            toolCallId: 'wait-call',
            toolInput: { jobs: ['job://executor-1'] },
            jobIds: ['job-id'],
            deadline: '2026-10-10T01:00:00.000Z',
          },
        }),
        event(4, 'run.resumed', { generation: 1, cause: 'settled' }),
        event(5, 'run.started', { attemptId: 'wake' }),
        event(6, 'tool.completed', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          output: { status: 'success', value: 'finished' },
        }),
      ],
      reply: reply({ usage: running, parts: [item] }),
    });

    await finalizeRunReply(tx, {
      run: { ...run, activeAttemptId: 'wake' },
      status: 'failed',
      attemptId: 'wake',
      models,
    });

    expect(update.mock.calls[0]?.[0]?.parts?.filter(isContextItemPart)).toEqual(
      [item, distinctItem],
    );
  });

  it.each([
    ['wrong attempt', { ...telemetry('other'), inputTokens: 100 }],
    [
      'wrong Run',
      {
        ...telemetry('prior'),
        runId: '44444444-4444-4444-8444-444444444444',
        inputTokens: 100,
      },
    ],
    ['malformed telemetry', null],
  ])('rejects wake telemetry for a %s', async (_case, measured) => {
    const running = runningReplyUsage({
      runId,
      attemptId: 'prior',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        requested(0, 'prior'),
        event(1, 'model.completed', {
          attemptId: 'prior',
          telemetry: measured,
        }),
        event(2, 'tool.requested', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          input: { jobs: ['job://executor-1'] },
        }),
        event(3, 'run.suspended', {
          generation: 1,
          toolCallId: 'wait-call',
          parts: [],
          steps: {},
          awaiting: {
            toolCallId: 'wait-call',
            toolInput: { jobs: ['job://executor-1'] },
            jobIds: ['job-id'],
            deadline: '2026-10-10T01:00:00.000Z',
          },
        }),
        event(4, 'run.resumed', { generation: 1, cause: 'settled' }),
        event(5, 'run.started', { attemptId: 'wake' }),
        event(6, 'tool.completed', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          output: { status: 'success', ended: 'settled', jobs: [] },
        }),
      ],
      reply: reply({ usage: running }),
    });

    await finalizeRunReply(tx, {
      run: { ...run, activeAttemptId: 'wake' },
      status: 'failed',
      attemptId: 'wake',
      models,
    });

    const usage = update.mock.calls[0]?.[0]?.usage;
    expect(usage).toMatchObject({
      status: 'error',
      complete: false,
      attemptId: 'prior',
      costUsd: null,
    });
    expect(usage).not.toHaveProperty('inputTokens');
  });

  it('does not seed the first claimed wait result into a retry', async () => {
    const running = runningReplyUsage({
      runId,
      attemptId: 'prior',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        requested(1, 'prior'),
        event(2, 'tool.requested', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          input: { jobs: ['job://executor-1'] },
        }),
        event(3, 'run.suspended', {
          generation: 1,
          toolCallId: 'wait-call',
          parts: [{ type: 'text', text: 'checkpoint' }],
          steps: {},
          awaiting: {
            toolCallId: 'wait-call',
            toolInput: { jobs: ['job://executor-1'] },
            jobIds: ['job://executor-1'],
            deadline: '2026-10-10T01:00:00.000Z',
          },
        }),
        event(4, 'run.resumed', { generation: 1, cause: 'settled' }),
        event(5, 'run.started', { attemptId: 'wake' }),
        event(6, 'tool.completed', {
          toolCallId: 'wait-call',
          toolName: 'wait',
          output: { status: 'success', value: 'finished' },
        }),
        event(7, 'run.started', { attemptId: 'retry' }),
      ],
      reply: reply({ usage: running }),
    });

    await finalizeRunReply(tx, {
      run,
      status: 'failed',
      attemptId: 'retry',
      models,
    });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [],
      }),
    );
  });

  it("rebuilds only the current segment's output after the latest delivery", async () => {
    const { create } = serve({
      log: [
        requested(1),
        event(2, 'model.delta', { text: 'first segment' }),
        event(3, 'run.delivered', { messageId }),
        requested(4),
        event(5, 'model.delta', { text: 'second segment' }),
      ],
    });

    await finalizeRunReply(tx, { run, status: 'failed', models });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [{ type: 'text', text: 'second segment' }],
      }),
    );
  });
  it('keeps the pre-wait quota checkpoint when a wake settler has no collector', async () => {
    const running = runningReplyUsage({
      runId,
      attemptId: 'prior-attempt',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        requested(1, 'prior-attempt'),
        event(2, 'model.delta', { text: 'pre-wait checkpoint' }),
        event(3, 'run.suspended', {
          kind: 'quota',
          attemptId: 'prior-attempt',
          generation: 2,
          failureClass: 'quota_exhausted',
          resetsAt: '2026-10-12T00:00:00.000Z',
          wakeAt: '2026-10-12T00:01:00.000Z',
          resumeAt: 'request',
          waitCount: 1,
          parts: [{ type: 'text', text: 'pre-wait checkpoint' }],
          steps: {},
        }),
        event(4, 'run.resumed', {
          kind: 'quota',
          attemptId: 'wake-attempt',
          generation: 2,
          cause: 'timeout',
        }),
        event(5, 'run.started', { attemptId: 'wake-attempt' }),
        requested(6, 'wake-attempt'),
        event(7, 'model.delta', { text: 'after wake' }),
      ],
      reply: reply({ usage: running }),
    });

    await finalizeRunReply(tx, {
      run: { ...run, activeAttemptId: 'wake-attempt' },
      status: 'failed',
      attemptId: 'wake-attempt',
      models,
    });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          { type: 'text', text: 'pre-wait checkpoint' },
          { type: 'text', text: 'after wake' },
        ],
      }),
    );
  });

  it('keeps a re-wait checkpoint when pickup expires before the next attempt starts', async () => {
    const checkpoint = [
      { type: 'text', text: 'original reply', step: 0 },
      {
        type: 'tool-read',
        toolCallId: 'completed-read',
        state: 'output-available',
        step: 1,
        input: { path: '/workspace/answer.txt' },
        output: { status: 'success', value: 'retained tool result' },
        outcome: 'success',
        classification: null,
      },
      { type: 'text', text: 'first wake reply', step: 2 },
    ];

    const running = runningReplyUsage({
      runId,
      attemptId: 'first-wake',
      modelId: 'fake-model',
      effort: undefined,
      permissionMode: 'default',
    });

    const { update } = serve({
      log: [
        event(1, 'run.started', { attemptId: 'first-wake' }),
        requested(2, 'first-wake'),
        event(3, 'model.delta', { text: 'first wake reply' }),
        event(4, 'run.suspended', {
          kind: 'quota',
          attemptId: 'first-wake',
          generation: 3,
          failureClass: 'quota_exhausted',
          resetsAt: '2026-10-12T00:00:00.000Z',
          wakeAt: '2026-10-12T00:01:00.000Z',
          resumeAt: 'request',
          waitCount: 2,
          parts: checkpoint,
          steps: {},
        }),
        event(5, 'run.resumed', {
          kind: 'quota',
          generation: 3,
          attemptId: 'unclaimed-wake',
          cause: 'timeout',
        }),
      ],
      reply: reply({ usage: running }),
    });

    await finalizeRunReply(tx, {
      run: { ...run, status: 'expired' },
      status: 'expired',
      models,
    });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ parts: checkpoint }),
    );
  });

  it.each([false, true])(
    'keeps the completed final answer once on summary quota cancellation (re-wait: %s)',
    async (reWait) => {
      const kept = [
        contextItem('kept instructions'),
        {
          ...toolPart('search-call'),
          classification: null,
          input: { q: 'search-call' },
          outcome: 'success',
          output: { status: 'success', value: 'ok' },
          state: 'output-available',
        },
        { type: 'text', text: 'The final answer is complete.' },
      ];

      const running = runningReplyUsage({
        runId,
        attemptId: 'answer-attempt',
        modelId: 'fake-model',
        effort: undefined,
        permissionMode: 'default',
      });

      const { update } = serve({
        log: [
          requested(1, 'answer-attempt'),
          ...toolCall(2, 'search-call'),
          event(4, 'model.delta', { text: 'The final answer is complete.' }),
          event(5, 'run.suspended', {
            kind: 'quota',
            attemptId: 'answer-attempt',
            generation: 1,
            failureClass: 'quota_exhausted',
            resetsAt: '2026-10-12T00:00:00.000Z',
            wakeAt: '2026-10-12T00:01:00.000Z',
            resumeAt: 'finalAnswer',
            waitCount: 1,
            parts: kept,
            steps: {},
          }),
          ...(reWait
            ? [
                event(6, 'run.resumed', {
                  kind: 'quota',
                  attemptId: 'wake-attempt',
                  generation: 1,
                  cause: 'timeout',
                }),
                event(7, 'run.started', { attemptId: 'wake-attempt' }),
                event(8, 'run.suspended', {
                  kind: 'quota',
                  attemptId: 'wake-attempt',
                  generation: 2,
                  failureClass: 'quota_exhausted',
                  resetsAt: '2026-10-12T01:00:00.000Z',
                  wakeAt: '2026-10-12T01:01:00.000Z',
                  resumeAt: 'finalAnswer',
                  waitCount: 2,
                  parts: kept,
                  steps: {},
                }),
              ]
            : []),
          // RunWaitService wakes a cancelled quota wait with a fresh claim and
          // no `run.started`, because the cancellation is stamped first, so the
          // claim never starts an attempt.
          event(9, 'run.resumed', {
            kind: 'quota',
            attemptId: 'cancel-attempt',
            generation: reWait ? 2 : 1,
            cause: 'cancelled',
          }),
        ],
        reply: reply({ usage: running, parts: reWait ? [] : kept }),
      });

      await finalizeRunReply(tx, {
        run: { ...run, status: 'cancelled', activeAttemptId: null },
        status: 'cancelled',
        models,
      });

      expect(update.mock.lastCall?.[0].parts).toEqual(kept);
      expect(update.mock.lastCall?.[0].usage).toMatchObject({
        status: 'aborted',
        complete: false,
      });
    },
  );

  it.each([
    {
      name: 'first wake',
      attemptId: 'wake',
      latestAttemptId: 'wake',
      replyRunId: runId,
      dispatched: false,
      allowed: true,
    },
    {
      name: 'claim redelivery',
      attemptId: 'retry',
      latestAttemptId: 'retry',
      replyRunId: runId,
      dispatched: false,
      allowed: true,
    },
    {
      name: 'completed claim redelivery',
      attemptId: 'retry',
      latestAttemptId: 'retry',
      replyRunId: runId,
      dispatched: false,
      allowed: true,
      recovered: true,
    },
    {
      name: 'stale writer',
      attemptId: 'stale',
      latestAttemptId: 'wake',
      replyRunId: runId,
      dispatched: false,
      allowed: false,
    },
    {
      name: 'foreign reply',
      attemptId: 'wake',
      latestAttemptId: 'wake',
      replyRunId: 'another-run',
      dispatched: false,
      allowed: false,
    },
    {
      name: 'dispatched attempt',
      attemptId: 'wake',
      latestAttemptId: 'wake',
      replyRunId: runId,
      dispatched: true,
      allowed: false,
    },
  ])(
    'settles a restored live quota reply only for its current checkpoint owner: $name',
    async (scenario) => {
      const parts = [
        { type: 'text', text: 'The saved answer.' },
        { type: 'data-compaction-failed', data: {} },
      ];

      const log = [
        requested(1, 'original'),
        event(2, 'run.suspended', {
          kind: 'quota',
          attemptId: 'original',
          generation: 1,
          failureClass: 'quota_exhausted',
          resetsAt: '2026-11-20T00:00:00.000Z',
          wakeAt: '2026-11-20T00:01:00.000Z',
          resumeAt: 'boundary',
          waitCount: 1,
          parts: parts.slice(0, 1),
          steps: {},
        }),
        event(3, 'run.resumed', {
          kind: 'quota',
          attemptId: 'wake',
          generation: 1,
          cause: 'timeout',
        }),
        event(4, 'run.started', { attemptId: 'wake' }),
      ];

      if (scenario.latestAttemptId !== 'wake')
        log.push(
          event(5, 'run.started', { attemptId: scenario.latestAttemptId }),
        );

      if (scenario.dispatched) log.push(requested(5, 'wake'));

      const status = 'recovered' in scenario ? 'completed' : 'cancelled';

      if (status === 'completed')
        log.push(
          event(6, 'run.quota_recovered', {
            generation: 1,
            resumeAt: 'boundary',
          }),
        );

      const { update } = serve({
        log,
        reply: reply({
          usage: runningReplyUsage({
            runId: scenario.replyRunId,
            attemptId: 'original',
            modelId: 'fake-model',
            effort: undefined,
            permissionMode: 'default',
          }),
        }),
      });

      await finalizeRunReply(tx, {
        run: { ...run, activeAttemptId: scenario.latestAttemptId },
        status,
        attemptId: scenario.attemptId,
        live: {
          chatId,
          inReplyTo: messageId,
          parts,
          telemetry: { ...telemetry(scenario.attemptId), interrupted: true },
        },
        models,
      });

      if (!scenario.allowed) {
        expect(update).not.toHaveBeenCalled();

        return;
      }

      expect(update.mock.lastCall?.[0].parts).toEqual(parts);
      expect(update.mock.lastCall?.[0].usage).toMatchObject({
        runId,
        attemptId: 'original',
        status: status === 'completed' ? 'completed' : 'aborted',
        complete: false,
        interrupted: true,
      });
      expect(update.mock.lastCall?.[0].usage).not.toHaveProperty('latencyMs');
    },
  );

  it('projects superseded output and lowers usage completeness', async () => {
    const item = contextItem('kept context');

    const { update } = serve({
      log: [
        requested(1, 'a'),
        event(2, 'model.delta', { text: 'stale attempt output' }),
        event(3, 'run.started', null),
        requested(4, 'b'),
        event(5, 'model.delta', { text: 'broken current output' }),
        event(6, 'model.superseded', { fromSequence: 5, step: 0 }),
        event(7, 'model.delta', { text: 'current replacement' }),
      ],
      reply: reply({
        usage: runningReplyUsage({
          runId,
          attemptId: 'b',
          modelId: 'fake-model',
          effort: undefined,
          permissionMode: 'default',
        }),
        parts: [item],
      }),
    });

    await finalizeRunReply(tx, {
      run,
      status: 'completed',
      attemptId: 'b',
      telemetry: {
        ...telemetry('b'),
        status: 'completed',
        complete: true,
      },
      models,
    });

    expect(update.mock.lastCall?.[0]).toMatchObject({
      parts: [item, { type: 'text', text: 'current replacement' }],
      usage: {
        status: 'completed',
        complete: false,
        attemptId: 'b',
      },
    });
  });
  it('keeps live usage incomplete when the current attempt supersedes a send', async () => {
    const { update } = serve({
      log: [
        requested(1, 'b'),
        event(2, 'model.delta', { text: 'discarded send' }),
        event(3, 'model.superseded', { fromSequence: 2, step: 0 }),
        event(4, 'model.retrying', {
          code: 'stream_broken',
          retry: 1,
          delayMs: 0,
        }),
        event(5, 'model.delta', { text: 'replacement send' }),
      ],
      reply: reply({
        usage: runningReplyUsage({
          runId,
          attemptId: 'b',
          modelId: 'fake-model',
          effort: undefined,
          permissionMode: 'default',
        }),
      }),
    });

    await finalizeRunReply(tx, {
      run,
      status: 'completed',
      attemptId: 'b',
      live: {
        chatId,
        inReplyTo: messageId,
        parts: [{ type: 'text', text: 'replacement send' }],
        telemetry: { ...telemetry('b'), status: 'completed', complete: true },
      },
      models,
    });

    expect(update.mock.lastCall?.[0]).toMatchObject({
      parts: [{ type: 'text', text: 'replacement send' }],
      usage: { status: 'completed', complete: false, attemptId: 'b' },
    });
  });

  it("settles a call the attempt left open and keeps an earlier attempt's output out", async () => {
    const { append, update } = serve({
      log: [
        requested(1, 'a'),
        event(2, 'model.delta', { text: 'from a' }),
        event(3, 'run.started', null),
        requested(4, 'b'),
        event(5, 'tool.requested', {
          toolCallId: 'open',
          toolName: 'search',
          input: {},
        }),
      ],
      reply: reply({
        usage: runningReplyUsage({
          runId,
          attemptId: 'b',
          modelId: 'fake-model',
          effort: undefined,
          permissionMode: 'default',
        }),
      }),
    });

    await finalizeRunReply(tx, {
      run,
      status: 'failed',
      attemptId: 'b',
      telemetry: telemetry('b'),
      models,
    });

    expect(append).toHaveBeenCalledWith(
      runId,
      'tool.completed',
      expect.objectContaining({ toolCallId: 'open', status: 'error' }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [expect.objectContaining({ toolCallId: 'open' })],
        // The settling attempt is the reply's, so its own telemetry wins.
        usage: telemetry('b'),
      }),
    );
  });

  it('leaves a completed reply untouched', async () => {
    const { update, create } = serve({
      log: [requested(1, 'a')],
      reply: reply({ usage: { status: 'completed' } }),
    });

    await finalizeRunReply(tx, { run, status: 'failed', models });

    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('completes a Run over a completed reply without settling the calls its log left open', async () => {
    const { append, update, create } = serve({
      log: [
        requested(1, 'a'),
        event(2, 'tool.requested', {
          toolCallId: 'open',
          toolName: 'search',
          input: {},
        }),
      ],
      reply: reply({ usage: { status: 'completed' } }),
    });

    await expect(
      finalizeRunReply(tx, { run, status: 'completed', models }),
    ).resolves.toBeUndefined();
    expect(append).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("never writes a live turn over another attempt's running reply", async () => {
    const { update } = serve({
      log: [requested(1, 'b')],
      reply: reply({
        usage: runningReplyUsage({
          runId,
          attemptId: 'b',
          modelId: 'fake-model',
          effort: undefined,
          permissionMode: 'default',
        }),
      }),
    });

    await finalizeRunReply(tx, {
      run,
      status: 'failed',
      attemptId: 'a',
      live: {
        chatId,
        inReplyTo: messageId,
        parts: [{ type: 'text', text: 'stale' }],
        telemetry: telemetry('a'),
      },
      models,
    });

    expect(update).not.toHaveBeenCalled();
  });
});

describe('failRunTransactionally', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('finalizes the reply and appends run.failed only when the terminal update wins', async () => {
    const db: Db = drizzle.mock();
    const runAsCalls: Array<string> = [];

    const tenantDb = {
      runAs<T>(runAsUserId: string, callback: (tx: Db) => Promise<T>) {
        runAsCalls.push(runAsUserId);

        return callback(db);
      },
    } satisfies TenantRunner;

    vi.spyOn(RunsRepository.prototype, 'markFinished')
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce(undefined);

    const listByRunId = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue([]);

    vi.spyOn(MessagesRepository.prototype, 'findTurnState').mockResolvedValue({
      userMessage,
      assistantMessage: undefined,
    });

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockResolvedValue(event(1, 'run.failed', null));

    await failRunTransactionally(
      tenantDb,
      { runId, userId },
      'failed once',
      models,
    );
    await failRunTransactionally(
      tenantDb,
      { runId, userId },
      'late failure',
      models,
    );

    expect(runAsCalls).toEqual([userId, userId]);
    expect(listByRunId).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith(runId, 'run.failed', {
      status: 'failed',
      message: 'failed once',
    });
    expect(listByRunId.mock.invocationCallOrder[0]).toBeLessThan(
      append.mock.invocationCallOrder[0] ?? 0,
    );
  });
});
