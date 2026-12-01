import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/postgres-js';
import { type ToolSet } from 'ai';

import type {
  Message,
  ModelToolDeclaration,
  Run,
  SystemPromptReceipt,
} from '../db/schema';

import { TenantDbService, type Db } from '../db/tenant-db.service';
import { createFakeModelClient } from '../models/fake-model-client';
import { wrapStreamTextResult } from '../models/stream-text-result-proxy';
import type { ModelClient, ModelStreamInput } from '../models/model-client';
import { createCompactionCheckpointPart } from '../chats/context-item-producers';
import {
  MessagesRepository,
  type CheckpointMessage,
} from '../chats/messages-repository';
import { SystemPromptReceiptsRepository } from '../runs/system-prompt-receipts.repository';
import { RunsRepository } from '../runs/runs-repository';
import { ContextIncompatibleError } from '../runs/model-context-errors';
import { ScriptedModelsService } from '../runs/scripted-model-client';
import {
  descriptor,
  fakeResolver,
  pdfDescriptor,
} from '../media/media-fixtures';
import {
  COMPACTION_INSTRUCTION,
  renderCompactionInstruction,
  toStoredMessages,
  type CompactionPlan,
} from './compaction';
import { ProviderFailure } from '../models/provider-failure/provider-failure';
import { CompactionService } from './compaction.service';
import {
  CompactionQuotaWait,
  compactionQuotaWait,
} from './compaction-quota-wait';

const chatId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ownerId = 'owner-1';
const now = new Date('2026-09-01T00:00:00.000Z');

function message(seq: number, role: Message['role'] = 'user'): Message {
  return {
    id: `bbbbbbbb-bbbb-4bbb-8bbb-${seq.toString().padStart(12, '0')}`,
    chatId,
    seq,
    role,
    senderUserId: role === 'user' ? ownerId : null,
    parts: [{ type: 'text', text: `message ${seq}` }],
    attachments: [],
    usage: null,
    absorbedThroughSeq: null,
    inReplyTo: null,
    createdAt: now,
    revisedAt: null,
  };
}

/**
 * The absorbable prefix an attempt's plan hands to the summary request. It
 * starts strictly above `previousCheckpoint.absorbedThroughSeq`, whose stored
 * checkpoint is replayed in its place.
 */
function plan(): CompactionPlan {
  return {
    uptoSeq: 2,
    absorb: toStoredMessages([message(2, 'assistant')]),
  };
}

const previousCheckpoint: CheckpointMessage = {
  ...message(1, 'checkpoint'),
  absorbedThroughSeq: 1,
  parts: [createCompactionCheckpointPart('previous checkpoint')],
};

const sourceAttemptId = '22222222-2222-4222-8222-222222222222';

const sourceRun: Run = {
  workspacePin: null,
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  kind: 'turn',
  origin: 'owner',
  chatId,
  messageId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  userId: ownerId,
  modelId: 'source-model-1',
  selector: 'source-model-1',
  activeAttemptId: null,
  completedAttemptId: sourceAttemptId,
  turnToolAvailability: [],
  status: 'completed',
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
  selectedEffort: null,
  selectionRevision: null,
  permissionMode: 'default' as const,
  followUpAction: null,
  sourceRunId: null,
};

const sourceReceipt: SystemPromptReceipt = {
  id: '11111111-1111-4111-8111-111111111111',
  ownerUserId: ownerId,
  runId: sourceRun.id,
  attemptId: sourceAttemptId,
  source: 'project_default',
  systemPrompt: 'the source run system prompt',
  promptHash: 'source-prompt-hash',
  createdAt: now,
};

function makeService(client: ModelClient = createFakeModelClient(['summary'])) {
  const db: Db = drizzle.mock();

  const tenantDb = new TenantDbService({
    transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
  });

  vi.spyOn(tenantDb, 'runAs').mockImplementation(
    async <T>(_userId: string, callback: (tx: Db) => Promise<T>) =>
      callback(db),
  );

  const models = {
    createClient: vi.fn((_modelId: string) => client),
  };

  return {
    service: new CompactionService(tenantDb, models),
    models,
    client,
  };
}

type StreamOverrides = Parameters<typeof wrapStreamTextResult>[1];

/** A fake client that records what `streamText` was handed and lets a test
 * substitute the provider-side `toolCalls`/`finishReason` promises. */
function recordingClient(options?: {
  responses?: Array<string>;
  contextWindowTokens?: number;
  overrides?: StreamOverrides;
}) {
  const base = createFakeModelClient(
    options?.responses ?? ['summary text'],
    options?.contextWindowTokens ?? 128_000,
  );

  const calls: Array<ModelStreamInput> = [];

  const client: ModelClient = {
    ...base,
    streamText: (input: ModelStreamInput) => {
      calls.push(input);

      return wrapStreamTextResult(
        base.streamText(input),
        options?.overrides ?? {},
      );
    },
  };

  return { client, calls };
}

