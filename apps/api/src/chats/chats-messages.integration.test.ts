/**
 * Chat message streaming e2e (#55) — real HTTP + Postgres, fake model client.
 *
 * Requires POSTGRES_URL to point at a migrated database. Without it the suite is
 * skipped so offline `pnpm test` remains usable; the test:integration globalSetup provides the
 * real database gate.
 */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { eq, sql as dsql } from 'drizzle-orm';
import { AppModule } from '../app.module';
import { CanonicalSearchCoverageService } from '../search/canonical-search-activation.service';
import { configureApp } from '../app.setup';
import { projects, runs, type Message } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import { ChatsRepository, MessagesRepository } from '../chats/chats-repository';
import { ChatDeliveriesRepository } from '../chats/chat-deliveries.repository';
import { RunEventsRepository, RunsRepository } from '../runs/runs-repository';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { ModelsService } from '../models/models.service';
import { turnTelemetryLogger } from '../chats/turn-telemetry';
import { createCompactionCheckpointPart } from './context-item-producers';
import { isRecord } from '@workspace/runtime-safety';
import {
  FakeModelsService,
  cookieOf,
  expectRegisteredUserId,
  instanceConfigWithoutKnowledgeSearch,
  parseSseEvents,
  streamedText,
  expectTemporalRow,
} from '../testing/support';

const hasDb = !!process.env.POSTGRES_URL;
const d = hasDb ? describe : describe.skip;
const chatTitleResponse = z.object({ title: z.string().nullable() });

const quotaWaitResponse = z
  .object({
    failureClass: z.literal('rate_limited'),
    resetsAt: z.string(),
    wakeAt: z.string(),
  })
  .strict();

vi.setConfig({ testTimeout: 30_000 });

/**
 * Waits until a condition becomes true.
 *
 * @param condition - The condition to poll
 * @param timeoutMs - The maximum time to wait in milliseconds
 * @returns A promise that resolves when the condition becomes true
 * @throws Error when the condition does not become true before the timeout expires
 */
async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 1000,
): Promise<void> {
  const started = Date.now();

  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Asserts a listed message carries an ordering `createdAt`/`seq` pair. */
function assertOrderedMessage(
  value: unknown,
): asserts value is { createdAt: string; seq: number } {
  if (
    !isRecord(value) ||
    typeof value.createdAt !== 'string' ||
    typeof value.seq !== 'number'
  ) {
    throw new Error('Expected a message with createdAt/seq');
  }
}

/**
 * Asserts a successful single-request Run's event log: every listed
 * consumer-visible lifecycle stage is present and ordered, each occurs exactly
 * once, the write-once Project binding was recorded exactly once, and no retry
 * or non-success terminal event fired. Other private control metadata may
 * interleave and is intentionally not pinned.
 */
function assertLifecycleOrder(
  types: ReadonlyArray<string>,
  lifecycle: ReadonlyArray<string>,
): void {
  const positions = lifecycle.map((type) => types.indexOf(type));

  expect(positions).not.toContain(-1);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));

  // One dispatch, one model completion, one terminal event — and one
  // write-once Project binding.
  for (const type of [...lifecycle, 'run.project_bound']) {
    expect(types.filter((candidate) => candidate === type)).toHaveLength(1);
  }

  for (const forbidden of [
    'model.retrying',
    'run.failed',
    'run.expired',
    'run.cancelled',
  ] as const) {
    expect(types).not.toContain(forbidden);
  }
}

/** Asserts a message's `usage` carries the two numeric token fields checked below. */
function assertUsageTokens(
  value: unknown,
): asserts value is { cachedInputTokens: number; inputTokens: number } {
  if (
    !isRecord(value) ||
    typeof value.cachedInputTokens !== 'number' ||
    typeof value.inputTokens !== 'number'
  ) {
    throw new Error('Expected assistant usage with numeric token fields');
  }
}

