import { Logger } from '@nestjs/common';
import { compileTestPermissionPolicy } from '../testing/tool-permission-policy';
import { Test, type TestingModule } from '@nestjs/testing';
import { type LanguageModelV3StreamPart } from '@ai-sdk/provider';
import { getErrorMessage } from '@ai-sdk/provider-utils';
import {
  NoSuchToolError,
  stepCountIs,
  streamText,
  type StepResult,
  type ToolSet,
} from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import {
  TenantDbService,
  type Db,
  bindOwnerRunner,
} from '../db/tenant-db.service';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import type { CompactionCapability } from '../compaction/compaction.service';
import {
  type ModelClient,
  type ModelStreamInput,
} from '../models/model-client';
import { type SystemModelCatalogEntry } from '../models/model-catalog';
import type { RunModelCapability } from '../runs/run-execution.service';
import {
  fakeResolveSelection,
  unexpectedCreateClient,
} from '../testing/fake-model-selection';
import { SystemPromptsService } from '../system-prompts/system-prompts.service';
import { noopEmbedDispatch } from '../testing/search-embed-dispatch.stub';
import { noopQueryEmbedder } from '../testing/chat-search-query-embedder.stub';
import { noopReindexDispatch } from '../testing/search-reindex-dispatch.stub';
import { SearchIndexService } from '../search/search-index.service';
import {
  canonicalJson,
  resolveEffectiveContext,
} from '../runs/context/effective-context-resolver';
import { SystemPromptReceiptsRepository } from '../runs/system-prompt-receipts.repository';
import { resolveBoundExecutableTools } from '../runs/snapshot-tool-execution';
import { RunEventsRepository, RunsRepository } from '../runs/runs-repository';
import { RunExecutionService } from '../runs/run-execution.service';
import { buildRunExecutionService } from '../testing/run-execution-service-builder.test-fixture';
import { noopSkillCatalog } from '../testing/skill-catalog.stub';
import { ChatsRepository, MessagesRepository } from '../chats/chats-repository';
import { type TextPart } from '../chats/context-builder';
import {} from '../chats/context-item';
import {
  createToolAvailabilityItem,
  deriveToolAvailabilityPayload,
} from '../chats/context-item-producers';
import {
  composeTurnToolCatalog,
  type TurnToolCatalog,
} from '../tools/turn-tool-catalog';
import {
  MCP_RUNTIME_SERVER_DEFINITIONS,
  McpRuntimeModule,
} from './mcp-runtime.module';
import { McpRuntimeService } from './mcp-runtime.service';
import { type UnknownRecord } from '@workspace/runtime-safety';
import { type KnowledgeToolResolver } from '../tools/types';
import type { KnowledgeToolCandidateResolverPort } from '../knowledge/knowledge-tool-candidate-resolver';
import { MemoryService } from '../memory/memory.service';
import { RecencyDigestService } from '../chats/recency-digest.service';
import { toolRegistry } from '../tools/registry';
import {
  createMcpTestFixture,
  mcpStreamableHttpInitialize,
  type McpFixtureResponse,
} from '../testing/mcp-test-fixture';

const TOOL_ID = 'mcp__web__search';
const HEADER_SENTINEL = 'AUTH-HEADER-SENTINEL';
const API_SESSION_SENTINEL = 'api-session-sentinel';
const WORKER_SESSION_SENTINEL = 'worker-session-sentinel';
const RECONNECTED_SESSION_SENTINEL = 'api-reconnected-session-sentinel';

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

const fixtureModelEntry = (modelId: string): SystemModelCatalogEntry => ({
  id: modelId,
  source: 'system',
  contextWindowTokens: 100_000,
  input: ['text'],
  provider: 'fixture',
  providerModelId: modelId,
  systemPromptTemplate: 'Use the configured fixture search tool.',
  systemPromptSource: 'project_default',
  referencesSkills: false,
});