function failingClient(error: Error): ModelClient {
  return {
    ...createFakeModelClient(['summary']),
    streamText: () => {
      throw error;
    },
  };
}

const validTool: ModelToolDeclaration = {
  id: 'search',
  description: 'Search things.',
  inputSchema: { type: 'object', properties: {} },
};

/**
 * The threshold variant needs only the active checkpoint read; the window
 * variant additionally resolves its source run and that run's receipt.
 */
function mockReads(options?: {
  previous?: CheckpointMessage;
  source?: { run: Run; receipt?: SystemPromptReceipt | undefined } | undefined;
}) {
  const findActive = vi
    .spyOn(MessagesRepository.prototype, 'findActiveCheckpoint')
    .mockResolvedValue(options?.previous);

  const findRun = vi.spyOn(
    RunsRepository.prototype,
    'findCompletedReplyRunBefore',
  );

  findRun.mockResolvedValue(
    options?.source
      ? { run: options.source.run, triggeringUserSeq: 1 }
      : undefined,
  );

  const findReceipt = vi
    .spyOn(SystemPromptReceiptsRepository.prototype, 'findByAttempt')
    .mockResolvedValue(options?.source?.receipt);

  return { findActive, findRun, findReceipt };
}

describe('CompactionService pure message boundary', () => {
  it('copies stored messages and rejects malformed JSON parts', () => {
    expect(toStoredMessages([message(1)])).toEqual([message(1)]);
    expect(() => toStoredMessages([{ ...message(1), parts: [null] }])).toThrow(
      /Malformed message part/,
    );
  });
});

