/**
 * Reasoning-token end-to-end proof through the real loop, without tools: the
 * reasoning<->text cross-flush. The flush ahead of a tool call is proven in
 * `run-execution-tools.integration.test.ts`. A mock reasoning model emits a
 * thinking stream, then the answer; the run captures reasoning-delta and
 * persists `reasoning.delta` run-events IN STREAM ORDER — before the answer
 * text (the cross-flush fix) — and, on completion, persists the accumulated
 * thinking as a leading `reasoning` part of the assistant message so it
 * survives a reload. Proves capture -> persist (events) -> persist (message)
 * -> ordering against a live DB.
 *
 * TEST_DATABASE_URL-gated; run by test:integration.
 */

import { streamText } from 'ai';
import { compileTestPermissionPolicy } from '../testing/tool-permission-policy';
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';
import { noopEmbedDispatch } from '../testing/search-embed-dispatch.stub';
import { noopQueryEmbedder } from '../testing/chat-search-query-embedder.stub';
import { noopReindexDispatch } from '../testing/search-reindex-dispatch.stub';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { type Sql } from 'postgres';

import { TenantDbService, type Db } from '../db/tenant-db.service';
import {
  type ModelClient,
  type ModelStreamInput,
} from '../models/model-client';
import type { SystemModelCatalogEntry } from '../models/model-catalog';
import type { RunModelCapability } from '../runs/run-execution.service';
import {
  fakeResolveSelection,
  unexpectedCreateClient,
} from '../testing/fake-model-selection';
import { SystemPromptsService } from '../system-prompts/system-prompts.service';
import type { KnowledgeToolCandidateResolverPort } from '../knowledge/knowledge-tool-candidate-resolver';
import { toolRegistry } from '../tools/registry';
import { ChatsRepository, MessagesRepository } from './chats-repository';
import { isTextPart, type TextPart } from './context-builder';
import { isRecord } from '@workspace/runtime-safety';
import { MemoryService } from '../memory/memory.service';
import { RecencyDigestService } from './recency-digest.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import type { CompactionCapability } from '../compaction/compaction.service';
import type { TitleCapability } from '../titles/title.service';
import { RunExecutionService } from '../runs/run-execution.service';
import { buildRunExecutionService } from '../testing/run-execution-service-builder.test-fixture';
import { noopSkillCatalog } from '../testing/skill-catalog.stub';
import { type KnowledgeToolResolver } from '../tools/types';
import { RunEventsRepository, RunsRepository } from '../runs/runs-repository';
import { SearchIndexService } from '../search/search-index.service';

const TEST_DB_URL = process.env['TEST_DATABASE_URL'];
const describeIfDb = TEST_DB_URL ? describe : describe.skip;

type SqlClient = Sql;

const knowledgeResolver: KnowledgeToolResolver = {
  listForOwnerPage: () => Promise.resolve({ spaces: [] }),
  resolveBindingForOwnerById: () => Promise.resolve(undefined),
  createAdapter: () => ({
    search: () => Promise.resolve([]),
    resolveHostPath: () =>
      Promise.reject(new Error('Knowledge adapter is not exercised')),
    isInsideSpace: () => Promise.resolve(true),
  }),
};

const testModelEntry: SystemModelCatalogEntry = {
  id: 'mock',
  source: 'system',
  contextWindowTokens: 128_000,
  input: ['text'],
  provider: 'mock',
  providerModelId: 'mock',
  systemPromptTemplate: 'Test prompt: default',
  systemPromptSource: 'project_default',
  referencesSkills: false,
};

const models: RunModelCapability = {
  validateModelSelection: () => testModelEntry,
  resolveEffortSelection: () => undefined,
  resolveSelection: fakeResolveSelection({
    validateModelSelection: () => testModelEntry,
    resolveEffortSelection: () => undefined,
    defaultSelector: testModelEntry.id,
  }),
  createClient: unexpectedCreateClient('Reasoning loop integration'),
};

const knowledgeCandidates: KnowledgeToolCandidateResolverPort = {
  resolve: () =>
    Promise.resolve(
      [...toolRegistry().values()].map((tool) => ({
        source: { type: 'code_owned' as const },
        state: 'available' as const,
        tool,
      })),
    ),
};

/** Asserts a run-event payload carries a string `text` field. */
function assertPayloadText(
  payload: unknown,
): asserts payload is { text: string } {
  if (!isRecord(payload) || typeof payload.text !== 'string') {
    throw new Error('Expected reasoning.delta payload with a text field');
  }
}