d('POST /api/v1/chats/:id/messages — streaming loop', () => {
  let app: INestApplication;
  let http: import('http').Server;
  let models: FakeModelsService;
  let tenantDb: TenantDbService;

  const tag = Date.now();
  const password = 'password123';
  let cookieA = '';
  let userAId = '';
  let cookieB = '';
  let userBId = '';
  let chatA = '';

  /**
   * Registers a user and returns the session cookie and user ID.
   *
   * @param email - The email address to register
   * @param name - The display name to register
   * @returns The session cookie and created user ID
   */
  async function register(
    email: string,
    name: string,
  ): Promise<{ cookie: string; userId: string }> {
    const res = await request(http)
      .post('/auth/v1/register')
      .send({ email, password, name });

    expect(res.status).toBe(201);
    const body: unknown = res.body;
    expectRegisteredUserId(body);

    return { cookie: cookieOf(res), userId: body.user.id };
  }

  /**
   * Seeds an empty chat owned by the user, directly via the RLS-scoped repository.
   *
   * There is no HTTP empty-chat endpoint (#86 — chats are created by their first message),
   * so tests that need a pre-existing empty chat seed it through the repository instead.
   *
   * @param userId - The owner user id
   * @param title - Chat title to set
   * @returns The created chat ID
   */
  async function createChat(userId: string, title: string): Promise<string> {
    const chat = await tenantDb.runAs(userId, (tx) =>
      new ChatsRepository(tx).create({ ownerUserId: userId, title }),
    );

    return chat.id;
  }

  /**
   * Loads the messages visible to the test user for a chat.
   *
   * @param chatId - The chat identifier
   * @returns The messages returned for that chat in the current test tenant context
   */
  async function listMessages(chatId: string): Promise<Array<Message>> {
    return tenantDb.runAs(userAId, (tx) =>
      new MessagesRepository(tx).findByChatId(chatId, userAId),
    );
  }

  let releaseHeldTurn: (() => void) | undefined;

  /** Hold a real Run at completion so overlap assertions do not race wall time. */
  function holdNextTurn() {
    let release = () => {};
    let announce = () => {};

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });

    releaseHeldTurn = () => release();

    const original: typeof models.client.streamText =
      models.client.streamText.bind(models.client);

    const spy = vi.spyOn(models.client, 'streamText');
    spy.mockImplementation((input) => {
      const onFinish = input.onFinish;

      if (!onFinish) return original(input);
      spy.mockRestore();

      return original({
        ...input,
        onFinish: async (output) => {
          announce();
          await held;
          await onFinish(output);
        },
      });
    });

    return { started, release: () => release() };
  }

  beforeAll(async () => {
    models = new FakeModelsService();

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CanonicalSearchCoverageService)
      .useValue({ assertReady: () => Promise.resolve() })
      .overrideProvider(ModelsService)
      .useValue(models)
      .overrideProvider(InstanceConfigService)
      .useValue(instanceConfigWithoutKnowledgeSearch())
      .compile();

    app = mod.createNestApplication();
    configureApp(app);
    await app.listen(0);
    http = app.getHttpServer();
    tenantDb = app.get(TenantDbService);

    const userA = await register(`stream-a-${tag}@example.com`, 'Stream A');
    cookieA = userA.cookie;
    userAId = userA.userId;
    const userB = await register(`stream-b-${tag}@example.com`, 'Stream B');
    cookieB = userB.cookie;
    userBId = userB.userId;
    chatA = await createChat(userAId, 'Streaming Chat');
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    models.credential = 'sk-test';
    models.createClientCalls.length = 0;
    models.client.turns.length = 0;
    models.client.titleTurns.length = 0;
    models.client.chatIdentities.length = 0;
    models.client.titleResponse = 'Generated Title';
    models.client.responses = ['fake assistant'];
    models.client.usage = {
      inputTokens: 3,
      inputTokenDetails: {
        noCacheTokens: 1,
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
      },
      cachedInputTokens: 2,
      outputTokens: 5,
      outputTokenDetails: { textTokens: 4, reasoningTokens: 1 },
      totalTokens: 8,
      reasoningTokens: 1,
    };
    models.client.delayMs = 0;
  });

  afterEach(async () => {
    releaseHeldTurn?.();
    releaseHeldTurn = undefined;
    // Single-flight hygiene: a test that leaves a non-terminal run poisons
    // every later test on the same chat (409 at the unique index). Finish
    // any leftovers so state never leaks across tests.
    await tenantDb.runAs(userAId, async (tx) => {
      const repo = new RunsRepository(tx);
      const runs = await repo.findByChatId(chatA, userAId);

      for (const leftover of runs) {
        if (
          !['completed', 'failed', 'cancelled', 'expired'].includes(
            leftover.status,
          )
        ) {
          await repo.markFinished(leftover.id, userAId, 'cancelled', {
            error: { message: 'test cleanup' },
          });
        }
      }
    });
  });

  it('reads persisted message history over guarded HTTP and hides it cross-tenant', async () => {
    const historyChatId = await createChat(userAId, 'History API Chat');
    const userMessageId = crypto.randomUUID();
    let assistantMessageId = '';

    await tenantDb.runAs(userAId, async (tx) => {
      const messagesRepo = new MessagesRepository(tx);
      await messagesRepo.create({
        id: userMessageId,
        chatId: historyChatId,
        role: 'user',
        senderUserId: userAId,
        parts: [{ type: 'text', text: 'History prompt' }],
        attachments: [{ type: 'file', name: 'context.txt' }],
      });

      const assistantMessage = await messagesRepo.create({
        chatId: historyChatId,
        role: 'assistant',
        senderUserId: null,
        parts: [{ type: 'text', text: 'History answer' }],
        attachments: [],
        usage: { status: 'completed', cachedInputTokens: 1 },
        inReplyTo: userMessageId,
      });

      assistantMessageId = assistantMessage.id;
    });

    const ownerRead = await request(http)
      .get(`/api/v1/chats/${historyChatId}/messages`)
      .set('Cookie', cookieA);

    const ownerReadBody: unknown = ownerRead.body;

    if (!isRecord(ownerReadBody) || !Array.isArray(ownerReadBody.messages)) {
      throw new Error('Expected a messages array');
    }

    const [firstMessage, secondMessage]: Array<unknown> =
      ownerReadBody.messages;

    assertOrderedMessage(firstMessage);
    assertOrderedMessage(secondMessage);

    expect(ownerRead.status).toBe(200);
    expect(ownerReadBody).toEqual({
      messages: [
        expect.objectContaining({
          id: userMessageId,
          chatId: historyChatId,
          seq: expect.any(Number),
          role: 'user',
          senderUserId: userAId,
          parts: [{ type: 'text', text: 'History prompt' }],
          attachments: [{ type: 'file', name: 'context.txt' }],
          usage: null,
          inReplyTo: null,
          createdAt: expect.any(String),
        }),
        expect.objectContaining({
          id: assistantMessageId,
          chatId: historyChatId,
          seq: expect.any(Number),
          role: 'assistant',
          senderUserId: null,
          parts: [{ type: 'text', text: 'History answer' }],
          attachments: [],
          usage: { status: 'completed', cachedInputTokens: 1 },
          inReplyTo: userMessageId,
          createdAt: expect.any(String),
        }),
      ],
      // This Chat has messages but no Run: the follow-up actions have nothing
      // to act on.
      latestRun: null,
    });
    expect(Date.parse(firstMessage.createdAt)).not.toBeNaN();
    expect(Date.parse(secondMessage.createdAt)).not.toBeNaN();
    expect(firstMessage.seq).toBeLessThan(secondMessage.seq);

    const olderPage = await request(http)
      .get(`/api/v1/chats/${historyChatId}/messages`)
      .query({ limit: 1, beforeSeq: secondMessage.seq })
      .set('Cookie', cookieA);

    expect(olderPage.status).toBe(200);
    expect(olderPage.body).toEqual({
      messages: [
        expect.objectContaining({
          id: userMessageId,
          seq: firstMessage.seq,
        }),
      ],
      latestRun: null,
    });

    const tooLarge = await request(http)
      .get(`/api/v1/chats/${historyChatId}/messages`)
      .query({ limit: 201 })
      .set('Cookie', cookieA);

    expect(tooLarge.status).toBe(400);

    const crossTenantRead = await request(http)
      .get(`/api/v1/chats/${historyChatId}/messages`)
      .set('Cookie', cookieB);

    expect(crossTenantRead.status).toBe(404);

    const anonymousRead = await request(http).get(
      `/api/v1/chats/${historyChatId}/messages`,
    );

    expect(anonymousRead.status).toBe(401);
  });

  it('omits retained read bytes from the owner history and reveals nothing to another owner', async () => {
    const retainedChatId = await createChat(userAId, 'Retained read API Chat');
    // Base64 of "RETAINEDBYTES": a marker no other response field can produce.
    const retainedData = 'UkVUQUlORURCWVRFUw==';

    const retainedMedia = {
      mediaType: 'image/png',
      width: 1600,
      height: 900,
      data: retainedData,
    };

    const imports = {
      locator: 'shot.png',
      outcome: 'imported',
      width: 1600,
      height: 900,
      mediaType: 'image/png',
      retainedMedia,
    };

    const toolPart = {
      type: 'tool-read',
      toolCallId: 'call-1',
      state: 'output-available',
      input: { path: '/work/shot.png' },
      output: {
        kind: 'image',
        mediaType: 'image/png',
        width: 1600,
        height: 900,
        path: '/work/shot.png',
        thumbnail: 'data:image/webp;base64,AAAA',
      },
      retainedMedia,
    };

    let userMessageId = '';

    await tenantDb.runAs(userAId, async (tx) => {
      const messagesRepo = new MessagesRepository(tx);

      const userMessage = await messagesRepo.create({
        chatId: retainedChatId,
        role: 'user',
        senderUserId: userAId,
        parts: [
          { type: 'text', text: 'look at @shot.png' },
          {
            type: 'data-context',
            data: {
              v: 1,
              producer: 'prompt-imports',
              form: 'notice',
              text: 'Imported 1 target.',
              payload: { imports: [imports] },
            },
          },
        ],
      });

      userMessageId = userMessage.id;
      await messagesRepo.create({
        chatId: retainedChatId,
        role: 'assistant',
        senderUserId: null,
        parts: [{ type: 'text', text: 'It is an image.' }, toolPart],
        attachments: [],
        inReplyTo: userMessageId,
      });
    });

    const ownerRead = await request(http)
      .get(`/api/v1/chats/${retainedChatId}/messages`)
      .set('Cookie', cookieA);

    expect(ownerRead.status).toBe(200);
    expect(ownerRead.text).not.toContain(retainedData);
    expect(ownerRead.body).toMatchObject({
      messages: [
        {
          role: 'user',
          parts: [
            { type: 'text', text: 'look at @shot.png' },
            {
              type: 'data-context',
              data: {
                v: 1,
                producer: 'prompt-imports',
                form: 'notice',
                text: 'Imported 1 target.',
                payload: {
                  imports: [
                    {
                      locator: 'shot.png',
                      outcome: 'imported',
                      width: 1600,
                      height: 900,
                      mediaType: 'image/png',
                    },
                  ],
                },
              },
            },
          ],
        },
        {
          role: 'assistant',
          parts: [
            { type: 'text', text: 'It is an image.' },
            {
              type: 'tool-read',
              toolCallId: 'call-1',
              state: 'output-available',
              input: { path: '/work/shot.png' },
              output: toolPart.output,
            },
          ],
        },
      ],
    });

    const foreignRead = await request(http)
      .get(`/api/v1/chats/${retainedChatId}/messages`)
      .set('Cookie', cookieB);

    expect(foreignRead.status).toBe(404);
    expect(foreignRead.text).not.toContain(retainedData);
    expect(foreignRead.body).not.toHaveProperty('messages');

    // The stored row keeps its bytes: the next request replays them.
    const stored = await tenantDb.runAs(userAId, (tx) =>
      new MessagesRepository(tx).findById(
        retainedChatId,
        userAId,
        userMessageId,
      ),
    );

    expect(JSON.stringify(stored?.parts)).toContain(retainedData);
  });

  it('reports the latest Run of the Chat from the same read as its messages', async () => {
    const runChatId = await createChat(userAId, 'Latest run API Chat');
    const userMessageId = crypto.randomUUID();
    let failedRunId = '';
    let continueRunId = '';

    await tenantDb.runAs(userAId, async (tx) => {
      const messagesRepo = new MessagesRepository(tx);
      const runsRepo = new RunsRepository(tx);
      await messagesRepo.create({
        id: userMessageId,
        chatId: runChatId,
        role: 'user',
        senderUserId: userAId,
        parts: [{ type: 'text', text: 'A turn that failed at pickup' }],
      });

      // Failed before it dispatched: nothing of the turn was written, and the
      // follow-up actions must still judge it.
      const failed = await runsRepo.create({
        chatId: runChatId,
        messageId: userMessageId,
        userId: userAId,
        modelId: 'system:test-model-a',
        effort: 'high',
        permissionMode: 'bypass',
      });

      // The same message the Run's stream error frame carries.
      await runsRepo.markFinished(failed.id, userAId, 'failed', {
        error: {
          message: 'This model is unavailable for free.',
          code: 'context_incompatible',
          resetsAt: 1_900_000_000_000,
        },
      });
      failedRunId = failed.id;
    });

    // The scenario shape: a failed Run with no reply, model A, mode `bypass`,
    // and no follow-up action.
    const failedRead = await request(http)
      .get(`/api/v1/chats/${runChatId}/messages`)
      .set('Cookie', cookieA);

    expect(failedRead.status).toBe(200);
    expect(
      z.object({ latestRun: z.unknown() }).parse(failedRead.body).latestRun,
    ).toEqual({
      id: failedRunId,
      messageId: userMessageId,
      kind: 'turn',
      status: 'failed',
      followUpAction: null,
      selector: 'system:test-model-a',
      modelId: 'system:test-model-a',
      effort: 'high',
      permissionMode: 'bypass',
      error: 'This model is unavailable for free.',
      errorCode: 'context_incompatible',
      errorResetsAt: 1_900_000_000_000,
      quotaWait: null,
    });
    // A Continue Run on the same turn is the newest Run, and records the action
    // that started it. It is created in its own transaction so its `createdAt`
    // is strictly later than the Run it continues.
    await tenantDb.runAs(userAId, async (tx) => {
      const runsRepo = new RunsRepository(tx);

      const continued = await runsRepo.create({
        chatId: runChatId,
        messageId: userMessageId,
        userId: userAId,
        modelId: 'system:test-model-a',
        effort: 'high',
        permissionMode: 'default',
        followUpAction: 'continue',
        sourceRunId: failedRunId,
      });

      // A cancelled Run records why, but its stream sends no error frame.
      await runsRepo.markFinished(continued.id, userAId, 'cancelled', {
        error: { message: 'Cancelled.' },
      });
      continueRunId = continued.id;
    });

    const read = await request(http)
      .get(`/api/v1/chats/${runChatId}/messages`)
      .set('Cookie', cookieA);

    expect(read.status).toBe(200);
    expect(
      z.object({ latestRun: z.unknown() }).parse(read.body).latestRun,
    ).toEqual({
      id: continueRunId,
      kind: 'turn',
      messageId: userMessageId,
      status: 'cancelled',
      followUpAction: 'continue',
      selector: 'system:test-model-a',
      modelId: 'system:test-model-a',
      effort: 'high',
      permissionMode: 'default',
      error: null,
      errorCode: null,
      errorResetsAt: null,
      quotaWait: null,
    });
    expect(continueRunId).not.toBe(failedRunId);

    let compactionRunId = '';
    await tenantDb.runAs(userAId, async (tx) => {
      const compaction = await new RunsRepository(tx).create({
        chatId: runChatId,
        messageId: null,
        userId: userAId,
        modelId: 'system:test-model-a',
        kind: 'compaction',
        permissionMode: 'default',
      });

      await new RunsRepository(tx).markFinished(
        compaction.id,
        userAId,
        'completed',
      );
      compactionRunId = compaction.id;
    });

    const compactionRead = await request(http)
      .get(`/api/v1/chats/${runChatId}/messages`)
      .set('Cookie', cookieA);

    expect(compactionRead.status).toBe(200);
    expect(
      z.object({ latestRun: z.unknown() }).parse(compactionRead.body).latestRun,
    ).toMatchObject({
      id: compactionRunId,
      kind: 'compaction',
      messageId: null,
      status: 'completed',
    });

    const foreignRead = await request(http)
      .get(`/api/v1/chats/${runChatId}/messages`)
      .set('Cookie', cookieB);

    expect(foreignRead.status).toBe(404);
    expect(foreignRead.body).not.toHaveProperty('latestRun');
  });
  it('exposes only quota wait scheduling fields to its owner over HTTP', async () => {
    const chatId = await createChat(userAId, 'Quota wait API Chat');
    const messageId = crypto.randomUUID();
    const resetsAt = '2026-11-20T12:00:00.000Z';
    const wakeAt = '2026-11-20T12:01:00.000Z';

    const awaiting = {
      kind: 'quota' as const,
      failureClass: 'rate_limited' as const,
      resetsAt,
      wakeAt,
      resumeAt: 'preDispatch' as const,
      waitCount: 3,
    };

    let runId = '';

    await tenantDb.runAs(userAId, async (tx) => {
      await new MessagesRepository(tx).create({
        id: messageId,
        chatId,
        role: 'user',
        senderUserId: userAId,
        parts: [{ type: 'text', text: 'Wait for quota' }],
      });

      const run = await new RunsRepository(tx).create({
        chatId,
        messageId,
        userId: userAId,
        modelId: 'system:test-model-a',
        permissionMode: 'default',
      });

      await tx
        .update(runs)
        .set({ status: 'awaiting_quota', awaiting })
        .where(eq(runs.id, run.id));
      runId = run.id;
    });

    const ownerRead = await request(http)
      .get(`/api/v1/chats/${chatId}/messages`)
      .set('Cookie', cookieA);

    expect(ownerRead.status).toBe(200);
    expect(
      z.object({ latestRun: z.unknown() }).parse(ownerRead.body).latestRun,
    ).toEqual({
      id: runId,
      kind: 'turn',
      messageId,
      status: 'awaiting_quota',
      followUpAction: null,
      selector: 'system:test-model-a',
      modelId: 'system:test-model-a',
      effort: null,
      permissionMode: 'default',
      error: null,
      errorCode: null,
      errorResetsAt: null,
      quotaWait: { failureClass: 'rate_limited', resetsAt, wakeAt },
    });

    const directOwnerRead = await request(http)
      .get(`/api/v1/runs/${runId}`)
      .set('Cookie', cookieA);

    expect(directOwnerRead.status).toBe(200);

    const directOwnerRun = z
      .object({ quotaWait: quotaWaitResponse })
      .parse(directOwnerRead.body);

    expect(directOwnerRun.quotaWait).toEqual({
      failureClass: 'rate_limited',
      resetsAt,
      wakeAt,
    });
    expect(Object.keys(directOwnerRun.quotaWait).sort()).toEqual([
      'failureClass',
      'resetsAt',
      'wakeAt',
    ]);

    const activeRead = await request(http)
      .get('/api/v1/me/runs')
      .query({ status: 'active' })
      .set('Cookie', cookieA);

    const activeRuns = z.array(z.unknown()).parse(activeRead.body);

    const activeRun = activeRuns.find(
      (candidate) => isRecord(candidate) && candidate['runId'] === runId,
    );

    expect(activeRead.status).toBe(200);

    const activeRunQuotaWait = z
      .object({ quotaWait: quotaWaitResponse })
      .parse(isRecord(activeRun) ? activeRun : undefined);

    expect(activeRunQuotaWait.quotaWait).toEqual({
      failureClass: 'rate_limited',
      resetsAt,
      wakeAt,
    });

    const directForeignRead = await request(http)
      .get(`/api/v1/runs/${runId}`)
      .set('Cookie', cookieB);

    expect(directForeignRead.status).toBe(404);
    expect(directForeignRead.body).not.toHaveProperty('quotaWait');

    const foreignRead = await request(http)
      .get(`/api/v1/chats/${chatId}/messages`)
      .set('Cookie', cookieB);

    expect(foreignRead.status).toBe(404);
    expect(foreignRead.body).not.toHaveProperty('latestRun');
  });

  it('The boundary shows the focus', async () => {
    const checkpointChatId = await createChat(userAId, 'Checkpoint API Chat');
    const checkpointIds: Array<string> = [];

    // Rows by seq: 1 user, 2 assistant, 3 user, 4 C1 (through 2), 5 assistant,
    // 6 user, 7 assistant, 8 user, 9 C2 (through 7), 10 assistant — each
    // checkpoint stored after the user row that triggered it, as production
    // publishes them.
    await tenantDb.runAs(userAId, async (tx) => {
      const messagesRepo = new MessagesRepository(tx);

      const append = async (role: 'user' | 'assistant', text: string) =>
        messagesRepo.create({
          chatId: checkpointChatId,
          role,
          senderUserId: role === 'user' ? userAId : null,
          parts: [{ type: 'text', text }],
          attachments: [],
        });

      const checkpoint = async (
        summary: string,
        absorbedThroughSeq: number,
        focus: string | null = null,
      ) =>
        (
          await messagesRepo.createCheckpoint({
            chatId: checkpointChatId,
            absorbedThroughSeq,
            part: createCompactionCheckpointPart(summary, focus),
            usage: {
              inputTokens: 2000,
              outputTokens: 200,
              modelId: 'e2e-checkpoint-model',
            },
          })
        ).id;

      await append('user', 'u1');
      await append('assistant', 'a2');
      await append('user', 'u3');
      checkpointIds.push(await checkpoint('First API summary', 2));
      await append('assistant', 'a5');
      await append('user', 'u6');
      await append('assistant', 'a7');
      await append('user', 'u8');
      checkpointIds.push(
        await checkpoint('Second API summary', 7, 'keep the migration plan'),
      );
      await append('assistant', 'a10');
    });

    const readMessages = async (query: string) => {
      const response = await request(http)
        .get(`/api/v1/chats/${checkpointChatId}/messages${query}`)
        .set('Cookie', cookieA);

      expect(response.status).toBe(200);

      return z.object({ messages: z.array(z.unknown()) }).parse(response.body)
        .messages;
    };

    const firstCheckpoint = expect.objectContaining({
      id: checkpointIds[0],
      role: 'checkpoint',
      absorbedThroughSeq: 2,
      absorbedMessageCount: 2,
      summary: 'First API summary',
      focus: null,
      stats: {
        beforeTokens: 2000,
        afterTokens: 200,
        modelId: 'e2e-checkpoint-model',
      },
    });

    const secondCheckpoint = expect.objectContaining({
      id: checkpointIds[1],
      role: 'checkpoint',
      absorbedThroughSeq: 7,
      // Rows 3, 5, 6 and 7: the earlier checkpoint row is not counted.
      absorbedMessageCount: 4,
      summary: 'Second API summary',
      focus: 'keep the migration plan',
    });

    expect(await readMessages('')).toEqual(
      expect.arrayContaining([firstCheckpoint, secondCheckpoint]),
    );

    // A page holding only the later checkpoint still reports its whole
    // interval, though the earlier checkpoint and most absorbed rows are
    // outside the window.
    const lastPage = await readMessages('?limit=2&beforeSeq=10');
    expect(lastPage).toEqual([
      expect.objectContaining({ seq: 8, role: 'user' }),
      secondCheckpoint,
    ]);
  });

  it('loads target-ended windows, rejects missing targets, and hides foreign targets', async () => {
    const targetChatId = await createChat(userAId, 'Target API Chat');
    const targetMessages: Array<Message> = [];

    await tenantDb.runAs(userAId, async (tx) => {
      const messagesRepo = new MessagesRepository(tx);

      for (const text of ['first', 'middle', 'latest']) {
        targetMessages.push(
          await messagesRepo.create({
            chatId: targetChatId,
            role: 'user',
            senderUserId: userAId,
            parts: [{ type: 'text', text }],
            attachments: [],
          }),
        );
      }
    });

    for (const [index, target] of targetMessages.entries()) {
      const response = await request(http)
        .get(`/api/v1/chats/${targetChatId}/messages`)
        .query({ limit: 2, targetSeq: target.seq })
        .set('Cookie', cookieA);

      const body = z
        .object({ messages: z.array(z.object({ seq: z.number() })) })
        .parse(response.body);

      expect(response.status).toBe(200);
      expect(body.messages.map((message) => message.seq)).toEqual(
        targetMessages
          .slice(Math.max(0, index - 1), index + 1)
          .map((message) => message.seq),
      );
      expect(body.messages.at(-1)?.seq).toBe(target.seq);
    }

    const missingTarget = await request(http)
      .get(`/api/v1/chats/${targetChatId}/messages`)
      .query({ targetSeq: targetMessages.at(-1)!.seq + 1 })
      .set('Cookie', cookieA);

    expect(missingTarget.status).toBe(404);

    const deletedTarget = targetMessages[1];
    await tenantDb.runAs(userAId, (tx) =>
      tx.execute(dsql`delete from messages where id = ${deletedTarget.id}`),
    );

    const deletedResponse = await request(http)
      .get(`/api/v1/chats/${targetChatId}/messages`)
      .query({ targetSeq: deletedTarget.seq })
      .set('Cookie', cookieA);

    expect(deletedResponse.status).toBe(404);

    const otherChatId = await createChat(userBId, 'Foreign Target API Chat');

    const [otherMessage] = await tenantDb.runAs(userBId, async (tx) => {
      const created = await new MessagesRepository(tx).create({
        chatId: otherChatId,
        role: 'user',
        senderUserId: userBId,
        parts: [{ type: 'text', text: 'foreign' }],
        attachments: [],
      });

      return [created];
    });

    await tenantDb.runAs(userBId, (tx) =>
      new ChatsRepository(tx).update(otherChatId, userBId, {
        visibility: 'public',
      }),
    );

    const ownerToForeign = await request(http)
      .get(`/api/v1/chats/${otherChatId}/messages`)
      .query({ targetSeq: otherMessage.seq })
      .set('Cookie', cookieA);

    expect(ownerToForeign.status).toBe(404);

    const foreignToOwner = await request(http)
      .get(`/api/v1/chats/${targetChatId}/messages`)
      .query({ targetSeq: targetMessages[0].seq })
      .set('Cookie', cookieB);

    expect(foreignToOwner.status).toBe(404);
  });

  it('rejects invalid target history queries before repository access', async () => {
    const invalidQueryChatId = await createChat(
      userAId,
      'Invalid Target API Chat',
    );

    const findChat = vi.spyOn(ChatsRepository.prototype, 'findById');
    const findMessages = vi.spyOn(MessagesRepository.prototype, 'findByChatId');

    for (const query of [
      { targetSeq: '0' },
      { targetSeq: '-1' },
      { targetSeq: '1.5' },
      { targetSeq: '9007199254740992' },
      { beforeSeq: '1.5' },
      { targetSeq: '7', beforeSeq: '6' },
      { targetSeq: '7', unknown: 'value' },
    ]) {
      const response = await request(http)
        .get(`/api/v1/chats/${invalidQueryChatId}/messages`)
        .query(query)
        .set('Cookie', cookieA);

      expect(response.status).toBe(400);
    }

    expect(findChat).not.toHaveBeenCalled();
    expect(findMessages).not.toHaveBeenCalled();
  });

  it('caps default HTTP message history reads at the latest 100 messages', async () => {
    const cappedChatId = await createChat(userAId, 'Capped History API Chat');
    const seededMessageIds: Array<string> = [];

    await tenantDb.runAs(userAId, async (tx) => {
      const messagesRepo = new MessagesRepository(tx);

      for (let index = 0; index < 101; index += 1) {
        const id = crypto.randomUUID();
        seededMessageIds.push(id);
        await messagesRepo.create({
          id,
          chatId: cappedChatId,
          role: 'user',
          senderUserId: userAId,
          parts: [{ type: 'text', text: `History prompt ${index}` }],
        });
      }
    });

    const ownerRead = await request(http)
      .get(`/api/v1/chats/${cappedChatId}/messages`)
      .set('Cookie', cookieA);

    const ownerReadBody = z
      .object({
        messages: z.array(z.object({ id: z.string(), seq: z.number() })),
      })
      .parse(ownerRead.body);

    expect(ownerRead.status).toBe(200);
    expect(ownerReadBody.messages).toHaveLength(100);
    expect(ownerReadBody.messages.map((message) => message.id)).toEqual(
      seededMessageIds.slice(1),
    );
    expect(
      ownerReadBody.messages.every((message, index, messages) =>
        index === 0 ? true : messages[index - 1].seq < message.seq,
      ),
    ).toBe(true);
  });

  it('streams a UI-message SSE reply and persists user + assistant with usage', async () => {
    const telemetryLog = vi
      .spyOn(turnTelemetryLogger, 'info')
      .mockImplementation(() => {});

    models.client.responses = ['hello from model'];
    const userMessageId = crypto.randomUUID();

    const res = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Hello' }],
        },
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(streamedText(res.text)).toBe('hello from model');
    expect(models.client.turns).toHaveLength(1);

    const messages = await listMessages(chatA);

    const assistantMessage = messages.find(
      (message) =>
        message.role === 'assistant' && message.inReplyTo === userMessageId,
    );

    expectTemporalRow(
      messages.find((message) => message.id === userMessageId)?.parts ?? [],
    );
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: userMessageId,
          role: 'user',
          parts: [expect.anything(), { type: 'text', text: 'Hello' }],
        }),
        expect.objectContaining({
          role: 'assistant',
          parts: [{ type: 'text', text: 'hello from model', step: 0 }],
          usage: expect.objectContaining({
            inputTokens: 3,
            cachedInputTokens: 2,
            outputTokens: 5,
            totalTokens: 8,
            reasoningTokens: 1,
            modelId: 'system:openai:gpt-5.4-mini',
            latencyMs: expect.any(Number),
            finishReason: 'stop',
            status: 'completed',
            costUsd: 0.0000234,
          }),
          inReplyTo: userMessageId,
        }),
      ]),
    );
    expect(assistantMessage?.usage).toEqual(
      expect.objectContaining({
        cachedInputTokens: 2,
      }),
    );
    const assistantUsage = assistantMessage?.usage;
    assertUsageTokens(assistantUsage);
    expect(
      assistantUsage.cachedInputTokens / assistantUsage.inputTokens,
    ).toBeCloseTo(2 / 3);
    // The terminal event can close the SSE response before post-commit search
    // indexing and telemetry finish. Assert the documented eventual boundary.
    await waitFor(() => telemetryLog.mock.calls.length >= 1, 5000);
    expect(telemetryLog).toHaveBeenCalledTimes(1);
    expect(telemetryLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'assistant_turn_completed',
        chatId: chatA,
        messageId: assistantMessage?.id,
        inReplyTo: userMessageId,
        inputTokens: 3,
        cachedInputTokens: 2,
        outputTokens: 5,
        totalTokens: 8,
        reasoningTokens: 1,
        modelId: 'system:openai:gpt-5.4-mini',
        finishReason: 'stop',
        status: 'completed',
        costUsd: 0.0000234,
      }),
    );
    expect(JSON.stringify(telemetryLog.mock.calls[0]?.[0])).not.toContain(
      'Hello',
    );
    expect(JSON.stringify(telemetryLog.mock.calls[0]?.[0])).not.toContain(
      'hello from model',
    );
  });

  it('does not fail the turn when the telemetry log sink throws', async () => {
    vi.spyOn(turnTelemetryLogger, 'info').mockImplementation(() => {
      throw new Error('pino sink failed');
    });
    models.client.responses = ['still persisted'];
    const userMessageId = crypto.randomUUID();

    const res = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Hello' }],
        },
      });

    expect(res.status).toBe(200);
    expect(streamedText(res.text)).toBe('still persisted');
    const messages = await listMessages(chatA);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          parts: [{ type: 'text', text: 'still persisted', step: 0 }],
          usage: expect.objectContaining({
            status: 'completed',
            cachedInputTokens: 2,
          }),
          inReplyTo: userMessageId,
        }),
      ]),
    );
  });

  it('returns 404 and writes nothing for a cross-tenant chat', async () => {
    const before = await listMessages(chatA);

    const res = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieB)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: 'steal' }],
        },
      });

    expect(res.status).toBe(404);
    expect(models.client.turns).toHaveLength(0);
    await expect(listMessages(chatA)).resolves.toEqual(before);
  });

  it('does not require a provider credential before enqueueing a turn', async () => {
    models.credential = null;
    const userMessageId = crypto.randomUUID();

    const res = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'No key' }],
        },
      });

    expect(res.status).toBe(200);
    expect(models.client.turns).toHaveLength(1);
    const messages = await listMessages(chatA);
    expect(messages.some((message) => message.id === userMessageId)).toBe(true);
  });

  it('returns 409 when the client message id collides with a non-user row', async () => {
    const collisionId = crypto.randomUUID();
    await tenantDb.runAs(userAId, (tx) =>
      new MessagesRepository(tx).create({
        id: collisionId,
        chatId: chatA,
        role: 'assistant',
        senderUserId: null,
        parts: [{ type: 'text', text: 'Existing assistant' }],
      }),
    );
    const before = await listMessages(chatA);

    const res = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: collisionId,
          parts: [{ type: 'text', text: 'Colliding prompt' }],
        },
      });

    expect(res.status).toBe(409);
    expect(models.client.turns).toHaveLength(0);
    await expect(listMessages(chatA)).resolves.toEqual(before);
  });

  it('rejects a completed turn retry on the existing message id', async () => {
    models.client.responses = ['first answer'];
    const userMessageId = crypto.randomUUID();

    const first = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Once' }],
        },
      });

    expect(first.status).toBe(200);

    const second = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Once' }],
        },
      });

    expect(second.status).toBe(409);
    expect(models.client.turns).toHaveLength(1);

    const messages = await listMessages(chatA);
    expect(messages.filter((m) => m.id === userMessageId)).toHaveLength(1);
    expect(messages.filter((m) => m.inReplyTo === userMessageId)).toHaveLength(
      1,
    );
  });

  /** Find chatA's run for a message and cancel it via the HTTP surface. */
  async function cancelRunForMessage(messageId: string) {
    const runs = await tenantDb.runAs(userAId, (tx) =>
      new RunsRepository(tx).findByChatId(chatA, userAId),
    );

    const run = runs.find((r) => r.messageId === messageId);
    expect(run).toBeDefined();

    const cancelRes = await request(http)
      .patch(`/api/v1/runs/${run!.id}`)
      .set('Cookie', cookieA)
      .send({ status: 'cancelled' });

    expect(cancelRes.status).toBe(200);

    return run!;
  }

  // #73 — event-driven abort fidelity: with an effectively infinite model
  // delay, ONLY the abort event can end the turn (no polling branch). The
  // no-partial-write guarantee under durable-run semantics: cancellation goes
  // through PATCH /runs/:id (transport abort deliberately never kills a run),
  // onFinish never fires, the persisted assistant row is the empty aborted
  // placeholder, and the run terminates cancelled (freeing single-flight).
  it('an event-driven mid-stream cancel fires onError, never onFinish, no partial text', async () => {
    models.client.delayMs = 60_000;
    const finishCallsBefore = models.client.onFinishCalls;
    const turnsBefore = models.client.turns.length;
    const userMessageId = crypto.randomUUID();

    const pending = request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Abort me mid-stream' }],
        },
      });

    const settled = pending.then(
      () => undefined,
      () => undefined,
    );

    await waitFor(() => models.client.turns.length === turnsBefore + 1, 5000);
    const run = await cancelRunForMessage(userMessageId);
    await settled;
    models.client.delayMs = 0;

    // The cancelled turn persisted only the empty placeholder, never text.
    await waitFor(async () => {
      const messages = await listMessages(chatA);

      return messages.some(
        (m) =>
          m.inReplyTo === userMessageId &&
          Array.isArray(m.parts) &&
          m.parts.length === 0 &&
          isRecord(m.usage) &&
          m.usage.status === 'aborted',
      );
    }, 5000);
    expect(models.client.onFinishCalls).toBe(finishCallsBefore);

    // And the run reached a terminal cancelled state, freeing single-flight.
    const finalRun = await tenantDb.runAs(userAId, (tx) =>
      new RunsRepository(tx).findById(run.id, userAId),
    );

    expect(finalRun?.status).toBe('cancelled');
  });

  it('rejects a cancelled turn retry on the existing message id', async () => {
    // Worker semantics: a turn is interrupted by CANCELLING its run (PATCH),
    // not by aborting the transport — disconnects deliberately don't kill
    // runs. Cancel mid-flight, then retry the same message id.
    models.client.delayMs = 400;
    const userMessageId = crypto.randomUUID();

    const pending = request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Try again' }],
        },
      });

    const settled = pending.then(
      (res) => res,
      () => undefined,
    );

    await waitFor(() => models.client.turns.length === 1, 5000);
    // The run for THIS message (findByChatId is oldest-first and chatA
    // accumulates runs across the suite).
    const run = await cancelRunForMessage(userMessageId);

    await settled;
    await waitFor(async () => {
      const current = await tenantDb.runAs(userAId, (tx) =>
        new RunsRepository(tx).findById(run.id, userAId),
      );

      if (current == null) {
        return false;
      }

      return ['cancelled', 'failed', 'completed', 'expired'].includes(
        current.status,
      );
    }, 10_000);
    models.client.delayMs = 0;

    const turnsAfterCancel = models.client.turns.length;
    models.client.responses = ['retry answer'];

    const retried = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Try again' }],
        },
      });

    expect(retried.status).toBe(409);
    expect(models.client.turns).toHaveLength(turnsAfterCancel);

    const messages = await listMessages(chatA);
    expect(messages.filter((m) => m.id === userMessageId)).toHaveLength(1);
    expect(messages.filter((m) => m.inReplyTo === userMessageId)).toHaveLength(
      1,
    );
  });

  // Rewritten for #48 single-flight: v0.1 allowed overlapping turns with
  // seq-isolated contexts; runs are now serialized per chat — an overlapping
  // send is rejected outright, and a subsequent send sees the prior turn.
  it('serializes turns per chat: overlap rejected, next turn sees prior history', async () => {
    const completion = holdNextTurn();
    models.client.responses = ['answer one', 'answer two'];
    const firstId = crypto.randomUUID();

    const firstRequest = request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: firstId,
          parts: [{ type: 'text', text: 'Prompt one' }],
        },
      });

    const firstResponse = firstRequest.then((res) => res);
    await Promise.race([
      completion.started,
      firstResponse.then(() => {
        throw new Error(
          'First request settled before reaching the completion gate.',
        );
      }),
    ]);

    const overlapping = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: 'Prompt two' }],
        },
      });

    completion.release();
    expect(overlapping.status).toBe(409);

    const first = await firstResponse;
    expect(first.status).toBe(200);
    models.client.delayMs = 0;

    // The first turn's context never saw the rejected send.
    expect(JSON.stringify(models.client.turns[0].messages)).not.toContain(
      'Prompt two',
    );

    // After the in-flight run finished, the chat accepts the next turn — and
    // its context includes the completed first exchange.
    const secondId = crypto.randomUUID();

    const second = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: secondId,
          parts: [{ type: 'text', text: 'Prompt two' }],
        },
      });

    expect(second.status).toBe(200);
    expect(models.client.turns).toHaveLength(2);
    const secondContext = JSON.stringify(models.client.turns[1].messages);
    expect(secondContext).toContain('Prompt one');
    expect(secondContext).toContain('answer one');

    const messages = await listMessages(chatA);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'assistant', inReplyTo: firstId }),
        expect.objectContaining({ role: 'assistant', inReplyTo: secondId }),
      ]),
    );
  });

  it('rejects malformed bodies before any write', async () => {
    const before = await listMessages(chatA);

    const res = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '' }],
        },
      });

    expect(res.status).toBe(400);
    expect(models.client.turns).toHaveLength(0);
    await expect(listMessages(chatA)).resolves.toEqual(before);
  });

  // #86 — first message creates the chat (upsert on a client-supplied id).
  it('creates the chat on the first message to a not-yet-existing id', async () => {
    models.client.responses = ['created via first message'];
    const newChatId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const res = await request(http)
      .post(`/api/v1/chats/${newChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'First' }],
        },
      });

    expect(res.status).toBe(200);
    expect(streamedText(res.text)).toBe('created via first message');

    // The chat now exists, owned by the sender (never the client).
    const chat = await request(http)
      .get(`/api/v1/chats/${newChatId}`)
      .set('Cookie', cookieA);

    expect(chat.status).toBe(200);
    expect(chat.body).toMatchObject({
      id: newChatId,
      ownerUserId: userAId,
    });

    // #78 — the completed first turn titles the still-untitled chat. Polled,
    // not asserted outright: titling runs AFTER the terminal run event that
    // ends the stream (a title is a second model call — holding the stream open
    // for it would be the wrong trade), so the response above can legitimately
    // land before the title commits. Only the assistant message is atomic with
    // the terminal write (#261).
    const readChat = () =>
      request(http).get(`/api/v1/chats/${newChatId}`).set('Cookie', cookieA);

    await waitFor(async () => {
      const body: unknown = (await readChat()).body;

      return isRecord(body) && body.title === 'Generated Title';
    }, 10_000);
    expect((await readChat()).body).toMatchObject({ title: 'Generated Title' });
    expect(models.client.titleTurns.length).toBeGreaterThanOrEqual(1);
    // provider-api-selection D3/D5: both requests are this Chat's — the turn on
    // the main lane, the titler on the title lane; only the lane differs.
    expect(
      models.client.chatIdentities.find((identity) => identity.lane === 'main'),
    ).toStrictEqual({ id: newChatId, lane: 'main' });
    expect(
      models.client.chatIdentities.find(
        (identity) => identity.lane === 'title',
      ),
    ).toStrictEqual({ id: newChatId, lane: 'title' });
    expect(models.createClientCalls).toContainEqual(
      expect.objectContaining({ modelId: 'system:openai:gpt-5.4-mini' }),
    );
    expect(models.createClientCalls).toContainEqual(
      expect.objectContaining({ modelId: 'system:openai:gpt-5.4-nano' }),
    );

    // #48 — the turn left a durable run with an ordered lifecycle event log:
    // run row completed, events strictly sequence-ascending, source of truth
    // for replay (#49).
    const runs = await tenantDb.runAs(userAId, (tx) =>
      new RunsRepository(tx).findByChatId(newChatId, userAId),
    );

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      messageId: userMessageId,
      userId: userAId,
      modelId: 'system:openai:gpt-5.4-mini',
      status: 'completed',
    });
    expect(runs[0].startedAt).not.toBeNull();
    expect(runs[0].finishedAt).not.toBeNull();

    const events = await tenantDb.runAs(userAId, (tx) =>
      new RunEventsRepository(tx).listByRunId(runs[0].id, userAId),
    );

    // #48 — the turn left a durable run with an ordered lifecycle event log:
    // run row completed, events strictly sequence-ascending, source of truth
    // for replay (#49). The private `run.project_bound` control event is also
    // in the owner's raw log, but it is not part of the consumer-visible
    // lifecycle asserted here.
    assertLifecycleOrder(
      events.map((e) => e.eventType),
      [
        'run.created',
        'run.started',
        'model.requested',
        'model.delta',
        'model.completed',
        'run.completed',
      ],
    );
    expect(
      events.find((event) => event.eventType === 'model.requested')?.payload,
    ).toEqual({
      modelId: 'system:openai:gpt-5.4-mini',
      attemptId: expect.any(String),
    });

    const completedPayload = events.find(
      (event) => event.eventType === 'model.completed',
    )?.payload;

    const completedTelemetry = isRecord(completedPayload)
      ? completedPayload.telemetry
      : undefined;

    expect(completedTelemetry).toEqual(
      expect.objectContaining({
        modelId: 'system:openai:gpt-5.4-mini',
        status: 'completed',
      }),
    );
    expect(completedTelemetry).not.toHaveProperty('model');
    expect(completedTelemetry).not.toHaveProperty('provider');
    const sequences = events.map((e) => e.sequence);
    expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);

    // Both turn messages persisted under the new chat.
    const messages = await listMessages(newChatId);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: userMessageId, role: 'user' }),
        expect.objectContaining({
          role: 'assistant',
          inReplyTo: userMessageId,
        }),
      ]),
    );
  });

  it('does not overwrite a manually confirmed default title while title generation is in flight', async () => {
    let resolveTitle!: (value: string) => void;
    models.client.titleResponse = new Promise<string>((resolve) => {
      resolveTitle = resolve;
    });

    const newChatId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const responsePromise = request(http)
      .post(`/api/v1/chats/${newChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'First' }],
        },
      })
      .then((res) => res);

    await waitFor(() => models.client.titleTurns.length > 0, 5000);

    const rename = await request(http)
      .patch(`/api/v1/chats/${newChatId}`)
      .set('Cookie', cookieA)
      .send({ title: 'New chat' });

    expect(rename.status).toBe(200);
    expect(rename.body).toMatchObject({ title: 'New chat' });

    resolveTitle('Generated Title');
    const res = await responsePromise;
    expect(res.status).toBe(200);

    const chat = await request(http)
      .get(`/api/v1/chats/${newChatId}`)
      .set('Cookie', cookieA);

    expect(chat.status).toBe(200);
    expect(chat.body).toMatchObject({ title: 'New chat' });
  });

  // #48 — per-chat single-flight: while one run is in flight, a DIFFERENT
  // message to the same chat is rejected atomically (the partial unique index,
  // not app logic), and its transaction rolls back leaving nothing behind.
  // Same-message retries are blocked for now: id reuse is rejected on id alone.
  it('rejects a second message while a run is in flight for the chat (409)', async () => {
    const completion = holdNextTurn();
    models.client.responses = ['slow answer'];
    const firstId = crypto.randomUUID();

    const pending = request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: { id: firstId, parts: [{ type: 'text', text: 'First' }] },
      });

    const settled = pending.then(
      (res) => res,
      () => undefined,
    );

    await Promise.race([
      completion.started,
      settled.then(() => {
        throw new Error(
          'First request settled before reaching the completion gate.',
        );
      }),
    ]);

    const secondId = crypto.randomUUID();

    const second = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: { id: secondId, parts: [{ type: 'text', text: 'Second' }] },
      });

    completion.release();
    expect(second.status).toBe(409);

    const first = await settled;
    expect(first?.status).toBe(200);
    models.client.delayMs = 0;

    // The rejected send persisted nothing — its transaction rolled back whole.
    const messages = await listMessages(chatA);
    expect(messages.some((m) => m.id === secondId)).toBe(false);
    expect(messages.some((m) => m.id === firstId)).toBe(true);
  });

  // #48/#49 — the run read surface: run row over HTTP, ordered SSE replay by
  // cursor, and cross-tenant denial (404, no existence leak).
  it('replays run events over SSE by cursor; cross-tenant reads 404', async () => {
    models.client.responses = ['replayed answer'];
    const newChatId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    const res = await request(http)
      .post(`/api/v1/chats/${newChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Replay me' }],
        },
      });

    expect(res.status).toBe(200);

    const [run] = await tenantDb.runAs(userAId, (tx) =>
      new RunsRepository(tx).findByChatId(newChatId, userAId),
    );

    expect(run).toBeDefined();
    await waitFor(async () => {
      const current = await tenantDb.runAs(userAId, (tx) =>
        new RunsRepository(tx).findById(run.id, userAId),
      );

      return current?.status === 'completed';
    }, 5000);

    // Run row over HTTP (egress-allowlisted response shape).
    const runRes = await request(http)
      .get(`/api/v1/runs/${run.id}`)
      .set('Cookie', cookieA);

    expect(runRes.status).toBe(200);
    expect(runRes.body).toMatchObject({
      id: run.id,
      chatId: newChatId,
      messageId: userMessageId,
      status: 'completed',
    });

    // Full SSE replay: ordered lifecycle incl. the coalesced model.delta text.
    const sse = await request(http)
      .get(`/api/v1/runs/${run.id}/events`)
      .set('Cookie', cookieA);

    expect(sse.status).toBe(200);
    expect(sse.headers['content-type']).toContain('text/event-stream');

    const runEventFrameSchema = z.object({
      sequence: z.number(),
      eventType: z.string(),
      payload: z.object({ text: z.string().optional() }).nullable(),
    });

    const frames = z.array(runEventFrameSchema).parse(parseSseEvents(sse.text));
    // Ordered lifecycle incl. the coalesced model.delta text. The private
    // `run.project_bound` control event may be interleaved; it is not part of
    // the consumer-visible lifecycle this replay contract orders.
    assertLifecycleOrder(
      frames.map((f) => f.eventType),
      [
        'run.created',
        'run.started',
        'model.requested',
        'model.delta',
        'model.completed',
        'run.completed',
      ],
    );
    expect(frames.find((f) => f.eventType === 'model.delta')?.payload).toEqual({
      text: 'replayed answer',
    });
    expect(sse.text).toContain('data: [DONE]');

    // Cursor: replay strictly after the last seen sequence → tail only ([DONE]).
    const lastFrame = frames.at(-1);

    if (lastFrame === undefined) expect.unreachable('expected replayed frames');
    const lastSequence = lastFrame.sequence;

    const resumed = await request(http)
      .get(`/api/v1/runs/${run.id}/events?after_sequence=${lastSequence}`)
      .set('Cookie', cookieA);

    expect(resumed.status).toBe(200);
    expect(parseSseEvents(resumed.text)).toHaveLength(0);

    // Cursor mid-stream: only events after it are replayed. Cutting after
    // model.requested proves a resume drops the prefix (including private
    // control events before it) and loses nothing after it.
    const requestedIndex = frames.findIndex(
      (f) => f.eventType === 'model.requested',
    );

    const midFrame = frames[requestedIndex];

    if (midFrame === undefined) {
      expect.unreachable('expected a replayed model.requested frame');
    }

    const midSequence = midFrame.sequence;
    const replayTail = frames.slice(requestedIndex + 1).map((f) => f.eventType);

    const partial = await request(http)
      .get(`/api/v1/runs/${run.id}/events?after_sequence=${midSequence}`)
      .set('Cookie', cookieA);

    const partialFrames = z
      .array(runEventFrameSchema)
      .parse(parseSseEvents(partial.text));

    expect(partialFrames.map((f) => f.eventType)).toEqual(replayTail);

    // Native EventSource reconnect: the browser re-requests the SAME URL (no
    // query cursor) and sends the last `id:` seen via Last-Event-ID (SSE
    // spec). The header must win, or every reconnect replays from zero.
    const reconnected = await request(http)
      .get(`/api/v1/runs/${run.id}/events`)
      .set('Cookie', cookieA)
      .set('Last-Event-ID', String(midSequence));

    const reconnectedFrames = z
      .array(runEventFrameSchema)
      .parse(parseSseEvents(reconnected.text));

    expect(reconnectedFrames.map((f) => f.eventType)).toEqual(replayTail);

    // Cross-tenant: another user's session sees 404 on both surfaces.
    const deniedRun = await request(http)
      .get(`/api/v1/runs/${run.id}`)
      .set('Cookie', cookieB);

    expect(deniedRun.status).toBe(404);

    const deniedEvents = await request(http)
      .get(`/api/v1/runs/${run.id}/events`)
      .set('Cookie', cookieB);

    expect(deniedEvents.status).toBe(404);
  });

  it('creates the first-message chat even when no provider credential is configured', async () => {
    models.credential = null;
    const newChatId = crypto.randomUUID();

    const res = await request(http)
      .post(`/api/v1/chats/${newChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: 'No key' }],
        },
      });

    expect(res.status).toBe(200);
    expect(models.client.turns).toHaveLength(1);

    const chat = await request(http)
      .get(`/api/v1/chats/${newChatId}`)
      .set('Cookie', cookieA);

    expect(chat.status).toBe(200);
  });

  // #86 — a client-supplied id is routing/idempotency only, never ownership. First writer wins;
  // a second tenant cannot create-or-hijack an id already claimed by another.
  it('does not let another tenant claim an already-owned chat id', async () => {
    models.client.responses = ['owned by B'];
    const sharedId = crypto.randomUUID();

    const bFirst = await request(http)
      .post(`/api/v1/chats/${sharedId}/messages`)
      .set('Cookie', cookieB)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: 'mine' }],
        },
      });

    expect(bFirst.status).toBe(200);

    const aSteal = await request(http)
      .post(`/api/v1/chats/${sharedId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: 'steal' }],
        },
      });

    expect(aSteal.status).toBe(404);

    // A cannot see it (no existence leak); B still owns it.
    const aGet = await request(http)
      .get(`/api/v1/chats/${sharedId}`)
      .set('Cookie', cookieA);

    expect(aGet.status).toBe(404);

    const bGet = await request(http)
      .get(`/api/v1/chats/${sharedId}`)
      .set('Cookie', cookieB);

    expect(bGet.status).toBe(200);
    expect(bGet.body).toMatchObject({ id: sharedId, ownerUserId: userBId });
  });
  it('renames an existing Chat as JSON without validating the Chat model or storing a message', async () => {
    const before = await listMessages(chatA);

    const response = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'not-a-chat-model',
        delivery: 'queue',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/rename Release plan' }],
        },
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.body).toEqual({
      type: 'command',
      command: 'rename',
      title: 'Release plan',
    });
    expect(models.client.turns).toHaveLength(0);
    await expect(listMessages(chatA)).resolves.toEqual(before);

    const stored = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    expect(stored.body).toHaveProperty('title', 'Release plan');
  });

  it('A command to a stored chat is the third exception', async () => {
    const projectId = crypto.randomUUID();

    const storedChatId = await tenantDb.runAs(userAId, async (tx) => {
      await tx.insert(projects).values({
        id: projectId,
        ownerUserId: userAId,
        name: 'Command project',
      });

      const repository = new ChatsRepository(tx);

      const chat = await repository.create({
        ownerUserId: userAId,
        title: 'Before command',
        workspaceRoot: '/srv/command-root',
        workspaceExecutorId: 'command-executor',
        workspaceGeneration: 1,
      });

      await repository.update(chat.id, userAId, { projectId });

      return chat.id;
    });

    const response = await request(http)
      .post(`/api/v1/chats/${storedChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'not-a-chat-model',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/rename Filed command' }],
        },
      });

    const stored = await tenantDb.runAs(userAId, (tx) =>
      new ChatsRepository(tx).findById(storedChatId, userAId),
    );

    expect(response.status).toBe(200);
    expect(stored).toMatchObject({
      title: 'Filed command',
      projectId,
      workspaceRoot: '/srv/command-root',
    });
  });

  it('rejects a rename title longer than 200 characters', async () => {
    const before = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    const response = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: `/rename ${'x'.repeat(201)}` }],
        },
      });

    expect(response.status).toBe(400);
    expect(models.client.turns).toHaveLength(0);

    const after = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    expect(chatTitleResponse.parse(after.body).title).toBe(
      chatTitleResponse.parse(before.body).title,
    );
  });

  it('regenerates a title from recent owner and assistant messages', async () => {
    const titleChatId = await createChat(userAId, 'Old title');
    await tenantDb.runAs(userAId, async (tx) => {
      const repository = new MessagesRepository(tx);
      await repository.create({
        id: crypto.randomUUID(),
        chatId: titleChatId,
        role: 'user',
        senderUserId: userAId,
        parts: [{ type: 'text', text: 'Plan the database migration' }],
      });
      await repository.create({
        id: crypto.randomUUID(),
        chatId: titleChatId,
        role: 'assistant',
        senderUserId: null,
        parts: [{ type: 'text', text: 'Start with a staging rehearsal.' }],
      });
    });

    models.client.titleResponse = 'Database migration';

    const response = await request(http)
      .post(`/api/v1/chats/${titleChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/rename' }],
        },
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      type: 'command',
      command: 'rename',
      title: 'Database migration',
    });
    expect(JSON.stringify(models.client.titleTurns)).toContain(
      'Plan the database migration',
    );
    expect(JSON.stringify(models.client.titleTurns)).toContain(
      'Start with a staging rehearsal.',
    );
    expect(models.client.turns).toHaveLength(0);

    const stored = await request(http)
      .get(`/api/v1/chats/${titleChatId}`)
      .set('Cookie', cookieA);

    expect(stored.body).toHaveProperty('title', 'Database migration');
  });

  it('treats a first-message command as ordinary Chat text', async () => {
    const newChatId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    models.client.responses = ['ordinary response'];

    const response = await request(http)
      .post(`/api/v1/chats/${newChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: '/rename First message' }],
        },
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(streamedText(response.text)).toBe('ordinary response');
    expect(models.client.turns).toHaveLength(1);

    const messages = await tenantDb.runAs(userAId, (tx) =>
      new MessagesRepository(tx).findByChatId(newChatId, userAId),
    );

    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: userMessageId,
          parts: expect.arrayContaining([
            expect.objectContaining({ text: '/rename First message' }),
          ]),
        }),
      ]),
    );
  });

  it('keeps an unknown slash-prefixed path as an ordinary message', async () => {
    models.client.responses = ['path response'];

    const response = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/etc/hosts is broken' }],
        },
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(streamedText(response.text)).toBe('path response');
    expect(models.client.turns).toHaveLength(1);
  });

  it('does not reveal another owner Chat through a command', async () => {
    const before = await listMessages(chatA);

    const beforeChat = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    for (const text of ['/rename Private title', '/rename']) {
      const response = await request(http)
        .post(`/api/v1/chats/${chatA}/messages`)
        .set('Cookie', cookieB)
        .send({
          selector: 'system:openai:gpt-5.4-mini',
          message: {
            id: crypto.randomUUID(),
            parts: [{ type: 'text', text }],
          },
        });

      expect(response.status).toBe(404);
    }

    expect(models.client.turns).toHaveLength(0);
    await expect(listMessages(chatA)).resolves.toEqual(before);

    const afterChat = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    expect(chatTitleResponse.parse(afterChat.body).title).toBe(
      chatTitleResponse.parse(beforeChat.body).title,
    );
  });

  it('rejects attachments on commands for an owned Chat', async () => {
    const before = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    const response = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [
            { type: 'text', text: '/rename Has attachment' },
            {
              type: 'file',
              mediaType: 'image/png',
              url: 'media://11111111-1111-4111-8111-111111111111',
            },
          ],
        },
      });

    expect(response.status).toBe(400);
    expect(models.client.turns).toHaveLength(0);

    const after = await request(http)
      .get(`/api/v1/chats/${chatA}`)
      .set('Cookie', cookieA);

    expect(chatTitleResponse.parse(after.body).title).toBe(
      chatTitleResponse.parse(before.body).title,
    );
  });
  it('refuses to rename an archived Chat before changing its title', async () => {
    const archivedChatId = await createChat(userAId, 'Archived title');
    await tenantDb.runAs(userAId, (tx) =>
      new ChatsRepository(tx).update(archivedChatId, userAId, {
        archived: true,
      }),
    );

    const response = await request(http)
      .post(`/api/v1/chats/${archivedChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/rename New title' }],
        },
      });

    expect(response.status).toBe(409);

    const stored = await request(http)
      .get(`/api/v1/chats/${archivedChatId}`)
      .set('Cookie', cookieA);

    expect(stored.body).toHaveProperty('title', 'Archived title');
    expect(models.client.titleTurns).toHaveLength(0);
  });

  it('rejects a bare rename on an archived Chat before title generation', async () => {
    const archivedChatId = await createChat(userAId, 'Archived title');
    await tenantDb.runAs(userAId, (tx) =>
      new ChatsRepository(tx).update(archivedChatId, userAId, {
        archived: true,
      }),
    );

    const response = await request(http)
      .post(`/api/v1/chats/${archivedChatId}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/rename' }],
        },
      });

    expect(response.status).toBe(409);
    expect(models.client.titleTurns).toHaveLength(0);

    const stored = await request(http)
      .get(`/api/v1/chats/${archivedChatId}`)
      .set('Cookie', cookieA);

    expect(stored.body).toHaveProperty('title', 'Archived title');
  });

  it('applies a rename with delivery while a Run remains live', async () => {
    const held = holdNextTurn();
    models.client.responses = ['held answer'];
    const userMessageId = crypto.randomUUID();

    const runResponse = request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: userMessageId,
          parts: [{ type: 'text', text: 'Hold this Run' }],
        },
      })
      .then((response) => response);

    await held.started;

    const rename = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'not-a-chat-model',
        delivery: 'steer',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text: '/rename While running' }],
        },
      });

    expect(rename.status).toBe(200);
    expect(rename.body).toEqual({
      type: 'command',
      command: 'rename',
      title: 'While running',
    });
    expect(models.client.turns).toHaveLength(1);

    const pending = await tenantDb.runAs(userAId, (tx) =>
      new ChatDeliveriesRepository(tx).listPending(chatA, userAId),
    );

    expect(pending).toEqual([]);
    releaseHeldTurn?.();
    const completed = await runResponse;
    expect(completed.status).toBe(200);
    expect(streamedText(completed.text)).toBe('held answer');
  });
  it.each([
    ['text with space before slash', ' /rename Foo'],
    ['unknown command name', '/summarize the chat'],
    ['longer command name', '/renamed files are missing'],
  ])('stores %s as ordinary message text', async (_label, text) => {
    models.client.responses = ['ordinary text response'];

    const response = await request(http)
      .post(`/api/v1/chats/${chatA}/messages`)
      .set('Cookie', cookieA)
      .send({
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: crypto.randomUUID(),
          parts: [{ type: 'text', text }],
        },
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(streamedText(response.text)).toBe('ordinary text response');
    expect(models.client.turns).toHaveLength(1);
  });
});