describe('CompactionService.summarizeCheckpoint (threshold variant)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('summarizes with the attempt own client, prompt, schema-only tools and instruction', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    const { findActive } = mockReads({ previous: previousCheckpoint });

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'threshold',
      reservedOutputTokens: 64_000,
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      client,
      system: 'the attempt pre-rebake system prompt',
      toolDeclarations: [validTool],
      effort: 'high',
    });

    // The read is scoped to the checkpoint that is active for THIS turn.
    expect(findActive).toHaveBeenCalledWith(chatId, ownerId, { beforeSeq: 3 });

    const sent = calls[0];
    expect(sent?.system).toBe('the attempt pre-rebake system prompt');
    // provider-api-selection D5: the request prefix IS the conversation's
    // prefix, so it shares the turn's own cache identity on the main lane.
    expect(sent?.chat).toStrictEqual({ id: chatId, lane: 'main' });
    expect(sent?.toolChoice).toBe('none');
    expect(sent?.effort).toBe('high');
    // The output reserve reaches the composer's PDF page bound (pdf-media D5).
    expect(sent?.reservedOutputTokens).toBe(64_000);

    // Schema-only declarations: named and described, never executable — the
    // summarizer has no tool to call even though the turn's tools are declared.
    const tools: ToolSet = sent?.tools ?? {};
    expect(Object.keys(tools)).toEqual(['search']);
    expect(Object.values(tools).map((entry) => entry.execute)).toEqual([
      undefined,
    ]);

    // The trailing instruction is the threshold one, after the compacted
    // prefix (previous checkpoint first, then the absorbed turns).
    expect(sent?.messages.at(-1)).toEqual({
      role: 'user',
      content: COMPACTION_INSTRUCTION,
    });
    const rendered = JSON.stringify(sent?.messages);
    expect(rendered).toContain('previous checkpoint');
    expect(rendered.indexOf('previous checkpoint')).toBeLessThan(
      rendered.indexOf('message 2'),
    );

    expect(summary).toMatchObject({
      uptoSeq: 2,
      summary: 'summary text',
    });
  });

  it('loads the checkpoint active at the boundary reply sequence', async () => {
    const { client } = recordingClient();
    const setup = makeService(client);
    const { findActive } = mockReads({ previous: previousCheckpoint });

    await setup.service.summarizeCheckpoint({
      variant: 'boundary',
      chatId,
      userId: ownerId,
      plan: plan(),
      closedReply: [{ role: 'assistant', content: 'The closing reply.' }],
      client,
      system: 'system',
      toolDeclarations: [],
      focus: null,
      reservedOutputTokens: null,
    });

    expect(findActive).toHaveBeenCalledWith(chatId, ownerId, { beforeSeq: 3 });
  });

  it('omits effort and media from the request and the recorded usage when the turn had none', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads();

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'threshold',
      reservedOutputTokens: null,
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      client,
      system: 'system',
      toolDeclarations: [],
    });

    expect(Object.keys(calls[0] ?? {})).not.toContain('effort');
    expect(Object.keys(calls[0] ?? {})).not.toContain('media');
    expect(summary?.usage).not.toHaveProperty('effort');
  });

  it('records the summarization call usage with the attempt model and billing', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const { client } = recordingClient();
    Object.assign(client, { billing: 'subscription' });
    const setup = makeService(client);
    mockReads();

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'threshold',
      reservedOutputTokens: null,
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      client,
      system: 'system',
      toolDeclarations: [],
      effort: 'high',
    });

    expect(summary?.usage).toMatchObject({
      modelId: 'fake-model',
      effort: 'high',
      billing: 'subscription',
      status: 'completed',
      finishReason: 'stop',
      latencyMs: 0,
    });
  });

  it('sends no tools at all when the attempt declared none', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads();

    await setup.service.summarizeCheckpoint({
      variant: 'threshold',
      reservedOutputTokens: null,
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      client,
      system: 'system',
      toolDeclarations: [],
    });

    // `tools` is absent rather than an empty set, so a tool-less request is
    // byte-identical to the turn's own tool-less request.
    expect(Object.keys(calls[0] ?? {})).not.toContain('tools');
  });

  it('rejects the summary when the provider returned a tool call despite toolChoice none', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const { client } = recordingClient({
      overrides: {
        toolCalls: () => ({
          value: Promise.resolve([
            { toolCallId: 't1', toolName: 'search', input: {} },
          ]),
        }),
        finishReason: () => ({ value: Promise.resolve('stop') }),
      },
    });

    const setup = makeService(client);
    mockReads();

    // A checkpoint may be summary text and nothing else: this request declared
    // no tools, so a call has no executor here and its output is not text.
    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client,
        system: 'system',
        toolDeclarations: [],
      }),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      `Compaction summary came back empty for chat ${chatId}; proceeding without a checkpoint`,
    );
  });

  it('rejects the summary when the provider ended on tool calls', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const { client } = recordingClient({
      overrides: {
        toolCalls: () => ({ value: Promise.resolve([]) }),
        finishReason: () => ({ value: Promise.resolve('tool-calls') }),
      },
    });

    const setup = makeService(client);
    mockReads();

    // A provider that ignored `toolChoice: 'none'` is the same rejection, even
    // when its tool-call list came back empty.
    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client,
        system: 'system',
        toolDeclarations: [],
      }),
    ).resolves.toBeNull();
  });

  it('keeps the summary when the provider tool-call promise rejects', async () => {
    const { client } = recordingClient({
      overrides: {
        toolCalls: () => ({
          value: Promise.reject(new Error('no tool calls reported')),
        }),
      },
    });

    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client,
        system: 'system',
        toolDeclarations: [],
      }),
    ).resolves.toMatchObject({ summary: 'summary text' });
  });

  it('warns and returns null for an empty summary', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const { client } = recordingClient({ responses: [''] });
    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client,
        system: 'system',
        toolDeclarations: [],
      }),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      `Compaction summary came back empty for chat ${chatId}; proceeding without a checkpoint`,
    );
  });

  it('warns and returns null when the provider call fails outright', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const base = createFakeModelClient(['summary']);

    const client: ModelClient = {
      ...base,
      streamText: () => {
        throw new Error('provider unavailable');
      },
    };

    const setup = makeService(client);
    mockReads();

    // The request already fits its window, so a checkpoint is a nice-to-have:
    // the attempt proceeds without one instead of failing the turn.
    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client,
        system: 'system',
        toolDeclarations: [],
      }),
    ).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      `Compaction summary failed for chat ${chatId}; proceeding without a checkpoint`,
    );
  });

  it('retains an admitted quota wait when the reset threshold passes during propagation', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const failure = new ProviderFailure('quota exhausted', {
      code: 'quota_exhausted',
      resetsAt: now.getTime() + 60_001,
    });

    const base = createFakeModelClient(['summary']);

    const client: ModelClient = {
      ...base,
      streamText: () => {
        throw failure;
      },
    };

    const setup = makeService(client);
    mockReads();

    const result = setup.service.summarizeCheckpoint({
      variant: 'threshold',
      reservedOutputTokens: null,
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      client,
      system: 'system',
      toolDeclarations: [],
      quotaWait: { maxSeconds: 691_200, request: undefined },
    });

    await expect(result).rejects.toMatchObject({
      name: 'CompactionQuotaWait',
      message: 'Compaction summary is waiting for provider quota to reset.',
      awaiting: {
        kind: 'quota',
        failureClass: 'quota_exhausted',
        resetsAt: new Date(now.getTime() + 60_001).toISOString(),
        resumeAt: 'request',
        waitCount: 1,
      },
    });
    const admitted: unknown = await result.catch((error: unknown) => error);
    expect(admitted).toBeInstanceOf(CompactionQuotaWait);
    clock.mockReturnValue(now.getTime() + 60_002);
    expect(
      compactionQuotaWait(admitted, {
        maxSeconds: 691_200,
        request: undefined,
      }),
    ).toBe(admitted);
  });

  it('continues without a checkpoint when quota waiting is not allowed', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const cases = [
      {
        failure: new ProviderFailure('quota exhausted', {
          code: 'quota_exhausted',
          resetsAt: now.getTime() + 691_200_001,
        }),
        waitCount: 0,
      },
      {
        failure: new ProviderFailure('quota exhausted', {
          code: 'quota_exhausted',
          resetsAt: now.getTime() + 3_600_000,
        }),
        waitCount: 4,
      },
      {
        failure: new ProviderFailure('quota exhausted', {
          code: 'quota_exhausted',
          resetsAt: now.getTime() + 3_600_000,
          toolCallStarted: true,
        }),
        waitCount: 0,
      },
      {
        failure: new ProviderFailure('quota exhausted', {
          code: 'quota_exhausted',
        }),
        waitCount: 0,
      },
    ];

    for (const { failure, waitCount } of cases) {
      const base = createFakeModelClient(['summary']);

      const client: ModelClient = {
        ...base,
        streamText: () => {
          throw failure;
        },
      };

      const setup = makeService(client);
      mockReads();

      await expect(
        setup.service.summarizeCheckpoint({
          variant: 'threshold',
          reservedOutputTokens: null,
          chatId,
          userId: ownerId,
          triggeringUserSeq: 3,
          plan: plan(),
          client,
          system: 'system',
          toolDeclarations: [],
          quotaWait: {
            maxSeconds: 691_200,
            request: {
              resumeAt: 'request',
              waitCount,
              generation: 1,
            },
          },
        }),
      ).resolves.toBeNull();
    }
  });

  it('rethrows the original failure when the attempt was aborted', async () => {
    const controller = new AbortController();
    const aborted = new Error('aborted mid-stream');
    const base = createFakeModelClient(['summary']);

    const client: ModelClient = {
      ...base,
      streamText: () => {
        controller.abort();
        throw aborted;
      },
    };

    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client,
        system: 'system',
        toolDeclarations: [],
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(aborted);
  });

  it('refuses to start once the attempt signal is already aborted', async () => {
    const setup = makeService();
    const { findActive } = mockReads();
    const controller = new AbortController();
    const aborted = new Error('attempt aborted before summarizing');
    controller.abort(aborted);

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        client: setup.client,
        system: 'system',
        toolDeclarations: [],
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(aborted);
    // No summary call, and no read of the checkpoint lineage either.
    expect(findActive).not.toHaveBeenCalled();
  });
});

