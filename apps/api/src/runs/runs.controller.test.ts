import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/postgres-js';

import {
  type Run,
  type RunEvent,
  type SystemPromptReceipt,
} from '../db/schema';
import { type Db, type TenantRunner } from '../db/tenant-db.service';
import { NextCandidateUnavailableError } from '../models/models.service';
import { type NextCandidateService } from './next-candidate.service';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { RunsController } from './runs.controller';
import { SystemPromptReceiptsRepository } from './system-prompt-receipts.repository';

type RunEventRequest = Parameters<RunsController['streamRunEvents']>[3];

type RunEventResponse = Parameters<RunsController['streamRunEvents']>[4];

describe('RunsController', () => {
  const run: Run = {
    workspacePin: null,
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'turn',
    origin: 'owner',
    chatId: '22222222-2222-4222-8222-222222222222',
    messageId: '33333333-3333-4333-8333-333333333333',
    userId: 'owner',
    modelId: 'system:openai:public-model',
    selector: 'system:openai:public-model',
    effort: null,
    selectedEffort: null,
    selectionRevision: null,
    permissionMode: 'default' as const,
    activeAttemptId: null,
    completedAttemptId: null,
    turnToolAvailability: null,
    status: 'completed',
    workerId: null,
    cancelRequestedAt: null,
    error: null,
    createdAt: new Date('2026-07-18T10:00:00.000Z'),
    startedAt: new Date('2026-07-18T10:00:01.000Z'),
    finishedAt: new Date('2026-07-18T10:00:02.000Z'),
    wakeGeneration: 0,
    currentJobId: null,
    awaiting: null,
    followUpAction: null,
    sourceRunId: null,
  };

  const promptReceipt: SystemPromptReceipt = {
    id: '55555555-5555-4555-8555-555555555555',
    ownerUserId: 'owner',
    runId: run.id,
    attemptId: '66666666-6666-4666-8666-666666666666',
    source: 'model_override',
    systemPrompt: 'Complete effective prompt',
    promptHash: 'prompt-hash',
    createdAt: new Date('2026-07-18T09:59:59.000Z'),
  };

  const requestedEvent: RunEvent = {
    runId: run.id,
    sequence: 4,
    eventType: 'model.requested',
    payload: {
      modelId: 'custom:anthropic:sonnet',
      effort: 'high',
      attemptId: promptReceipt.attemptId,
    },
    createdAt: new Date('2026-07-18T09:59:58.000Z'),
  };

  beforeEach(() => {
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue(
      [],
    );
  });

  afterEach(() => vi.restoreAllMocks());

  function controller(
    wakeInTransaction = vi.fn().mockResolvedValue(false),
    nextCandidates: Pick<NextCandidateService, 'moveWaitingRun'> = {
      moveWaitingRun: vi.fn(),
    },
  ) {
    const tx: Db = drizzle.mock();

    const runAs: TenantRunner['runAs'] = async <T>(
      _userId: string,
      callback: (scoped: Db) => Promise<T>,
    ) => callback(tx);

    const tenantDb: TenantRunner = { runAs };
    vi.spyOn(tenantDb, 'runAs');

    return new RunsController(tenantDb, { wakeInTransaction }, nextCandidates);
  }

  function request(
    headers: RunEventRequest['headers'] = {},
    destroyed = false,
  ): RunEventRequest {
    return { headers, destroyed };
  }

  function response() {
    const writes: Array<string> = [];
    const status = vi.fn().mockReturnThis();
    const setHeader = vi.fn().mockReturnThis();
    const flushHeaders = vi.fn();

    const write = vi.fn((chunk: string) => {
      writes.push(chunk);

      return true;
    });

    const end = vi.fn();

    const value: RunEventResponse = {
      writableEnded: false,
      status,
      setHeader,
      flushHeaders,
      write,
      end,
    };

    return { value, writes, status, setHeader, flushHeaders, write, end };
  }

  it('returns owner-visible system-prompt receipt fields', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(
      SystemPromptReceiptsRepository.prototype,
      'findByOwnedRun',
    ).mockResolvedValue([promptReceipt]);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      requestedEvent,
    ]);

    const receipt = await controller().getContextReceipt('owner', run.id);

    expect(receipt).toEqual({
      modelId: 'system:openai:public-model',
      permissionMode: 'default' as const,
      state: 'prepared',
      receipts: [
        {
          attemptId: promptReceipt.attemptId,
          modelId: 'custom:anthropic:sonnet',
          effort: 'high',
          promptSource: 'model_override',
          systemPrompt: 'Complete effective prompt',
          promptHash: 'prompt-hash',
          createdAt: promptReceipt.createdAt,
        },
      ],
      createdAt: run.createdAt,
    });
    expect(JSON.stringify(receipt)).not.toMatch(
      /providerModelId|credential|executor|authorization|ownerUserId|runId|path/i,
    );
  });

  it('reports a run the owner cannot see as missing by id', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(undefined);

    await expect(
      controller().getContextReceipt('owner', run.id),
    ).rejects.toThrow(`Run ${run.id} not found`);
  });

  it('returns an owned run', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);

    await expect(controller().getRun('owner', run.id)).resolves.toMatchObject({
      id: run.id,
      status: 'completed',
    });
  });

  it('returns not-found when an owned run lookup misses', async () => {
    const findById = vi
      .spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValue(undefined);

    await expect(controller().getRun('owner', run.id)).rejects.toThrow(
      `Run ${run.id} not found`,
    );
    // A run owned by someone else reaches the same 404 only because the lookup
    // is scoped to the authenticated caller, never to a client-supplied id.
    expect(findById).toHaveBeenCalledWith(run.id, 'owner');
  });

  it('requests cancellation through the repository', async () => {
    const running = { ...run, status: 'running_model' as const };
    vi.spyOn(RunsRepository.prototype, 'requestCancel').mockResolvedValue(
      running,
    );

    await expect(
      controller().updateRun('owner', run.id, { status: 'cancelled' }),
    ).resolves.toMatchObject({ id: run.id, status: 'running_model' });
  });

  it('rejects cancellation after a run reached every terminal status', async () => {
    vi.spyOn(RunsRepository.prototype, 'requestCancel').mockResolvedValue(
      undefined,
    );
    const find = vi.spyOn(RunsRepository.prototype, 'findById');

    for (const status of [
      'completed',
      'failed',
      'cancelled',
      'expired',
    ] as const) {
      find.mockResolvedValueOnce({ ...run, status });
      await expect(
        controller().updateRun('owner', run.id, { status: 'cancelled' }),
      ).rejects.toBeInstanceOf(ConflictException);
    }
  });

  it('treats an already requested nonterminal cancellation as idempotent', async () => {
    const cancelling = {
      ...run,
      status: 'running_model' as const,
      cancelRequestedAt: new Date('2026-07-18T10:00:01.500Z'),
    };

    vi.spyOn(RunsRepository.prototype, 'requestCancel').mockResolvedValue(
      undefined,
    );
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(
      cancelling,
    );
    const wakeInTransaction = vi.fn().mockResolvedValue(false);

    await expect(
      controller(wakeInTransaction).updateRun('owner', run.id, {
        status: 'cancelled',
      }),
    ).resolves.toMatchObject({ id: run.id, status: 'running_model' });

    expect(wakeInTransaction).not.toHaveBeenCalled();
  });

  it('wakes a cancel-requested waiting run and returns its refreshed state', async () => {
    const requested = {
      ...run,
      status: 'awaiting_jobs' as const,
      cancelRequestedAt: new Date('2026-07-18T10:00:01.500Z'),
      wakeGeneration: 7,
    };

    const refreshed = { ...requested, status: 'queued' as const };

    const requestCancel = vi
      .spyOn(RunsRepository.prototype, 'requestCancel')
      .mockResolvedValue(requested);

    const findById = vi
      .spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValue(refreshed);

    const wakeInTransaction = vi.fn().mockResolvedValue(true);

    await expect(
      controller(wakeInTransaction).updateRun('owner', run.id, {
        status: 'cancelled',
      }),
    ).resolves.toMatchObject({ id: run.id, status: 'queued' });

    expect(requestCancel).toHaveBeenCalledWith(run.id, 'owner');
    expect(wakeInTransaction).toHaveBeenCalledWith(expect.anything(), {
      runId: run.id,
      userId: 'owner',
      generation: 7,
      cause: 'cancelled',
    });
    expect(findById).toHaveBeenCalledWith(run.id, 'owner');
  });

  it('keeps the current waiting run when waking an existing cancellation fails', async () => {
    const waiting = {
      ...run,
      status: 'awaiting_jobs' as const,
      cancelRequestedAt: new Date('2026-07-18T10:00:01.500Z'),
      wakeGeneration: 4,
    };

    vi.spyOn(RunsRepository.prototype, 'requestCancel').mockResolvedValue(
      undefined,
    );

    const findById = vi
      .spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValue(waiting);

    const wakeInTransaction = vi.fn().mockResolvedValue(false);

    await expect(
      controller(wakeInTransaction).updateRun('owner', run.id, {
        status: 'cancelled',
      }),
    ).resolves.toMatchObject({ id: run.id, status: 'awaiting_jobs' });

    expect(wakeInTransaction).toHaveBeenCalledWith(expect.anything(), {
      runId: run.id,
      userId: 'owner',
      generation: 4,
      cause: 'cancelled',
    });
    expect(findById).toHaveBeenCalledTimes(1);
  });

  it('refreshes an existing cancel-requested waiting run after a successful wake', async () => {
    const waiting = {
      ...run,
      status: 'awaiting_jobs' as const,
      cancelRequestedAt: new Date('2026-07-18T10:00:01.500Z'),
      wakeGeneration: 5,
    };

    const refreshed = { ...waiting, status: 'queued' as const };

    vi.spyOn(RunsRepository.prototype, 'requestCancel').mockResolvedValue(
      undefined,
    );

    const findById = vi
      .spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(waiting)
      .mockResolvedValueOnce(refreshed);

    const wakeInTransaction = vi.fn().mockResolvedValue(true);

    await expect(
      controller(wakeInTransaction).updateRun('owner', run.id, {
        status: 'cancelled',
      }),
    ).resolves.toMatchObject({ id: run.id, status: 'queued' });

    expect(wakeInTransaction).toHaveBeenCalledWith(expect.anything(), {
      runId: run.id,
      userId: 'owner',
      generation: 5,
      cause: 'cancelled',
    });
    expect(findById).toHaveBeenCalledTimes(2);
  });

  it('returns not-found when cancellation targets a missing run', async () => {
    vi.spyOn(RunsRepository.prototype, 'requestCancel').mockResolvedValue(
      undefined,
    );
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(undefined);

    await expect(
      controller().updateRun('owner', run.id, { status: 'cancelled' }),
    ).rejects.toThrow(`Run ${run.id} not found`);
  });

  it('returns not-produced for a terminal run without a prompt receipt', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(
      SystemPromptReceiptsRepository.prototype,
      'findByOwnedRun',
    ).mockResolvedValue([]);

    const receipt = await controller().getContextReceipt('owner', run.id);

    expect(receipt).toEqual({
      modelId: run.modelId,
      permissionMode: 'default' as const,
      state: 'not_produced',
      receipts: [],
      createdAt: run.createdAt,
    });
  });

  it('returns active and completed attempt identities with receipts', async () => {
    const attemptedRun: Run = {
      ...run,
      activeAttemptId: promptReceipt.attemptId,
      completedAttemptId: promptReceipt.attemptId,
    };

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(
      attemptedRun,
    );
    vi.spyOn(
      SystemPromptReceiptsRepository.prototype,
      'findByOwnedRun',
    ).mockResolvedValue([promptReceipt]);

    const receipt = await controller().getContextReceipt(
      'owner',
      attemptedRun.id,
    );

    expect(receipt).toEqual({
      modelId: attemptedRun.modelId,
      permissionMode: 'default' as const,
      activeAttemptId: promptReceipt.attemptId,
      completedAttemptId: promptReceipt.attemptId,
      state: 'prepared',
      receipts: [
        {
          attemptId: promptReceipt.attemptId,
          // No `model.requested` event is stored for this attempt, so the
          // receipt falls back to the Run's own model rather than inventing one.
          modelId: attemptedRun.modelId,
          promptSource: promptReceipt.source,
          systemPrompt: promptReceipt.systemPrompt,
          promptHash: promptReceipt.promptHash,
          createdAt: promptReceipt.createdAt,
        },
      ],
      createdAt: attemptedRun.createdAt,
    });
  });

  it('returns pending for a nonterminal run without a prompt receipt', async () => {
    const pendingRun: Run = { ...run, status: 'queued' };
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(
      pendingRun,
    );
    vi.spyOn(
      SystemPromptReceiptsRepository.prototype,
      'findByOwnedRun',
    ).mockResolvedValue([]);

    const receipt = await controller().getContextReceipt(
      'owner',
      pendingRun.id,
    );

    expect(receipt).toEqual({
      modelId: pendingRun.modelId,
      permissionMode: 'default' as const,
      state: 'pending',
      receipts: [],
      createdAt: pendingRun.createdAt,
    });
  });

  it('streams a completed run tail and closes with DONE', async () => {
    const event: RunEvent = {
      runId: run.id,
      sequence: 7,
      eventType: 'run.completed',
      payload: { finishReason: 'stop' },
      createdAt: new Date('2026-07-18T10:00:02.000Z'),
    };

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);

    const list = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce([event])
      .mockResolvedValueOnce([]);

    const output = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      { after_sequence: 2 },
      request({ 'last-event-id': '6' }),
      output.value,
    );

    expect(output.status).toHaveBeenCalledWith(200);
    expect(output.setHeader).toHaveBeenCalledWith(
      'content-type',
      'text/event-stream',
    );
    expect(output.setHeader).toHaveBeenCalledWith(
      'cache-control',
      'no-cache, no-transform',
    );
    expect(output.setHeader).toHaveBeenCalledWith('connection', 'keep-alive');
    expect(output.flushHeaders).toHaveBeenCalledOnce();
    expect(list).toHaveBeenNthCalledWith(1, run.id, 'owner', {
      afterSequence: 6,
    });
    expect(list).toHaveBeenNthCalledWith(2, run.id, 'owner', {
      afterSequence: 7,
    });
    expect(output.writes).toEqual([
      `id: 7\ndata: ${JSON.stringify({
        sequence: 7,
        eventType: 'run.completed',
        payload: { finishReason: 'stop' },
        createdAt: event.createdAt,
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    expect(output.end).toHaveBeenCalledOnce();
  });

  it('redacts a bash attempt path from owner SSE without changing stored events', async () => {
    const events: Array<RunEvent> = [
      {
        runId: run.id,
        sequence: 7,
        eventType: 'native.attempt',
        payload: {
          toolCallId: 'bash-call',
          operation: 'bash',
          path: '/srv/private-project',
        },
        createdAt: new Date('2026-07-18T10:00:01.000Z'),
      },
      {
        runId: run.id,
        sequence: 8,
        eventType: 'native.attempt',
        payload: {
          toolCallId: 'edit-call',
          operation: 'edit',
          path: '/tmp/file.txt',
        },
        createdAt: new Date('2026-07-18T10:00:01.500Z'),
      },
      {
        runId: run.id,
        sequence: 9,
        eventType: 'native.result',
        payload: {
          toolCallId: 'edit-call',
          result: { status: 'success', path: '/tmp/file.txt' },
        },
        createdAt: new Date('2026-07-18T10:00:02.000Z'),
      },
    ];

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce(events)
      .mockResolvedValueOnce([]);
    const output = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      output.value,
    );

    expect(events[0].payload).toEqual({
      toolCallId: 'bash-call',
      operation: 'bash',
      path: '/srv/private-project',
    });
    expect(output.writes).toEqual([
      `id: 7\ndata: ${JSON.stringify({
        sequence: 7,
        eventType: 'native.attempt',
        payload: { toolCallId: 'bash-call', operation: 'bash' },
        createdAt: events[0].createdAt,
      })}\n\n`,
      `id: 8\ndata: ${JSON.stringify({
        sequence: 8,
        eventType: 'native.attempt',
        payload: events[1].payload,
        createdAt: events[1].createdAt,
      })}\n\n`,
      `id: 9\ndata: ${JSON.stringify({
        sequence: 9,
        eventType: 'native.result',
        payload: events[2].payload,
        createdAt: events[2].createdAt,
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
  });

  it('strips text and tool-call provider metadata from the owner frames without changing stored events', async () => {
    const textMetadata = { openai: { itemId: 'msg_1' } };
    const callMetadata = { openai: { itemId: 'fc_1' } };
    const keptTextMetadata = { openai: { itemId: 'msg_2' } };
    const keptCallMetadata = { openai: { itemId: 'fc_2' } };
    // The reasoning part's metadata is carried today, so this strip leaves it
    // alone: this change adds text and call metadata, it does not alter
    // reasoning.
    const reasoningMetadata = { anthropic: { signature: 'SIG_1' } };

    const events: Array<RunEvent> = [
      {
        runId: run.id,
        sequence: 7,
        eventType: 'model.delta',
        payload: {
          text: 'answer',
          partId: '0:msg_1',
          providerMetadata: textMetadata,
        },
        createdAt: new Date('2026-07-18T10:00:01.000Z'),
      },
      {
        runId: run.id,
        sequence: 8,
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'call-1',
          toolName: 'echo',
          input: {},
          stepNumber: 0,
          providerMetadata: callMetadata,
        },
        createdAt: new Date('2026-07-18T10:00:01.500Z'),
      },
      {
        runId: run.id,
        sequence: 9,
        eventType: 'run.continued',
        payload: {
          runId: run.id,
          parts: [
            { type: 'text', text: 'kept', providerMetadata: keptTextMetadata },
            {
              type: 'tool-read',
              toolCallId: 'call-2',
              state: 'output-available',
              input: {},
              output: { status: 'success' },
              providerMetadata: keptCallMetadata,
            },
          ],
        },
        createdAt: new Date('2026-07-18T10:00:02.000Z'),
      },
      {
        runId: run.id,
        sequence: 10,
        eventType: 'reasoning.delta',
        payload: {
          text: 'think',
          partId: '0:0',
          providerMetadata: reasoningMetadata,
        },
        createdAt: new Date('2026-07-18T10:00:02.500Z'),
      },
    ];

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce(events)
      .mockResolvedValueOnce([]);
    const sse = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      sse.value,
    );

    expect(sse.writes).toEqual([
      `id: 7\ndata: ${JSON.stringify({
        sequence: 7,
        eventType: 'model.delta',
        payload: { text: 'answer' },
        createdAt: events[0].createdAt,
      })}\n\n`,
      `id: 8\ndata: ${JSON.stringify({
        sequence: 8,
        eventType: 'tool.requested',
        payload: {
          toolCallId: 'call-1',
          toolName: 'echo',
          input: {},
          stepNumber: 0,
        },
        createdAt: events[1].createdAt,
      })}\n\n`,
      `id: 9\ndata: ${JSON.stringify({
        sequence: 9,
        eventType: 'run.continued',
        payload: {
          runId: run.id,
          parts: [
            { type: 'text', text: 'kept' },
            {
              type: 'tool-read',
              toolCallId: 'call-2',
              state: 'output-available',
              input: {},
              output: { status: 'success' },
            },
          ],
        },
        createdAt: events[2].createdAt,
      })}\n\n`,
      `id: 10\ndata: ${JSON.stringify({
        sequence: 10,
        eventType: 'reasoning.delta',
        payload: {
          text: 'think',
          partId: '0:0',
          providerMetadata: reasoningMetadata,
        },
        createdAt: events[3].createdAt,
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    // The stored events keep their metadata: the next attempt replays them.
    expect(events[0].payload).toHaveProperty('providerMetadata');
    expect(events[1].payload).toHaveProperty('providerMetadata');
    // The adapter item id is server-side plumbing too: on the Responses wire
    // it is the metadata's own `itemId`, and the owner stream names no part.
    expect(sse.writes.join('')).not.toContain('msg_1');
  });

  it('strips a refused call’s SDK-only fields from the tool.completed frame', async () => {
    const payload = {
      toolCallId: 'call-9',
      toolName: 'ghost_tool',
      status: 'error',
      output: {
        status: 'error',
        type: 'not_available',
        message: 'Tool "ghost_tool" is not available.',
      },
      sdkRefusal: {
        errorText:
          "Model tried to call unavailable tool 'ghost_tool'. No tools are available.",
        input: { q: 'x' },
      },
    };

    const events: Array<RunEvent> = [
      {
        runId: run.id,
        sequence: 7,
        eventType: 'tool.completed',
        payload,
        createdAt: new Date('2026-07-18T10:00:01.000Z'),
      },
    ];

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce(events)
      .mockResolvedValueOnce([]);
    const sse = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      sse.value,
    );

    expect(sse.writes).toEqual([
      `id: 7\ndata: ${JSON.stringify({
        sequence: 7,
        eventType: 'tool.completed',
        // The owner sees llame's refusal only, never the SDK's raw text or
        // input form (design D3, proposal A8).
        payload: {
          toolCallId: 'call-9',
          toolName: 'ghost_tool',
          status: 'error',
          output: {
            status: 'error',
            type: 'not_available',
            message: 'Tool "ghost_tool" is not available.',
          },
        },
        createdAt: events[0].createdAt,
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    // The stored event keeps what the next attempt replays.
    expect(events[0].payload).toHaveProperty('sdkRefusal');
  });

  it('omits consumed job notice ids from replayed tool.completed events while preserving the tool output', async () => {
    const output = {
      status: 'success',
      content: 'Job finished.',
      jobId: 'job-1',
    };

    const events: Array<RunEvent> = [
      {
        runId: run.id,
        sequence: 7,
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'call-1',
          toolName: 'wait',
          status: 'success',
          output,
          consumedJobNoticeIds: ['delivery-1', 'delivery-2'],
        },
        createdAt: new Date('2026-07-18T10:00:01.000Z'),
      },
    ];

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce(events)
      .mockResolvedValueOnce([]);
    const sse = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      sse.value,
    );

    expect(sse.writes).toEqual([
      `id: 7\ndata: ${JSON.stringify({
        sequence: 7,
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'call-1',
          toolName: 'wait',
          status: 'success',
          output,
        },
        createdAt: events[0].createdAt,
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    expect(JSON.stringify(sse.writes)).not.toContain('consumedJobNoticeIds');
    expect(events[0].payload).toHaveProperty('consumedJobNoticeIds', [
      'delivery-1',
      'delivery-2',
    ]);
  });

  it('strips retained read bytes from the tool.completed and run.continued frames without changing stored events', async () => {
    const retainedMedia = {
      mediaType: 'image/png',
      width: 1600,
      height: 900,
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    };

    const output = {
      kind: 'image',
      mediaType: 'image/png',
      width: 1600,
      height: 900,
      path: '/work/shot.png',
    };

    const keptToolPart = {
      type: 'tool-read',
      toolCallId: 'call-1',
      state: 'output-available',
      input: { path: '/work/shot.png' },
      output,
      retainedMedia,
    };

    const events: Array<RunEvent> = [
      {
        runId: run.id,
        sequence: 7,
        eventType: 'tool.completed',
        payload: {
          toolCallId: 'call-1',
          toolName: 'read',
          output,
          retainedMedia,
        },
        createdAt: new Date('2026-07-18T10:00:01.000Z'),
      },
      {
        runId: run.id,
        sequence: 8,
        eventType: 'run.continued',
        payload: {
          runId: run.id,
          parts: [keptToolPart, { type: 'text', text: 'kept' }],
        },
        createdAt: new Date('2026-07-18T10:00:01.500Z'),
      },
    ];

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce(events)
      .mockResolvedValueOnce([]);
    const sse = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      sse.value,
    );

    expect(sse.writes).toEqual([
      `id: 7\ndata: ${JSON.stringify({
        sequence: 7,
        eventType: 'tool.completed',
        payload: { toolCallId: 'call-1', toolName: 'read', output },
        createdAt: events[0].createdAt,
      })}\n\n`,
      `id: 8\ndata: ${JSON.stringify({
        sequence: 8,
        eventType: 'run.continued',
        payload: {
          runId: run.id,
          parts: [
            {
              type: 'tool-read',
              toolCallId: 'call-1',
              state: 'output-available',
              input: { path: '/work/shot.png' },
              output,
            },
            { type: 'text', text: 'kept' },
          ],
        },
        createdAt: events[1].createdAt,
      })}\n\n`,
      'data: [DONE]\n\n',
    ]);
    expect(JSON.stringify(sse.writes)).not.toContain(retainedMedia.data);
    // The stored events keep their bytes: the next attempt replays them.
    expect(events[0].payload).toHaveProperty('retainedMedia');
    expect(events[1].payload).toEqual({
      runId: run.id,
      parts: [keptToolPart, { type: 'text', text: 'kept' }],
    });
  });

  it.each([
    { header: undefined, query: 3, expected: 3 },
    { header: '', query: 4, expected: 4 },
    { header: ' ', query: 5, expected: 5 },
    { header: '-1', query: 6, expected: 6 },
    { header: '1.5', query: 7, expected: 7 },
    { header: ['8', '9'], query: 1, expected: 8 },
  ])('selects a safe replay cursor: $header', async (example) => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);

    const list = vi
      .spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValue([]);

    const output = response();

    const headers =
      example.header === undefined ? {} : { 'last-event-id': example.header };

    await controller().streamRunEvents(
      'owner',
      run.id,
      { after_sequence: example.query },
      request(headers),
      output.value,
    );

    expect(list).toHaveBeenCalledWith(run.id, 'owner', {
      afterSequence: example.expected,
    });
  });

  it('refreshes a running run after events and closes after its terminal tail', async () => {
    const running = { ...run, status: 'running_model' as const };

    const event: RunEvent = {
      runId: run.id,
      sequence: 1,
      eventType: 'run.completed',
      payload: null,
      createdAt: new Date('2026-07-18T10:00:02.000Z'),
    };

    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId')
      .mockResolvedValueOnce([event])
      .mockResolvedValueOnce([]);
    const output = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      output.value,
    );

    expect(output.writes.at(-1)).toBe('data: [DONE]\n\n');
  });

  it('closes without DONE when the run is deleted after an event', async () => {
    const running = { ...run, status: 'running_model' as const };

    const event: RunEvent = {
      runId: run.id,
      sequence: 1,
      eventType: 'assistant.delta',
      payload: { delta: 'hello' },
      createdAt: new Date('2026-07-18T10:00:02.000Z'),
    };

    vi.spyOn(RunsRepository.prototype, 'findById')
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(undefined);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockResolvedValue([
      event,
    ]);
    const output = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      output.value,
    );

    expect(output.writes).toHaveLength(1);
    expect(output.writes[0]).toContain('assistant.delta');
    expect(output.end).toHaveBeenCalledOnce();
  });

  it('ends immediately when the client disconnected', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue({
      ...run,
      status: 'running_model',
    });
    const list = vi.spyOn(RunEventsRepository.prototype, 'listByRunId');
    const output = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request({}, true),
      output.value,
    );

    expect(list).not.toHaveBeenCalled();
    expect(output.writes).toEqual([]);
    expect(output.end).toHaveBeenCalledOnce();
  });

  it('logs a post-header stream failure and still closes', async () => {
    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(run);
    vi.spyOn(RunEventsRepository.prototype, 'listByRunId').mockRejectedValue(
      'database unavailable',
    );

    const logger = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const output = response();

    await controller().streamRunEvents(
      'owner',
      run.id,
      {},
      request(),
      output.value,
    );

    expect(logger).toHaveBeenCalledWith(
      `Run event stream failed for run ${run.id}`,
      'database unavailable',
    );
    expect(output.end).toHaveBeenCalledOnce();
  });

  it('moves a waiting run to its next candidate for the owner', async () => {
    const moved: Run = { ...run, status: 'queued', selector: '@coding' };

    const moveWaitingRun = vi.fn<NextCandidateService['moveWaitingRun']>(() =>
      Promise.resolve({ kind: 'moved', run: moved }),
    );

    const response = await controller(undefined, {
      moveWaitingRun,
    }).nextCandidate('owner', run.id);

    expect(moveWaitingRun).toHaveBeenCalledWith({
      runId: run.id,
      userId: 'owner',
    });
    expect(response).toMatchObject({ id: run.id, status: 'queued' });
  });

  it('answers not-found for another owner without moving the run', async () => {
    const moveWaitingRun = vi.fn<NextCandidateService['moveWaitingRun']>(() =>
      Promise.resolve({ kind: 'not-found' }),
    );

    await expect(
      controller(undefined, { moveWaitingRun }).nextCandidate(
        'stranger',
        run.id,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers next-candidate-unavailable with a conflict', async () => {
    const moveWaitingRun = vi.fn<NextCandidateService['moveWaitingRun']>(() =>
      Promise.resolve({ kind: 'unavailable' }),
    );

    const refused = controller(undefined, {
      moveWaitingRun,
    }).nextCandidate('owner', run.id);

    await expect(refused).rejects.toBeInstanceOf(NextCandidateUnavailableError);
    await expect(refused).rejects.toMatchObject({
      code: 'next_candidate_unavailable',
    });
  });
});