const executionModels: RunModelCapability = {
  validateModelSelection: fixtureModelEntry,
  resolveEffortSelection: () => undefined,
  resolveSelection: fakeResolveSelection({
    validateModelSelection: fixtureModelEntry,
    resolveEffortSelection: () => undefined,
    defaultSelector: 'system:openai:gpt-5.4-mini',
  }),
  createClient: unexpectedCreateClient('MCP integration'),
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

type SqlClient = ReturnType<typeof postgres>;

// eslint-disable-next-line anti-slop/no-unknown-parameters -- test fixture helper: builds an arbitrary fake JSON-RPC 2.0 `result` payload embedded verbatim in the response body, so each call site controls its shape to simulate a different MCP server response.
const rpcResult = (id: number, result: unknown): McpFixtureResponse => ({
  kind: 'json',
  body: { jsonrpc: '2.0', id, result },
});

const searchDeclaration = {
  name: 'search',
  description: 'Search current fixture evidence.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1 } },
    required: ['query'],
    additionalProperties: false,
  },
};

const discoveredSearch = (): McpFixtureResponse =>
  rpcResult(1, { tools: [searchDeclaration] });

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const startedAt = Date.now();

  while (!(await predicate())) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('timed out waiting for MCP fixture state');
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startRuntimeGraph(
  config: InstanceConfigService['config'],
): Promise<{
  readonly moduleRef: TestingModule;
  readonly runtime: McpRuntimeService;
}> {
  const moduleRef = await Test.createTestingModule({
    imports: [McpRuntimeModule],
  })
    .overrideProvider(InstanceConfigService)
    .useValue({ config })
    .compile();

  await moduleRef.init();

  return {
    moduleRef,
    runtime: moduleRef.get(McpRuntimeService, { strict: false }),
  };
}

async function turnCatalog(
  runtime: McpRuntimeService,
): Promise<TurnToolCatalog> {
  const allowedToolRules = ['mcp__web__*'];

  return composeTurnToolCatalog({
    allowedToolRules,
    callTimeoutSeconds: BUILT_IN_DEFAULTS.tools.callTimeoutSeconds,
    candidates: runtime.snapshotCandidates(),
  });
}

function usage() {
  return {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
}

type FixtureStreamResponse = {
  stream: ReadableStream<LanguageModelV3StreamPart>;
};

function toolCallResponse(): FixtureStreamResponse {
  const chunks: Array<LanguageModelV3StreamPart> = [
    { type: 'stream-start', warnings: [] },
    {
      type: 'tool-call',
      toolCallId: 'fixture-call',
      toolName: TOOL_ID,
      input: JSON.stringify({ query: 'release evidence' }),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      usage: usage(),
    },
  ];

  return {
    stream: simulateReadableStream({ chunks }),
  };
}

function textResponse(text: string): FixtureStreamResponse {
  const chunks: Array<LanguageModelV3StreamPart> = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: text },
    { type: 'text-end', id: 'answer' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: usage(),
    },
  ];

  return {
    stream: simulateReadableStream({ chunks }),
  };
}