describe('CompactionService.summarizeCheckpoint (window variant)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('summarizes with the previous completed run model, receipt prompt and persisted effort', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);

    const { findRun, findReceipt } = mockReads({
      previous: previousCheckpoint,
      source: { run: { ...sourceRun, effort: 'high' }, receipt: sourceReceipt },
    });

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'window',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      reservedOutputTokens: 10,
    });

    // The source is the previous completed run, scoped below this turn.
    expect(findRun).toHaveBeenCalledWith(chatId, ownerId, { beforeSeq: 3 });
    expect(findReceipt).toHaveBeenCalledWith(
      sourceRun.id,
      sourceAttemptId,
      ownerId,
    );
    // The TARGET model cannot hold the prefix, so it is not the one asked.
    expect(setup.models.createClient).toHaveBeenCalledWith('source-model-1');

    const sent = calls[0];
    // The source run own receipt prompt, so the prefix stays cache-aligned
    // with the history that run actually replayed.
    expect(sent?.system).toBe(sourceReceipt.systemPrompt);
    expect(sent?.effort).toBe('high');
    expect(sent?.chat).toStrictEqual({ id: chatId, lane: 'main' });
    // A summary is text only: no declarations ride along here.
    expect(Object.keys(sent ?? {})).not.toContain('tools');
    expect(sent?.toolChoice).toBe('none');
    expect(sent?.messages.at(-1)).toEqual({
      role: 'user',
      content: COMPACTION_INSTRUCTION,
    });

    expect(summary).toMatchObject({ uptoSeq: 2, summary: 'summary text' });
    expect(summary?.usage).toMatchObject({ effort: 'high' });
  });

  it('omits effort when the source run persisted none', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'window',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      reservedOutputTokens: 10,
    });

    expect(Object.keys(calls[0] ?? {})).not.toContain('effort');
    expect(summary?.usage).not.toHaveProperty('effort');
  });

  it('fails context_incompatible when there is no previous completed run to summarize', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      }),
    ).rejects.toBeInstanceOf(ContextIncompatibleError);
    expect(calls).toHaveLength(0);
  });

  it('fails context_incompatible when the source run has no completed attempt to read a receipt from', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);

    const { findReceipt } = mockReads({
      source: { run: { ...sourceRun, completedAttemptId: null } },
    });

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      }),
    ).rejects.toMatchObject({
      code: 'context_incompatible',
      message:
        'The complete request exceeds the target model context window and no previous completed run can summarize its history.',
    });
    expect(calls).toHaveLength(0);
    expect(findReceipt).not.toHaveBeenCalled();
  });

  it('fails context_incompatible when its receipt is gone', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: undefined } });

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      }),
    ).rejects.toMatchObject({
      code: 'context_incompatible',
      message:
        'The complete request exceeds the target model context window and no previous completed run can summarize its history.',
    });
    expect(calls).toHaveLength(0);
  });

  it('names the unavailable source model and keeps its cause', async () => {
    const setup = makeService();
    const modelError = new Error('model unavailable');
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });
    setup.models.createClient.mockImplementation(() => {
      throw modelError;
    });

    const failure = await setup.service
      .summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ContextIncompatibleError);
    expect(failure).toMatchObject({
      message:
        "Source model 'source-model-1' is unavailable to summarize the history this request carries.",
      cause: modelError,
    });
  });

  it('fails context_incompatible when the source model cannot fit the summary request either', async () => {
    const { client, calls } = recordingClient({ contextWindowTokens: 1000 });
    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const failure = await setup.service
      .summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10_000_000,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ContextIncompatibleError);
    expect(failure).toMatchObject({
      message:
        'The complete request exceeds the target model context window and its source model cannot fit that history either.',
    });
    expect(calls).toHaveLength(0);
  });

  it('fails context_incompatible when the source model returns no usable summary', async () => {
    const { client } = recordingClient({ responses: [''] });
    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      }),
    ).rejects.toMatchObject({
      message: 'Source-model summarization returned no valid text summary.',
    });
  });

  it('wraps a source-model failure and preserves its cause', async () => {
    const boom = new Error('provider exploded');
    const base = createFakeModelClient(['summary']);

    const client: ModelClient = {
      ...base,
      streamText: () => {
        throw boom;
      },
    };

    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const failure = await setup.service
      .summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ContextIncompatibleError);
    expect(failure).toMatchObject({
      message:
        'Source-model summarization of the history this request carries failed.',
      cause: boom,
    });
  });

  it('carries an eligible quota wait when the source is the same model', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const failure = new ProviderFailure('quota exhausted', {
      code: 'quota_exhausted',
      resetsAt: now.getTime() + 60_001,
    });

    const setup = makeService(failingClient(failure));
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const result = setup.service.summarizeCheckpoint({
      variant: 'window',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      reservedOutputTokens: 10,
      quotaWait: {
        maxSeconds: 691_200,
        request: undefined,
        modelId: 'source-model-1',
      },
    });

    await expect(result).rejects.toMatchObject({
      awaiting: {
        kind: 'quota',
        failureClass: 'quota_exhausted',
        resetsAt: new Date(now.getTime() + 60_001).toISOString(),
        resumeAt: 'request',
        waitCount: 1,
      },
    });
  });

  it('keeps a different source model quota failure a side-call failure', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const failure = new ProviderFailure('quota exhausted', {
      code: 'quota_exhausted',
      resetsAt: now.getTime() + 60_001,
    });

    const setup = makeService(failingClient(failure));
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const thrown = await setup.service
      .summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
        quotaWait: {
          maxSeconds: 691_200,
          request: undefined,
          modelId: 'current-run-model',
        },
      })
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ContextIncompatibleError);
    expect(thrown).toHaveProperty('cause', failure);
  });

  it('keeps a source-model quota failure terminal without a Run quota policy', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const failure = new ProviderFailure('quota exhausted', {
      code: 'quota_exhausted',
      resetsAt: now.getTime() + 60_001,
    });

    const setup = makeService(failingClient(failure));
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const thrown = await setup.service
      .summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
      })
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ContextIncompatibleError);
  });

  it('rethrows the original failure when the window summary was aborted', async () => {
    const controller = new AbortController();
    const aborted = new Error('aborted mid-summary');
    const base = createFakeModelClient(['summary']);

    const client: ModelClient = {
      ...base,
      streamText: () => {
        controller.abort();
        throw aborted;
      },
    };

    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        reservedOutputTokens: 10,
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(aborted);
  });
});