function createMockModelClient(model: MockLanguageModelV3): ModelClient {
  return {
    model: 'mock',
    provider: 'mock',
    contextWindowTokens: 128_000,
    streamText(input: ModelStreamInput) {
      return streamText({
        model,
        system: input.system,
        messages: input.messages,
        abortSignal: input.abortSignal,
        onChunk: ({ chunk }) => {
          if (chunk.type === 'text-delta') input.onTextDelta?.(chunk.text);
          else if (chunk.type === 'reasoning-delta')
            input.onReasoningDelta?.(chunk.text);
        },
        onError: input.onError,
        onFinish: (event) =>
          input.onFinish?.({
            text: event.text,
            usage: event.usage,
            finishReason: event.finishReason,
            stepCount: event.steps.length,
          }),
      });
    },
  };
}

type FixtureStreamResponse = {
  stream: ReadableStream<LanguageModelV3StreamPart>;
};

// One turn: reasoning (sub-threshold, stays buffered) -> text, no tool.
// Without the cross-flush at the top of onTextDelta, the buffered reasoning
// tail would only flush at onFinish — landing AFTER the answer in the log.
function reasoningThenText(): FixtureStreamResponse {
  const chunks: Array<LanguageModelV3StreamPart> = [
    { type: 'stream-start', warnings: [] },
    { type: 'reasoning-start', id: 'r1' },
    { type: 'reasoning-delta', id: 'r1', delta: 'brief thought' },
    { type: 'reasoning-end', id: 'r1' },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'Here it is.' },
    { type: 'text-end', id: 't' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    },
  ];

  return { stream: simulateReadableStream({ chunks }) };
}

// Reasoning starts, some partial answer text streams, then the model errors
// out (no finish). Proves the onError path keeps BOTH the reasoning AND the
// partial answer that already streamed -- same "show what the user actually
// saw" honesty the codebase already applies to partial text on its own.
function reasoningThenErrorMidAnswer(): FixtureStreamResponse {
  const chunks: Array<LanguageModelV3StreamPart> = [
    { type: 'stream-start', warnings: [] },
    { type: 'reasoning-start', id: 'r1' },
    { type: 'reasoning-delta', id: 'r1', delta: 'thinking before it dies' },
    { type: 'reasoning-end', id: 'r1' },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'partial answer' },
    { type: 'error', error: new Error('provider dropped the stream') },
  ];

  return { stream: simulateReadableStream({ chunks }) };
}