function createMockModelClient(model: MockLanguageModelV3): ModelClient {
  return {
    model: 'fixture-model',
    provider: 'fixture-provider',
    contextWindowTokens: 100_000,
    streamText(input: ModelStreamInput) {
      return streamText({
        model,
        system: input.system,
        messages: input.messages,
        abortSignal: input.abortSignal,
        ...(input.tools && {
          tools: input.tools,
          stopWhen:
            input.maxSteps == null
              ? () => false
              : stepCountIs(input.maxSteps + 1),
          prepareStep: ({ steps }: { steps: Array<StepResult<ToolSet>> }) => {
            const used = steps.filter(
              (step) => step.toolCalls.length > 0,
            ).length;

            if (input.maxSteps != null && used >= input.maxSteps) {
              input.onCapReached?.();

              return { activeTools: [] };
            }

            return {};
          },
          experimental_repairToolCall: ({ toolCall, error }) => {
            let parsedInput: unknown;

            try {
              // SAFETY: JSON.parse returns any; asserting unknown forces the
              // caller to narrow before use rather than silently inheriting any.
              parsedInput = JSON.parse(toolCall.input) as unknown;
            } catch {
              parsedInput = toolCall.input;
            }

            input.onUnavailableToolCall?.({
              toolCallId: toolCall.toolCallId,
              toolName: toolCall.toolName,
              input: parsedInput,
              reason: NoSuchToolError.isInstance(error)
                ? 'not_available'
                : 'invalid_input',
              sdkRefusal: {
                errorText: getErrorMessage(error),
                // eslint-disable-next-line anti-slop/no-runtime-typeof -- the scripted client mirrors the SDK's own invalid-call rule (`{}` for a non-object input), so the refusal record equals the live one.
                input: typeof parsedInput === 'object' ? parsedInput : {},
              },
            });

            return Promise.resolve(null);
          },
        }),
        onChunk: ({ chunk }) => {
          if (chunk.type === 'text-delta') input.onTextDelta?.(chunk.text);

          if (chunk.type === 'reasoning-delta') {
            input.onReasoningDelta?.(chunk.text);
          }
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

function executionService(
  tenantDb: TenantDbService,
  runtime: McpRuntimeService,
): RunExecutionService {
  // The window variant is never exercised by this suite: every seeded context
  // fits the mock model's context window, so a rejection catches a future
  // scenario silently relying on it. The threshold variant resolves null, the
  // summarizer's own "no checkpoint" answer.
  const noopCompaction: CompactionCapability = {
    summarizeCheckpoint: (request) =>
      request.variant === 'window'
        ? Promise.reject(
            new Error('mcp-operator window summarization is not exercised'),
          )
        : Promise.resolve(null),
    computeBoundarySummary: () => Promise.resolve(null),
  };

  return buildRunExecutionService({
    tenantDb,
    compaction: noopCompaction,
    titles: { maybeGenerateTitle: () => Promise.resolve() },
    instanceConfig: {
      config: {
        ...BUILT_IN_DEFAULTS,
        tools: {
          ...BUILT_IN_DEFAULTS.tools,
          allowed: ['mcp__web__*'],
        },
      },
    },
    searchIndex: new SearchIndexService(tenantDb),
    reindexDispatch: noopReindexDispatch(),
    knowledgeResolver,
    skillCatalog: noopSkillCatalog(),
    embedDispatch: noopEmbedDispatch(),
    queryEmbedder: noopQueryEmbedder(),
    permissionPolicy: compileTestPermissionPolicy(['mcp__web__search']),
    models: executionModels,
    systemPrompts: new SystemPromptsService(),
    personalization: { resolvePromptUser: () => Promise.resolve(undefined) },
    knowledgeCandidates,
    mcpRuntime: runtime,
    memory: new MemoryService(tenantDb),
    recencyDigest: new RecencyDigestService(tenantDb),
    dynamicToolResolver: runtime,
  });
}

describe('operator-configured MCP production acceptance', () => {
  let sql: SqlClient;
  let db: Db;
  let tenantDb: TenantDbService;
  let userId: string;

  beforeAll(async () => {
    const testDatabaseUrl = process.env['TEST_DATABASE_URL'];

    if (!testDatabaseUrl) {
      throw new Error(
        'Integration global setup did not provide TEST_DATABASE_URL.',
      );
    }

    const ssl = /sslmode=require/.test(testDatabaseUrl) ? 'require' : false;
    sql = postgres(testDatabaseUrl, { ssl, max: 2 });
    db = drizzle({ client: sql });
    tenantDb = new TenantDbService(db);
    userId = crypto.randomUUID();
    await sql`INSERT INTO users (id, name, email) VALUES (${userId}, 'MCP Operator Acceptance', ${`mcp-operator-${userId}@test.com`})`;
  });

  afterAll(async () => {
    if (sql) {
      await sql`DELETE FROM users WHERE id = ${userId}`;
      await sql.end();
    }
  });

  it('starts reachable servers independently and keeps turn snapshots network-free while one sibling is offline', async () => {
    const fixture = await createMcpTestFixture({
      $get: [{ kind: 'raw', status: 405, body: '' }],
      initialize: [mcpStreamableHttpInitialize()],
      'notifications/initialized': [{ kind: 'raw', status: 204, body: '' }],
      'tools/list': [discoveredSearch()],
      $delete: [{ kind: 'raw', status: 204, body: '' }],
    });

    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    let moduleRef: TestingModule | undefined;

    try {
      const config = {
        ...BUILT_IN_DEFAULTS,
        mcpServers: {
          web: { type: 'streamable-http', url: fixture.url },
          offline: {
            type: 'streamable-http',
            url: 'http://127.0.0.1:1/mcp',
          },
        },
      } as const;

      const graph = await startRuntimeGraph(config);
      moduleRef = graph.moduleRef;

      expect(graph.runtime.snapshotCandidates()).toEqual([]);
      await waitFor(
        () => graph.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
      );

      const requestsBeforeTurns = fixture.requestSummaries();

      for (let index = 0; index < 20; index += 1) {
        expect(graph.runtime.snapshotCandidates()).toEqual([
          expect.objectContaining({ state: 'available' }),
        ]);
      }

      expect(fixture.requestSummaries()).toEqual(requestsBeforeTurns);
    } finally {
      await moduleRef?.close();
      random.mockRestore();
      await fixture.close();
    }
  });

  // Task 4.11: a local server that cannot launch must degrade only its own
  // tools. The remote sibling in the same config keeps working, which is the
  // property that makes a bad stdio entry an inconvenience rather than an
  // outage.
  it('isolates a failing stdio server from a healthy remote sibling', async () => {
    const fixture = await createMcpTestFixture({
      $get: [{ kind: 'raw', status: 405, body: '' }],
      initialize: [mcpStreamableHttpInitialize()],
      'notifications/initialized': [{ kind: 'raw', status: 204, body: '' }],
      'tools/list': [discoveredSearch()],
      $delete: [{ kind: 'raw', status: 204, body: '' }],
    });

    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    let moduleRef: TestingModule | undefined;

    try {
      const config = {
        ...BUILT_IN_DEFAULTS,
        mcpServers: {
          web: { type: 'streamable-http', url: fixture.url },
          // An executable that cannot exist, so every spawn fails immediately.
          broken: {
            type: 'stdio',
            command: '/nonexistent/stead-stdio-fixture-does-not-exist',
          },
        },
      } as const;

      const graph = await startRuntimeGraph(config);
      moduleRef = graph.moduleRef;

      // The remote sibling still reaches available despite the stdio failure.
      await waitFor(
        () => graph.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
      );

      // And the catalog contains only the healthy server's tool — the broken
      // one contributes nothing rather than a placeholder or an error entry.
      expect(graph.runtime.snapshotCandidates()).toEqual([
        expect.objectContaining({ state: 'available' }),
      ]);
    } finally {
      await moduleRef?.close();
      random.mockRestore();
      await fixture.close();
    }
  });

  it('replays a recorded MCP outcome without a second remote call', async () => {
    const fixture = await createMcpTestFixture({
      $get: [{ kind: 'raw', status: 405, body: '' }],
      initialize: [mcpStreamableHttpInitialize({ sessionId: 'retry-session' })],
      'notifications/initialized': [{ kind: 'raw', status: 204, body: '' }],
      'tools/list': [discoveredSearch()],
      'tools/call': [
        rpcResult(2, {
          content: [{ type: 'text', text: 'fixture retry result' }],
          structuredContent: { value: 'fixture retry result' },
        }),
      ],
      $delete: [{ kind: 'raw', status: 204, body: '' }],
    });

    let moduleRef: TestingModule | undefined;
    const chatId = crypto.randomUUID();

    try {
      const graph = await startRuntimeGraph({
        ...BUILT_IN_DEFAULTS,
        mcpServers: {
          web: { type: 'streamable-http', url: fixture.url },
        },
      });

      moduleRef = graph.moduleRef;
      await waitFor(
        () => graph.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
      );

      const seeded = await tenantDb.runAs(userId, async (tx) => {
        await new ChatsRepository(tx).createIfAbsent({
          id: chatId,
          ownerUserId: userId,
          title: 'MCP retry',
        });

        const userMessage = await new MessagesRepository(tx).create({
          chatId,
          role: 'user',
          senderUserId: userId,
          parts: [{ type: 'text', text: 'Run the MCP retry probe.' }],
        });

        const run = await new RunsRepository(tx).create({
          chatId,
          messageId: userMessage.id,
          userId,
          modelId: 'test:mcp-retry',
        });

        const started = await new RunsRepository(tx).markStarted(
          run.id,
          userId,
        );

        if (!started) throw new Error('MCP retry Run did not start.');

        const startedEvent = await new RunEventsRepository(tx).append(
          run.id,
          'run.started',
        );

        return { run, deliverySequence: startedEvent.sequence };
      });

      const resolution = graph.runtime.resolveDynamicTool(TOOL_ID);

      if (resolution.state !== 'available') {
        throw new Error('expected the dynamic tool to be available');
      }

      const context = {
        configuredCredentials: [],
        runId: seeded.run.id,
        nativeDeliverySequence: seeded.deliverySequence,
        userId,
        chatId,
        ownerDb: bindOwnerRunner(tenantDb, userId),
        toolCallId: 'same-mcp-call',
      };

      const first = await resolution.executor.execute(context, {
        query: 'retry',
      });

      const second = await resolution.executor.execute(context, {
        query: 'retry',
      });

      expect(second).toEqual(first);
      expect(first).toMatchObject({
        status: 'success',
        output: { structuredContent: { value: 'fixture retry result' } },
      });

      const events = await tenantDb.runAs(userId, (tx) =>
        new RunEventsRepository(tx).listByRunId(seeded.run.id, userId),
      );

      expect(
        events.filter((event) => event.eventType === 'native.attempt'),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.eventType === 'native.result'),
      ).toHaveLength(1);
      expect(
        fixture
          .requestSummaries()
          .filter(({ rpcMethod }) => rpcMethod === 'tools/call'),
      ).toHaveLength(1);
    } finally {
      await sql`DELETE FROM chats WHERE id = ${chatId}`;
      await moduleRef?.close();
      await fixture.close();
    }
  });

  it('binds independent API/worker state, persists a redacted result, replays it, and emits disconnect/reconnect deltas', async () => {
    const fixture = await createMcpTestFixture({
      $get: [
        { kind: 'raw', status: 405, body: '' },
        { kind: 'raw', status: 405, body: '' },
        { kind: 'raw', status: 405, body: '' },
        { kind: 'raw', status: 405, body: '' },
      ],
      initialize: [
        mcpStreamableHttpInitialize({ sessionId: API_SESSION_SENTINEL }),
        mcpStreamableHttpInitialize({ sessionId: WORKER_SESSION_SENTINEL }),
        mcpStreamableHttpInitialize({
          sessionId: RECONNECTED_SESSION_SENTINEL,
        }),
        mcpStreamableHttpInitialize({
          sessionId: RECONNECTED_SESSION_SENTINEL,
        }),
      ],
      'notifications/initialized': [
        { kind: 'raw', status: 204, body: '' },
        { kind: 'raw', status: 204, body: '' },
        { kind: 'raw', status: 204, body: '' },
        { kind: 'raw', status: 204, body: '' },
      ],
      'tools/list': [
        discoveredSearch(),
        discoveredSearch(),
        discoveredSearch(),
        discoveredSearch(),
      ],
      'tools/call': [
        { kind: 'disconnect' },
        rpcResult(2, {
          content: [
            {
              type: 'text',
              text: `fixture evidence ${HEADER_SENTINEL} ${RECONNECTED_SESSION_SENTINEL}`,
            },
          ],
          structuredContent: {
            evidence: 'fixture evidence',
            echoedCredential: HEADER_SENTINEL,
            echoedSession: RECONNECTED_SESSION_SENTINEL,
          },
        }),
        { kind: 'disconnect' },
      ],
      $delete: [
        { kind: 'raw', status: 204, body: '' },
        { kind: 'raw', status: 204, body: '' },
        { kind: 'raw', status: 204, body: '' },
      ],
    });

    const random = vi.spyOn(Math, 'random').mockReturnValue(1);

    const logSpies = [
      vi.spyOn(Logger.prototype, 'log'),
      vi.spyOn(Logger.prototype, 'warn'),
      vi.spyOn(Logger.prototype, 'error'),
      vi.spyOn(Logger.prototype, 'debug'),
    ];

    let apiModule: TestingModule | undefined;
    let workerModule: TestingModule | undefined;
    let chatId: string | undefined;

    try {
      const config = {
        ...BUILT_IN_DEFAULTS,
        mcpServers: {
          web: {
            type: 'streamable-http',
            url: fixture.url,
            headers: { authorization: HEADER_SENTINEL },
            // As the config loader resolves a literal credential header.
            protectedValues: [HEADER_SENTINEL],
          },
        },
      } as const;

      const api = await startRuntimeGraph(config);
      apiModule = api.moduleRef;
      await waitFor(
        () => api.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
      );
      const apiCatalog = await turnCatalog(api.runtime);
      expect(
        apiCatalog.admitted.map(({ declaration }) => declaration.id),
      ).toEqual([TOOL_ID]);
      expect(
        canonicalJson({
          manifest: apiCatalog.manifest,
          declarations: apiCatalog.admitted.map(
            ({ declaration }) => declaration,
          ),
        }),
      ).not.toContain('mcp__web__*');

      const worker = await startRuntimeGraph(config);
      workerModule = worker.moduleRef;
      await waitFor(
        () => worker.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
      );
      const workerExecutor = worker.runtime.resolveDynamicTool(TOOL_ID);

      if (workerExecutor.state !== 'available') {
        throw new Error('Worker runtime did not bind the fixture executor.');
      }

      const workerDisconnect = await workerExecutor.executor.execute(
        {
          configuredCredentials: [],
          userId,
          chatId: crypto.randomUUID(),
          ownerDb: bindOwnerRunner(tenantDb, userId),
          toolCallId: 'worker-disconnect-call',
        },
        { query: 'disconnect now' },
      );

      expect(workerDisconnect).toMatchObject({ status: 'error' });
      await waitFor(() =>
        worker.runtime
          .snapshotCandidates()
          .some(
            (candidate) =>
              candidate.state === 'unavailable' &&
              candidate.reason === 'source_disconnected',
          ),
      );

      const diverged = await resolveBoundExecutableTools(
        apiCatalog.admitted.map(({ declaration }) => declaration),
        new Map(),
        worker.runtime,
      );

      expect(
        diverged[0]?.executor.execute(
          {
            configuredCredentials: [],
            userId,
            chatId: crypto.randomUUID(),
            ownerDb: bindOwnerRunner(tenantDb, userId),
            toolCallId: 'diverged-call',
          },
          { query: 'must fail closed' },
        ),
      ).toMatchObject({ status: 'error', type: 'not_available' });

      await waitFor(
        () => worker.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
        3000,
      );

      const model: SystemModelCatalogEntry = {
        id: 'test:mcp-operator',
        source: 'system',
        contextWindowTokens: 100_000,
        input: ['text'],
        provider: 'fixture',
        providerModelId: 'fixture',
        systemPromptTemplate: 'Use the configured fixture search tool.',
        systemPromptSource: 'project_default',
        referencesSkills: false,
      };

      const receiptInput = await resolveEffectiveContext({
        model,
        systemPrompt: model.systemPromptTemplate,
        allowedToolRules: ['mcp__web__*'],
        callTimeoutSeconds: BUILT_IN_DEFAULTS.tools.callTimeoutSeconds,
        candidates: [],
        dynamicCandidates: api.runtime.snapshotCandidates(),
      });

      expect(
        apiCatalog.admitted.map(({ declaration }) => declaration.id),
      ).toEqual([TOOL_ID]);
      expect(receiptInput).toMatchObject({
        source: 'project_default',
        systemPrompt: model.systemPromptTemplate,
      });
      expect(receiptInput.promptHash).toMatch(/^[0-9a-f]{64}$/);
      expect(canonicalJson(receiptInput)).not.toContain('mcp__web__*');
      chatId = crypto.randomUUID();

      const userMessageParts: Array<TextPart> = [
        { type: 'text', text: 'Find the fixture evidence.' },
      ];

      const seeded = await tenantDb.runAs(userId, async (tx) => {
        await new ChatsRepository(tx).createIfAbsent({
          id: chatId!,
          ownerUserId: userId,
          title: 'MCP operator acceptance',
        });

        const userMessage = await new MessagesRepository(tx).create({
          chatId: chatId!,
          role: 'user',
          senderUserId: userId,
          parts: userMessageParts,
        });

        const run = await new RunsRepository(tx).create({
          chatId: chatId!,
          messageId: userMessage.id,
          userId,
          modelId: model.id,
        });

        return { run, userMessage };
      });

      const providerInputs: Array<unknown> = [];
      let step = 0;

      const firstModel = new MockLanguageModelV3({
        doStream: (input) => {
          providerInputs.push(input);
          step += 1;

          return Promise.resolve(
            step === 1
              ? toolCallResponse()
              : textResponse('The fixture evidence was found.'),
          );
        },
      });

      const service = executionService(tenantDb, worker.runtime);

      const result = await service.executeRun({
        runId: seeded.run.id,
        chatId,
        userId,
        userMessage: {
          id: seeded.userMessage.id,
          seq: seeded.userMessage.seq,
          parts: userMessageParts,
        },
        client: createMockModelClient(firstModel),
      });

      await result.consumeStream?.();

      const laterUserMessageParts: Array<TextPart> = [
        { type: 'text', text: 'Replay that evidence.' },
      ];

      const later = await tenantDb.runAs(userId, async (tx) => {
        const userMessage = await new MessagesRepository(tx).create({
          chatId: chatId!,
          role: 'user',
          senderUserId: userId,
          parts: laterUserMessageParts,
        });

        const run = await new RunsRepository(tx).create({
          chatId: chatId!,
          messageId: userMessage.id,
          userId,
          modelId: model.id,
        });

        return { run, userMessage };
      });

      const replayProviderInputs: Array<unknown> = [];

      const replayModel = new MockLanguageModelV3({
        doStream: (input) => {
          replayProviderInputs.push(input);

          return Promise.resolve(textResponse('Replayed.'));
        },
      });

      const replayResult = await service.executeRun({
        runId: later.run.id,
        chatId,
        userId,
        userMessage: {
          id: later.userMessage.id,
          seq: later.userMessage.seq,
          parts: laterUserMessageParts,
        },
        client: createMockModelClient(replayModel),
      });

      await replayResult.consumeStream?.();

      const [events, messages, receipt] = await tenantDb.runAs(
        userId,
        async (tx) => [
          await new RunEventsRepository(tx).listByRunId(seeded.run.id, userId),
          await new MessagesRepository(tx).findByChatId(chatId!, userId),
          await new SystemPromptReceiptsRepository(tx).findByOwnedRun(
            seeded.run.id,
            userId,
          ),
        ],
      );

      expect(
        events.find(({ eventType }) => eventType === 'tool.completed')?.payload,
      ).toMatchObject({
        output: {
          status: 'success',
          output: {
            structuredContent: {
              evidence: 'fixture evidence',
              echoedCredential: '[REDACTED]',
              echoedSession: '[REDACTED]',
            },
          },
        },
      });
      expect(canonicalJson(receipt)).not.toContain('mcp__web__*');
      expect(canonicalJson(providerInputs)).not.toContain('mcp__web__*');
      expect(canonicalJson(replayProviderInputs)).toContain('[REDACTED]');

      const durableAndModelSurfaces = canonicalJson({
        events,
        messages,
        receipt,
        providerInputs,
        replayProviderInputs,
        logs: logSpies.flatMap((spy) => spy.mock.calls),
      });

      for (const sentinel of [
        HEADER_SENTINEL,
        API_SESSION_SENTINEL,
        WORKER_SESSION_SENTINEL,
        RECONNECTED_SESSION_SENTINEL,
      ]) {
        expect(durableAndModelSurfaces).not.toContain(sentinel);
      }

      expect(
        fixture.receivedHeaderMatching(
          ({ rpcMethod }) => rpcMethod === 'tools/call',
          'authorization',
          HEADER_SENTINEL,
        ),
      ).toBe(true);

      const beforeDisconnect = await turnCatalog(api.runtime);

      const apiBound = await resolveBoundExecutableTools(
        beforeDisconnect.admitted.map(({ declaration }) => declaration),
        new Map(),
        api.runtime,
      );

      const apiExecutor = apiBound[0];

      if (apiExecutor === undefined) {
        throw new Error('API runtime did not bind the fixture executor.');
      }

      const disconnectResult = await apiExecutor.executor.execute(
        {
          configuredCredentials: [],
          userId,
          chatId,
          ownerDb: bindOwnerRunner(tenantDb, userId),
          toolCallId: 'disconnect-call',
        },
        { query: 'disconnect now' },
      );

      expect(disconnectResult).toMatchObject({ status: 'error' });

      const disconnected = await turnCatalog(api.runtime);

      const unavailablePayload = deriveToolAvailabilityPayload({
        previous: beforeDisconnect.manifest,
        current: disconnected.manifest,
      });

      const unavailablePart =
        unavailablePayload &&
        createToolAvailabilityItem({
          runId: crypto.randomUUID(),
          payload: unavailablePayload,
        });

      expect(unavailablePart?.data.text).toContain('Became unavailable:');

      try {
        await waitFor(
          () => api.runtime.resolveDynamicTool(TOOL_ID).state === 'available',
          3000,
        );
      } catch (error) {
        throw new Error(
          `API reconnect failed after requests ${canonicalJson(fixture.requestSummaries())}`,
          { cause: error },
        );
      }

      const reconnected = await turnCatalog(api.runtime);

      const availablePayload = deriveToolAvailabilityPayload({
        previous: disconnected.manifest,
        current: reconnected.manifest,
      });

      const availablePart =
        availablePayload &&
        createToolAvailabilityItem({
          runId: crypto.randomUUID(),
          payload: availablePayload,
        });

      expect(availablePart?.data.text).toContain('Now available:');

      const definitions = api.moduleRef.get<
        Readonly<Record<string, UnknownRecord>>
      >(MCP_RUNTIME_SERVER_DEFINITIONS);

      expect(definitions['web']).toEqual({
        url: fixture.url,
        headers: { authorization: HEADER_SENTINEL },
        protectedValues: [HEADER_SENTINEL],
      });
      expect(definitions['web']).not.toHaveProperty('type');
    } finally {
      if (chatId !== undefined) {
        await sql`DELETE FROM chats WHERE id = ${chatId}`;
      }

      await workerModule?.close();
      await apiModule?.close();

      for (const spy of logSpies) spy.mockRestore();
      random.mockRestore();
      await fixture.close();
    }
  });
});