describe('CompactionService.summarizeCheckpoint (owner Run)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the Run model, stored prompt, effort, no tools, and owner instruction', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads({
      previous: previousCheckpoint,
      source: { run: sourceRun, receipt: sourceReceipt },
    });

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'owner',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      previousCheckpoint,
      client,
      instruction: renderCompactionInstruction('owner'),
      effort: 'high',
      reservedOutputTokens: 10,
    });

    expect(summary?.summary).toBe('summary text');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      system: 'the source run system prompt',
      effort: 'high',
      toolChoice: 'none',
    });
    expect(calls[0]?.tools).toBeUndefined();
    expect(calls[0]?.messages.at(-1)).toEqual({
      role: 'user',
      content: renderCompactionInstruction('owner'),
    });
    expect(calls[0]?.messages.at(-1)?.content).not.toContain(
      'newer triggering user message',
    );
    expect(COMPACTION_INSTRUCTION).toContain(
      'The newer triggering user message follows that prefix',
    );
  });

  it('fails an owner Run when the summary is empty and omits system without a source Run', async () => {
    const { client, calls } = recordingClient({ responses: [''] });
    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'owner',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        previousCheckpoint: undefined,
        client,
        reservedOutputTokens: 10,
      }),
    ).rejects.toThrow('Compaction summary returned no valid text summary.');

    expect(Object.keys(calls[0] ?? {})).not.toContain('system');
  });
  it('falls back to the source Run model, receipt and effort when the owner request does not fit', async () => {
    const { client: ownerClient } = recordingClient({ contextWindowTokens: 1 });
    const { client: sourceClient, calls } = recordingClient();
    const setup = makeService(ownerClient);

    const createClient = vi
      .spyOn(setup.models, 'createClient')
      .mockReturnValue(sourceClient);

    const reads = mockReads({
      previous: previousCheckpoint,
      source: {
        run: { ...sourceRun, effort: 'high' },
        receipt: sourceReceipt,
      },
    });

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'owner',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 3,
      plan: plan(),
      previousCheckpoint,
      client: ownerClient,
      effort: 'low',
      reservedOutputTokens: 10,
    });

    expect(summary?.summary).toBe('summary text');
    expect(createClient).toHaveBeenCalledWith(sourceRun.modelId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      system: sourceReceipt.systemPrompt,
      effort: 'high',
    });
    expect(calls[0]?.messages.at(-1)).toEqual({
      role: 'user',
      content: renderCompactionInstruction('owner'),
    });
    expect(calls[0]?.messages.at(-1)?.content).not.toContain(
      'newer triggering user message',
    );

    expect(reads.findActive).not.toHaveBeenCalled();
  });

  it('fails with context-incompatible when no source Run can fit a non-fitting owner request', async () => {
    const { client, calls } = recordingClient({ contextWindowTokens: 1 });
    const setup = makeService(client);
    const reads = mockReads();

    await expect(
      setup.service.summarizeCheckpoint({
        variant: 'owner',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 3,
        plan: plan(),
        previousCheckpoint: undefined,
        client,
        reservedOutputTokens: 10,
      }),
    ).rejects.toBeInstanceOf(ContextIncompatibleError);

    expect(calls).toHaveLength(0);
    expect(reads.findRun).toHaveBeenCalledTimes(1);
  });
});