async function waitFor(poll: () => Promise<boolean>, timeoutMs = 8000) {
  const start = Date.now();

  while (!(await poll())) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describeIfDb('reasoning tokens end-to-end (master, no tool loop)', () => {
  let sql: SqlClient;
  let db: Db;
  let tenantDb: TenantDbService;
  let service: RunExecutionService;
  let userId: string;

  beforeAll(async () => {
    const postgres = await import('postgres');
    const connect = postgres.default ?? postgres;
    const ssl = /sslmode=require/.test(TEST_DB_URL!) ? 'require' : false;
    sql = connect(TEST_DB_URL!, { ssl, max: 5 });
    db = drizzle({ client: sql });
    tenantDb = new TenantDbService(db);

    // The window variant is never exercised by this suite: every seeded
    // context fits the mock model's context window, so a rejection catches a
    // future scenario silently relying on it. The threshold variant resolves
    // null, the summarizer's own "no checkpoint" answer.
    const noopCompaction: CompactionCapability = {
      summarizeCheckpoint: (request) =>
        request.variant === 'window'
          ? Promise.reject(
              new Error('reasoning-loop window summary is not exercised'),
            )
          : Promise.resolve(null),
      computeBoundarySummary: () => Promise.resolve(null),
    };

    const noopTitles: TitleCapability = { maybeGenerateTitle: async () => {} };
    // No tools configured (BUILT_IN_DEFAULTS.tools.allowed is empty) — this
    // suite is master's answer-only loop, no tool loop involved.
    const instanceConfig: InstanceConfigReader = { config: BUILT_IN_DEFAULTS };
    service = buildRunExecutionService({
      tenantDb,
      compaction: noopCompaction,
      titles: noopTitles,
      instanceConfig,
      searchIndex: new SearchIndexService(tenantDb),
      reindexDispatch: noopReindexDispatch(),
      knowledgeResolver,
      skillCatalog: noopSkillCatalog(),
      embedDispatch: noopEmbedDispatch(),
      queryEmbedder: noopQueryEmbedder(),
      permissionPolicy: compileTestPermissionPolicy(),
      models,
      systemPrompts: new SystemPromptsService(),
      personalization: { resolvePromptUser: () => Promise.resolve(undefined) },
      knowledgeCandidates,
      mcpRuntime: { snapshotCandidates: () => [] },
      memory: new MemoryService(tenantDb),
      recencyDigest: new RecencyDigestService(tenantDb),
    });
    userId = crypto.randomUUID();
    await sql`INSERT INTO users (id, name, email) VALUES (${userId}, 'R', ${`r-${userId}@t.com`})`;
  });

  afterAll(async () => {
    if (sql) {
      await sql`DELETE FROM users WHERE id = ${userId}`;
      await sql.end();
    }
  });

  it('reasoning precedes the answer in the event log (cross-flush) and is persisted as a leading part', async () => {
    const chatId = crypto.randomUUID();

    const initialParts: Array<TextPart> = [
      { type: 'text', text: 'think then answer' },
    ];

    const userMessage = await tenantDb.runAs(userId, async (tx) => {
      await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: userId,
      });

      return new MessagesRepository(tx).create({
        chatId,
        role: 'user',
        senderUserId: userId,
        parts: initialParts,
      });
    });

    const run = await tenantDb.runAs(userId, async (tx) => {
      return new RunsRepository(tx).create({
        chatId,
        messageId: userMessage.id,
        userId,
        modelId: 'system:openai:gpt-5.4-mini',
      });
    });

    const model = new MockLanguageModelV3({
      doStream: () => Promise.resolve(reasoningThenText()),
    });

    const result = await service.executeRun({
      runId: run.id,
      chatId,
      userId,
      userMessage: {
        id: userMessage.id,
        seq: userMessage.seq,
        parts: initialParts,
      },
      client: createMockModelClient(model),
    });

    await result.consumeStream?.();
    await waitFor(async () => {
      const events = await tenantDb.runAs(userId, (tx) =>
        new RunEventsRepository(tx).listByRunId(run.id, userId),
      );

      return events.some((e) => e.eventType === 'run.completed');
    });

    const events = await tenantDb.runAs(userId, (tx) =>
      new RunEventsRepository(tx).listByRunId(run.id, userId),
    );

    const types = events.map((e) => e.eventType);

    // reasoning was captured and persisted as a run-event…
    expect(types.indexOf('reasoning.delta')).toBeGreaterThan(-1);
    const reasoning = events.find((e) => e.eventType === 'reasoning.delta')!;
    const reasoningPayload = reasoning.payload;
    assertPayloadText(reasoningPayload);
    expect(reasoningPayload.text).toContain('brief thought');
    // …and, WITHOUT the cross-flush, it would land AFTER model.delta — the P0
    // this test proves is fixed.
    expect(types.indexOf('reasoning.delta')).toBeLessThan(
      types.indexOf('model.delta'),
    );
    // sequence is monotonic.
    const seqs = events.map((e) => e.sequence);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

    // Reasoning is PERSISTED in the assistant message (survives reload): a
    // leading `reasoning` part, then the answer text.
    const messages = await tenantDb.runAs(userId, (tx) =>
      new MessagesRepository(tx).findByChatId(chatId, userId),
    );

    const assistant = messages.find((m) => m.role === 'assistant');
    const parts = assistant?.parts;
    expect(parts?.[0]).toEqual({
      type: 'reasoning',
      text: 'brief thought',
      step: 0,
    });
    expect(parts?.some((p) => isTextPart(p) && p.text === 'Here it is.')).toBe(
      true,
    );

    await sql`DELETE FROM chats WHERE id = ${chatId}`;
  });

  it('keeps both the reasoning and the partial answer when the stream errors mid-turn', async () => {
    const chatId = crypto.randomUUID();

    const initialParts: Array<TextPart> = [
      { type: 'text', text: 'think then die' },
    ];

    const userMessage = await tenantDb.runAs(userId, async (tx) => {
      await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: userId,
      });

      return new MessagesRepository(tx).create({
        chatId,
        role: 'user',
        senderUserId: userId,
        parts: initialParts,
      });
    });

    const run = await tenantDb.runAs(userId, async (tx) => {
      return new RunsRepository(tx).create({
        chatId,
        messageId: userMessage.id,
        userId,
        modelId: 'system:openai:gpt-5.4-mini',
      });
    });

    const model = new MockLanguageModelV3({
      doStream: () => Promise.resolve(reasoningThenErrorMidAnswer()),
    });

    const result = await service.executeRun({
      runId: run.id,
      chatId,
      userId,
      userMessage: {
        id: userMessage.id,
        seq: userMessage.seq,
        parts: initialParts,
      },
      client: createMockModelClient(model),
    });

    await result.consumeStream?.();
    await waitFor(async () => {
      const events = await tenantDb.runAs(userId, (tx) =>
        new RunEventsRepository(tx).listByRunId(run.id, userId),
      );

      return events.some(
        (e) => e.eventType === 'run.completed' || e.eventType === 'run.failed',
      );
    });

    const messages = await tenantDb.runAs(userId, (tx) =>
      new MessagesRepository(tx).findByChatId(chatId, userId),
    );

    const assistant = messages.find((m) => m.role === 'assistant');
    const parts = assistant?.parts;
    // Both survive the abort -- reasoning is not silently dropped while the
    // partial answer is kept.
    expect(parts).toEqual([
      { type: 'reasoning', text: 'thinking before it dies', step: 0 },
      { type: 'text', text: 'partial answer', step: 0 },
    ]);

    await sql`DELETE FROM chats WHERE id = ${chatId}`;
  });
});