describe('CompactionService.summarizeCheckpoint (owner attachments)', () => {
  const imageId = '0192f3a4-5b6c-7d8e-9f01-00000000000a';

  const { resolver: media } = fakeResolver([
    descriptor(imageId, { name: 'shot.png' }),
  ]);

  /** An absorbable prefix whose user turn carries one owner attachment. */
  const attachmentPlan = (): CompactionPlan => ({
    uptoSeq: 3,
    absorb: toStoredMessages([
      {
        ...message(2),
        parts: [
          { type: 'file', mediaType: 'image/png', url: `media://${imageId}` },
          { type: 'text', text: 'look at this' },
        ],
      },
      message(3, 'assistant'),
    ]),
  });

  /** The provider prompt's user file parts and its serialized form. */
  const sentImages = (models: ScriptedModelsService) => {
    const prompt = models.prompts.at(-1) ?? [];

    return {
      files: prompt.flatMap((entry) =>
        entry.role === 'user'
          ? entry.content.flatMap((part) =>
              part.type === 'file' ? [part.mediaType] : [],
            )
          : [],
      ),
      text: JSON.stringify(prompt),
    };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('carries an attachment as an image part in a request without tool declarations', async () => {
    const models = new ScriptedModelsService();
    models.register('vision', { kind: 'complete', text: 'summary text' });
    models.registerInput('vision', ['text', 'image']);
    const client = models.createClient('vision');
    const setup = makeService(client);
    mockReads();

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'threshold',
      reservedOutputTokens: null,
      chatId,
      userId: ownerId,
      triggeringUserSeq: 4,
      plan: attachmentPlan(),
      client,
      system: 'system',
      toolDeclarations: [],
      media,
    });

    expect(summary).toMatchObject({ summary: 'summary text' });
    const sent = sentImages(models);
    expect(sent.files).toEqual(['image/png']);
    expect(sent.text).toContain(`Image 1 (media://${imageId}):`);
  });

  it('keeps owner attachments in the context-sized summary request', async () => {
    const models = new ScriptedModelsService();
    models.register('vision', { kind: 'complete', text: 'summary text' });
    models.registerInput('vision', ['text', 'image']);

    const client = models.createClient('vision');

    const setup = makeService(client);
    mockReads();

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'owner',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 4,
      plan: attachmentPlan(),
      previousCheckpoint: undefined,
      reservedOutputTokens: 10,
      client,
      media,
    });

    expect(summary).toMatchObject({ summary: 'summary text' });
    expect(sentImages(models).files).toEqual(['image/png']);
  });

  it('gives a text-only source model the omitted placeholder and no image part', async () => {
    const models = new ScriptedModelsService();
    models.register('source-model-1', {
      kind: 'complete',
      text: 'summary text',
    });
    const setup = makeService(models.createClient('source-model-1'));
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    await setup.service.summarizeCheckpoint({
      variant: 'window',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 4,
      plan: attachmentPlan(),
      reservedOutputTokens: 10,
      media,
    });

    const sent = sentImages(models);
    expect(sent.files).toEqual([]);
    expect(sent.text).toContain(
      `[image media://${imageId} shot.png 1600×900, omitted: this model has no image input]`,
    );
  });

  it('sizes an attachment as its placeholder for a source model that declares no input', async () => {
    // As an image this one alone is past the window (ceil(w×h/750) tokens).
    const { resolver } = fakeResolver([
      descriptor(imageId, { modelWidth: 10_000, modelHeight: 10_000 }),
    ]);

    const { client, calls } = recordingClient();
    expect(client.input).toBeUndefined();
    const setup = makeService(client);
    mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

    const summary = await setup.service.summarizeCheckpoint({
      variant: 'window',
      chatId,
      userId: ownerId,
      triggeringUserSeq: 4,
      plan: attachmentPlan(),
      reservedOutputTokens: 10,
      media: resolver,
    });

    expect(summary).toMatchObject({ summary: 'summary text' });
    expect(calls[0]?.media).toBe(resolver);
  });

  describe('a PDF attachment', () => {
    const pdfId = '0192f3a4-5b6c-7d8e-9f01-00000000000b';

    const pdfPlan = (): CompactionPlan => ({
      uptoSeq: 3,
      absorb: toStoredMessages([
        {
          ...message(2),
          parts: [
            {
              type: 'file',
              mediaType: 'application/pdf',
              url: `media://${pdfId}`,
              filename: 'paper.pdf',
            },
            { type: 'text', text: 'summarize this' },
          ],
        },
        message(3, 'assistant'),
      ]),
    });

    const pdfMedia = () =>
      fakeResolver([pdfDescriptor(pdfId, { name: 'paper.pdf', pages: 15 })])
        .resolver;

    it('reaches a summarizer that declares pdf input as a PDF file part', async () => {
      const models = new ScriptedModelsService();
      models.register('reader', { kind: 'complete', text: 'summary text' });
      models.registerInput('reader', ['text', 'pdf']);
      const client = models.createClient('reader');
      const setup = makeService(client);
      mockReads();

      await setup.service.summarizeCheckpoint({
        variant: 'threshold',
        reservedOutputTokens: null,
        chatId,
        userId: ownerId,
        triggeringUserSeq: 4,
        plan: pdfPlan(),
        client,
        system: 'system',
        toolDeclarations: [],
        media: pdfMedia(),
      });

      const sent = sentImages(models);
      expect(sent.files).toEqual(['application/pdf']);
      expect(sent.text).toContain(`PDF 1 (media://${pdfId}):`);
    });

    it('reaches a source model without pdf input as the omitted placeholder', async () => {
      const models = new ScriptedModelsService();
      models.register('source-model-1', {
        kind: 'complete',
        text: 'summary text',
      });
      models.registerInput('source-model-1', ['text', 'image']);
      const setup = makeService(models.createClient('source-model-1'));
      mockReads({ source: { run: sourceRun, receipt: sourceReceipt } });

      await setup.service.summarizeCheckpoint({
        variant: 'window',
        chatId,
        userId: ownerId,
        triggeringUserSeq: 4,
        plan: pdfPlan(),
        reservedOutputTokens: 10,
        media: pdfMedia(),
      });

      const sent = sentImages(models);
      expect(sent.files).toEqual([]);
      expect(sent.text).toContain(
        `[pdf media://${pdfId} paper.pdf 15 pages, omitted: this model has no PDF input]`,
      );
    });
  });
});

describe('CompactionService.computeBoundarySummary', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('The summary request reuses the live prefix and adds one instruction', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads({ previous: previousCheckpoint });

    const livePrefixMessages = [
      { role: 'user' as const, content: 'live dispatch message' },
    ];

    const closedReply = [
      ...livePrefixMessages,
      { role: 'assistant' as const, content: 'closed reply' },
    ];

    const summary = await setup.service.computeBoundarySummary({
      chatId,
      userId: ownerId,
      plan: { ...plan(), uptoSeq: 4 },
      closedReply,
      client,
      system: 'live system prompt',
      toolDeclarations: [validTool],
      focus: null,
      effort: 'high',
      reservedOutputTokens: 10,
    });

    expect(summary).toMatchObject({ uptoSeq: 4, summary: 'summary text' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      system: 'live system prompt',
      effort: 'high',
      toolChoice: 'none',
    });

    expect(calls[0]?.tools?.['search']).toBeDefined();
    const messages = calls[0]?.messages ?? [];
    expect(messages).toHaveLength(closedReply.length + 1);
    expect(messages.slice(0, livePrefixMessages.length)).toEqual(
      livePrefixMessages,
    );
    expect(messages.at(-2)).toEqual(closedReply.at(-1));
    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: renderCompactionInstruction('owner'),
    });
  });

  it('wraps an eligible quota failure for a boundary summary', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    const failure = new ProviderFailure('rate limited', {
      code: 'rate_limited',
      resetsAt: now.getTime() + 60_001,
    });

    const base = createFakeModelClient(['summary']);

    const client: ModelClient = {
      ...base,
      streamText: () => {
        throw failure;
      },
    };

    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.computeBoundarySummary({
        chatId,
        userId: ownerId,
        plan: { ...plan(), uptoSeq: 4 },
        closedReply: [{ role: 'assistant', content: 'closed reply' }],
        client,
        system: 'live system prompt',
        toolDeclarations: [],
        focus: null,
        reservedOutputTokens: 10,
        quotaWait: {
          maxSeconds: 691_200,
          request: undefined,
        },
      }),
    ).rejects.toMatchObject({
      name: 'CompactionQuotaWait',
      awaiting: {
        kind: 'quota',
        failureClass: 'rate_limited',
        resetsAt: new Date(now.getTime() + 60_001).toISOString(),
        resumeAt: 'request',
        waitCount: 1,
      },
    });
  });

  it('A compact steer with another model uses the live attempt client', async () => {
    const { client: liveClient, calls: liveCalls } = recordingClient();

    const { client: configuredClient, calls: configuredCalls } =
      recordingClient();

    const setup = makeService(configuredClient);
    mockReads({ previous: previousCheckpoint });

    await setup.service.computeBoundarySummary({
      chatId,
      userId: ownerId,
      plan: { ...plan(), uptoSeq: 4 },
      closedReply: [{ role: 'assistant', content: 'closed reply' }],
      client: liveClient,
      system: 'attempt prompt',
      toolDeclarations: [],
      focus: null,
      reservedOutputTokens: 10,
    });

    expect(liveCalls).toHaveLength(1);
    expect(configuredCalls).toHaveLength(0);
    expect(liveCalls[0]?.system).toBe('attempt prompt');
  });

  it('adds the first command focus paragraph to the owner instruction', async () => {
    const { client, calls } = recordingClient();
    const setup = makeService(client);
    mockReads();

    await setup.service.computeBoundarySummary({
      chatId,
      userId: ownerId,
      plan: { ...plan(), uptoSeq: 4 },
      closedReply: [{ role: 'assistant', content: 'closed reply' }],
      client,
      system: 'live system prompt',
      toolDeclarations: [],
      focus: 'Keep the migration detail.',
      reservedOutputTokens: 10,
    });

    expect(calls[0]?.messages.at(-1)).toEqual({
      role: 'user',
      content: renderCompactionInstruction(
        'owner',
        'Keep the migration detail.',
      ),
    });

    expect(JSON.stringify(calls[0]?.messages.at(-1))).toContain(
      'Keep the migration detail.',
    );
  });

  it('returns null when the boundary summary is empty', async () => {
    const { client, calls } = recordingClient({ responses: [''] });
    const setup = makeService(client);
    mockReads();

    await expect(
      setup.service.computeBoundarySummary({
        chatId,
        userId: ownerId,
        plan: { ...plan(), uptoSeq: 4 },
        closedReply: [{ role: 'assistant', content: 'closed reply' }],
        client,
        system: 'live system prompt',
        toolDeclarations: [],
        focus: null,
        reservedOutputTokens: 10,
      }),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });
});
