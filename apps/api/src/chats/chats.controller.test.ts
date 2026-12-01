import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';
import { APICallError, streamText } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Writable } from 'node:stream';
import {
  ChatsController,
  type ChatsControllerService,
} from './chats.controller';
import { CHAT_MESSAGES_DEFAULT_LIMIT } from './dto/chats-query.dto';
import { type ContinueFollowUpRunDto } from './dto/follow-up-run.dto';
import type { ChatLoopService } from './chat-loop.service';
import type { FollowUpAdmissionService } from './follow-up-admission.service';
import type { ChatJobsService } from './chat-jobs.service';
import type { Chat, Message } from '../db/schema';
import type { Db, TenantRunner } from '../db/tenant-db.service';
import type { RunStreamResponder } from '../runs/run-stream-bridge';
import { asDouble } from '../testing/support';
import type { ChatCommandsService } from './commands/chat-commands.service';
import {
  ModelConfigurationError,
  ModelNotAvailableError,
  PermissionModeNotAvailableError,
} from '../models/models.service';

const chat: Chat = {
  id: '0b6f5499-dde4-43cf-89fe-037998a0fe64',
  ownerUserId: 'verified-user',
  title: 'Owned Chat',
  visibility: 'private',
  createdAt: new Date('2026-06-29T00:00:00.000Z'),
  updatedAt: new Date('2026-06-29T00:00:00.000Z'),
  archivedAt: null,
  projectId: null,
  skillCatalogBaseline: null,
  skillCatalogRebakedFrom: null,
  skillCatalogTold: null,
  workspaceRoot: null,
  workspaceExecutorId: null,
  workspaceGeneration: 0,
  workspacePin: null,
  artifactSeq: 0,
  workspaceTold: null,
  workspaceToldFrom: null,
  workspaceToldAvailable: null,
  workspaceDetachReason: null,
  modelSelection: null,
};

const chatMessages: Array<Message> = [
  {
    id: '65f0f6e8-d5ce-4791-a222-e7a0df638810',
    chatId: chat.id,
    seq: 1,
    absorbedThroughSeq: null,
    role: 'user',
    senderUserId: 'verified-user',
    parts: [{ type: 'text', text: 'Hello' }],
    attachments: [],
    usage: null,
    inReplyTo: null,
    createdAt: new Date('2026-06-29T00:01:00.000Z'),
    revisedAt: null,
  },
  {
    id: 'cc5ce18b-2f3a-4f6b-8c95-f9c6240a8f02',
    chatId: chat.id,
    seq: 2,
    absorbedThroughSeq: null,
    role: 'assistant',
    senderUserId: null,
    parts: [{ type: 'text', text: 'Hi' }],
    attachments: [],
    usage: { status: 'completed', finishReason: 'stop' },
    inReplyTo: '65f0f6e8-d5ce-4791-a222-e7a0df638810',
    createdAt: new Date('2026-06-29T00:01:01.000Z'),
    revisedAt: null,
  },
];

describe('ChatsController', () => {
  function makeWritableResponse() {
    const response = Object.assign(
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      }),
      {
        status: vi.fn(),
        setHeader: vi.fn(),
        headersSent: false,
      },
    );

    response.status.mockReturnValue(response);
    response.setHeader.mockReturnValue(response);

    return response;
  }

  function makeController(service?: Partial<ChatsControllerService>) {
    const chatsService = {
      listChatsWithLastMessage: vi
        .fn<ChatsControllerService['listChatsWithLastMessage']>()
        .mockResolvedValue([{ chat, lastMessage: chatMessages[1] }]),
      searchChats: vi.fn<ChatsControllerService['searchChats']>(),
      getChatById: vi
        .fn<ChatsControllerService['getChatById']>()
        .mockResolvedValue(chat),
      getChatMessages: vi
        .fn<ChatsControllerService['getChatMessages']>()
        .mockResolvedValue({ messages: chatMessages, latestRun: undefined }),
      updateChat: vi
        .fn<ChatsControllerService['updateChat']>()
        .mockResolvedValue(chat),
      deleteChat: vi.fn<ChatsControllerService['deleteChat']>(),
      forkChat: vi.fn<ChatsControllerService['forkChat']>(),
    } satisfies ChatsControllerService;

    Object.assign(chatsService, service);

    const chatLoopService = {
      createMessageStream: vi.fn<ChatLoopService['createMessageStream']>(),
      createDeliveryMessage: vi.fn<ChatLoopService['createDeliveryMessage']>(),
      finalizeAcceptedRun: vi.fn<ChatLoopService['finalizeAcceptedRun']>(),
    } satisfies Pick<
      ChatLoopService,
      'createMessageStream' | 'createDeliveryMessage' | 'finalizeAcceptedRun'
    >;

    const followUpAdmission = {
      admitFollowUpRun: vi.fn<FollowUpAdmissionService['admitFollowUpRun']>(),
    } satisfies Pick<FollowUpAdmissionService, 'admitFollowUpRun'>;

    const chatJobs = {
      runningCounts: vi
        .fn<ChatJobsService['runningCounts']>()
        .mockResolvedValue(new Map([[chat.id, 2]])),
    } satisfies Pick<ChatJobsService, 'runningCounts'>;

    const tx: Db = drizzle.mock();

    const runAs: TenantRunner['runAs'] = async <T>(
      _userId: string,
      callback: (scoped: Db) => Promise<T>,
    ) => callback(tx);

    const tenantDb: TenantRunner = { runAs };
    const runAsSpy = vi.spyOn(tenantDb, 'runAs');

    const bridge = {
      createUiMessageStreamResponse:
        vi.fn<RunStreamResponder['createUiMessageStreamResponse']>(),
    } satisfies RunStreamResponder;

    const executeCommand = vi.fn<ChatCommandsService['execute']>();
    const commands = asDouble<ChatCommandsService>({ execute: executeCommand });

    return {
      controller: new ChatsController(
        chatsService,
        chatLoopService,
        tenantDb,
        bridge,
        followUpAdmission,
        chatJobs,
        commands,
      ),
      chatsService,
      chatLoopService,
      followUpAdmission,
      runAsSpy,
      bridge,
      executeCommand,
      commands,
    };
  }

  it('lists chats for the verified user, not a client-supplied owner id', async () => {
    const { controller, chatsService } = makeController();

    await controller.getChats('verified-user', {});

    expect(chatsService.listChatsWithLastMessage).toHaveBeenCalledWith(
      'verified-user',
      { projectId: undefined },
    );
  });

  it('reports the running jobs of each chat on its list item', async () => {
    const { controller } = makeController();

    const [item] = await controller.getChats('verified-user', {});

    expect(item.runningJobs).toBe(2);
  });

  it('maps the latest message to a text-only excerpt on list items', async () => {
    const { controller } = makeController();

    const result = await controller.getChats('verified-user', {});

    expect(result).toEqual([
      expect.objectContaining({
        id: chat.id,
        lastMessage: 'Hi',
      }),
    ]);
  });
  it('returns the canonical Workspace root for an owner-bound Chat', async () => {
    const workspaceRoot = '/srv/workspaces/owner-chat';

    const { controller } = makeController({
      getChatById: vi.fn().mockResolvedValue({ ...chat, workspaceRoot }),
    });

    await expect(
      controller.getChatById('verified-user', chat.id),
    ).resolves.toEqual(expect.objectContaining({ workspaceRoot }));
  });

  it('returns null for an owner Chat without a Workspace binding', async () => {
    const { controller } = makeController();

    await expect(
      controller.getChatById('verified-user', chat.id),
    ).resolves.toEqual(expect.objectContaining({ workspaceRoot: null }));
  });

  it('reports the stored model selection without its internal revision', async () => {
    const { controller } = makeController({
      getChatById: vi.fn().mockResolvedValue({
        ...chat,
        modelSelection: {
          revision: 4,
          selector: '@reasoning',
          effort: 'high',
        },
      }),
    });

    const response = await controller.getChatById('verified-user', chat.id);

    expect(response.modelSelection).toEqual({
      selector: '@reasoning',
      effort: 'high',
    });
    expect(response.modelSelection).not.toHaveProperty('revision');
  });

  it('reports a null model selection for a Chat that stored none', async () => {
    const { controller } = makeController();

    await expect(
      controller.getChatById('verified-user', chat.id),
    ).resolves.toEqual(expect.objectContaining({ modelSelection: null }));
  });

  it('returns lastMessage null for a chat without messages', async () => {
    const { controller } = makeController({
      listChatsWithLastMessage: vi
        .fn()
        .mockResolvedValue([{ chat, lastMessage: undefined }]),
    });

    const result = await controller.getChats('verified-user', {});

    expect(result[0].lastMessage).toBeNull();
  });

  it('omits non-text parts from the excerpt and truncates long text', async () => {
    const longText = 'word '.repeat(60).trim();

    const toolMessage: Message = {
      ...chatMessages[1],
      parts: [
        { type: 'tool-call', toolName: 'search_web' },
        { type: 'text', text: longText },
      ],
    };

    const { controller } = makeController({
      listChatsWithLastMessage: vi
        .fn()
        .mockResolvedValue([{ chat, lastMessage: toolMessage }]),
    });

    const [item] = await controller.getChats('verified-user', {});

    expect(item.lastMessage?.length).toBeLessThanOrEqual(160);
    expect(item.lastMessage?.endsWith('…')).toBe(true);
    expect(item.lastMessage).not.toContain('tool-call');
  });

  it('returns 404 when the verified user cannot read chat messages', async () => {
    const { controller } = makeController({
      getChatMessages: vi.fn().mockResolvedValue(undefined),
    });

    await expect(
      controller.getChatMessages('verified-user', chat.id, { limit: 100 }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns an empty message list for an owned chat with no messages', async () => {
    const { controller } = makeController({
      getChatMessages: vi.fn().mockResolvedValue({
        messages: [],
        latestRun: undefined,
      }),
    });

    await expect(
      controller.getChatMessages('verified-user', chat.id, { limit: 100 }),
    ).resolves.toEqual({ messages: [], latestRun: null });
  });

  it('passes message history pagination options to the service', async () => {
    const { controller, chatsService } = makeController();

    await controller.getChatMessages('verified-user', chat.id, {
      limit: 25,
      beforeSeq: 42,
    });

    expect(chatsService.getChatMessages).toHaveBeenCalledWith(
      chat.id,
      'verified-user',
      { limit: 25, beforeSeq: 42, targetSeq: undefined },
    );
  });

  it('passes a target-ended history request to the service', async () => {
    const { controller, chatsService } = makeController();

    await controller.getChatMessages('verified-user', chat.id, {
      limit: 25,
      targetSeq: 42,
    });

    expect(chatsService.getChatMessages).toHaveBeenCalledWith(
      chat.id,
      'verified-user',
      { limit: 25, beforeSeq: undefined, targetSeq: 42 },
    );
  });

  it('patches a chat scoped to the verified user only', async () => {
    const { controller, chatsService } = makeController();

    const input = {
      title: 'Renamed',
      ownerUserId: 'attacker',
    };

    await controller.updateChat('verified-user', chat.id, input);

    expect(chatsService.updateChat).toHaveBeenCalledWith(
      chat.id,
      'verified-user',
      { title: 'Renamed', ownerUserId: 'attacker' },
    );
  });

  it('passes the owner Workspace pin compare-and-set body unchanged', async () => {
    const { controller, chatsService } = makeController({
      updateChat: vi.fn().mockResolvedValue({
        ...chat,
        workspaceRoot: 'machine://devbox/srv/app',
        workspaceExecutorId: 'devbox',
        workspaceGeneration: 4,
        workspacePin: {
          kind: 'active',
          root: 'machine://devbox/srv/app',
          executorId: 'devbox',
          generation: 4,
        },
      }),
    });

    const response = await controller.updateChat('verified-user', chat.id, {
      workspacePin: { generation: 4, pinned: true },
    });

    expect(chatsService.updateChat).toHaveBeenCalledWith(
      chat.id,
      'verified-user',
      { workspacePin: { generation: 4, pinned: true } },
    );
    expect(response.workspacePin).toEqual({
      kind: 'active',
      root: 'machine://devbox/srv/app',
      executorId: 'devbox',
      generation: 4,
    });
  });

  it('deletes a chat scoped to the verified user only', async () => {
    const { controller, chatsService } = makeController({
      deleteChat: vi.fn().mockResolvedValue(true),
    });

    await controller.deleteChat('verified-user', chat.id);

    expect(chatsService.deleteChat).toHaveBeenCalledWith(
      'verified-user',
      chat.id,
    );
  });

  it('404s deleting a chat that is absent or not owned', async () => {
    const { controller } = makeController({
      deleteChat: vi.fn().mockResolvedValue(false),
    });

    await expect(
      controller.deleteChat('verified-user', chat.id),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('forks a chat scoped to the verified user only', async () => {
    const forked: Chat = { ...chat, id: 'forked-chat-id' };

    const { controller, chatsService } = makeController({
      forkChat: vi.fn().mockResolvedValue(forked),
    });

    const fromMessageId = chatMessages[0].id;

    const result = await controller.forkChat('verified-user', chat.id, {
      fromMessageId,
    });

    expect(chatsService.forkChat).toHaveBeenCalledWith(
      chat.id,
      'verified-user',
      fromMessageId,
    );
    expect(result.id).toBe('forked-chat-id');
  });

  it('forks the whole chat when fromMessageId is absent (clone)', async () => {
    const forked: Chat = { ...chat, id: 'cloned-chat-id' };

    const { controller, chatsService } = makeController({
      forkChat: vi.fn().mockResolvedValue(forked),
    });

    const result = await controller.forkChat('verified-user', chat.id, {});

    expect(chatsService.forkChat).toHaveBeenCalledWith(
      chat.id,
      'verified-user',
      undefined,
    );
    expect(result.id).toBe('cloned-chat-id');
  });

  it('returns rename commands as a response instead of starting a Run', async () => {
    const { controller, executeCommand, chatLoopService } = makeController();

    const response = Object.assign(makeWritableResponse(), {
      json: vi.fn(),
    });

    executeCommand.mockResolvedValue({
      type: 'command',
      command: 'rename',
      title: 'New title',
    });

    await controller.createMessage(
      'verified-user',
      chat.id,
      {
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: '33333333-3333-3333-3333-333333333333',
          parts: [{ type: 'text', text: '/rename New title' }],
        },
      },
      response,
    );

    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({
      type: 'command',
      command: 'rename',
      title: 'New title',
    });
    expect(chatLoopService.createMessageStream).not.toHaveBeenCalled();
  });

  it('continues normal message handling when the command target is unavailable', async () => {
    const { controller, executeCommand, chatLoopService } = makeController();
    const messageError = new Error('chat loop reached');
    executeCommand.mockResolvedValue(undefined);
    chatLoopService.createMessageStream.mockRejectedValue(messageError);

    const response = Object.assign(makeWritableResponse(), {
      json: vi.fn(),
    });

    await expect(
      controller.createMessage(
        'verified-user',
        chat.id,
        {
          selector: 'system:openai:gpt-5.4-mini',
          message: {
            id: '33333333-3333-3333-3333-333333333333',
            parts: [{ type: 'text', text: '/rename New title' }],
          },
        },
        response,
      ),
    ).rejects.toBe(messageError);

    expect(chatLoopService.createMessageStream).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'verified-user',
        message: {
          id: '33333333-3333-3333-3333-333333333333',
          parts: [{ type: 'text', text: '/rename New title' }],
        },
      }),
    );
    expect(response.json).not.toHaveBeenCalled();
  });

  it('streams messages with userId from the verified session only', async () => {
    const { controller, chatLoopService } = makeController();

    const streamResult = streamText({
      model: new MockLanguageModelV3({
        provider: 'test',
        modelId: 'test',
        doStream: {
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(stream) {
              stream.enqueue({ type: 'stream-start', warnings: [] });
              stream.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage: {
                  inputTokens: {
                    total: 0,
                    noCache: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 0, text: 0, reasoning: 0 },
                },
              });
              stream.close();
            },
          }),
          response: {},
        },
      }),
      messages: [{ role: 'user', content: 'Hello' }],
    });

    chatLoopService.createMessageStream.mockResolvedValue(streamResult);

    const userMessageId = '33333333-3333-3333-3333-333333333333';

    const input = {
      selector: 'system:openai:gpt-5.4-mini',
      permissionMode: 'bypass' as const,
      userId: 'attacker',
      message: {
        id: userMessageId,
        parts: [{ type: 'text' as const, text: 'Hello' }],
      },
    };

    await controller.createMessage(
      'verified-user',
      chat.id,
      input,
      makeWritableResponse(),
    );

    expect(chatLoopService.createMessageStream).toHaveBeenCalledTimes(1);
    const [call] = chatLoopService.createMessageStream.mock.calls[0];
    expect(call).toMatchObject({
      chatId: chat.id,
      userId: 'verified-user',
      selector: 'system:openai:gpt-5.4-mini',
      permissionMode: 'bypass' as const,
      message: {
        id: userMessageId,
        parts: [{ type: 'text', text: 'Hello' }],
      },
    });
    expect(call.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('does not forward an omitted permission mode to the chat loop', async () => {
    const { controller, chatLoopService } = makeController();

    const streamResult = streamText({
      model: new MockLanguageModelV3({
        provider: 'test',
        modelId: 'test',
        doStream: {
          stream: new ReadableStream<LanguageModelV3StreamPart>({
            start(stream) {
              stream.enqueue({ type: 'stream-start', warnings: [] });
              stream.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: undefined },
                usage: {
                  inputTokens: {
                    total: 0,
                    noCache: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 0, text: 0, reasoning: 0 },
                },
              });
              stream.close();
            },
          }),
          response: {},
        },
      }),
      messages: [{ role: 'user', content: 'Hello' }],
    });

    chatLoopService.createMessageStream.mockResolvedValue(streamResult);

    await controller.createMessage(
      'verified-user',
      chat.id,
      {
        selector: 'system:openai:gpt-5.4-mini',
        message: {
          id: '44444444-4444-4444-4444-444444444444',
          parts: [{ type: 'text' as const, text: 'Hello' }],
        },
      },
      makeWritableResponse(),
    );

    expect(chatLoopService.createMessageStream).toHaveBeenCalledTimes(1);
    const [call] = chatLoopService.createMessageStream.mock.calls[0];
    expect(call).not.toHaveProperty('permissionMode');
  });

  it('does not forward an omitted selector to the chat loop', async () => {
    const { controller, chatLoopService } = makeController();

    chatLoopService.createMessageStream.mockResolvedValue({
      toUIMessageStreamResponse: () => new Response(null),
    });

    await controller.createMessage(
      'verified-user',
      chat.id,
      {
        message: {
          id: '55555555-5555-4555-8555-555555555555',
          parts: [{ type: 'text' as const, text: 'Hello' }],
        },
      },
      makeWritableResponse(),
    );

    expect(chatLoopService.createMessageStream).toHaveBeenCalledTimes(1);
    const [call] = chatLoopService.createMessageStream.mock.calls[0];
    expect(call).not.toHaveProperty('selector');
  });

  it('maps unavailable model errors to the standard 422 body', async () => {
    const { controller, chatLoopService } = makeController();
    chatLoopService.createMessageStream.mockRejectedValue(
      new ModelNotAvailableError('missing-model'),
    );

    await expect(
      controller.createMessage(
        'verified-user',
        chat.id,
        {
          selector: 'missing-model',
          message: {
            id: '0910fd41-1f2f-49de-b1c2-00ff4b3c7c60',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        },
        makeWritableResponse(),
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: {
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: "Model 'missing-model' is not available.",
        code: 'model_not_available',
      },
    });
  });

  it('maps unavailable permission modes to the standard 422 body', async () => {
    const { controller, chatLoopService } = makeController();
    chatLoopService.createMessageStream.mockRejectedValue(
      new PermissionModeNotAvailableError('bypass'),
    );

    await expect(
      controller.createMessage(
        'verified-user',
        chat.id,
        {
          selector: 'system:openai:gpt-5.4-mini',
          permissionMode: 'bypass' as const,
          message: {
            id: '1910fd41-1f2f-49de-b1c2-00ff4b3c7c61',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        },
        makeWritableResponse(),
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: {
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: "Permission mode 'bypass' is not available.",
        code: 'permission_mode_not_available',
      },
    });
  });

  it('maps model configuration errors to the standard 503 body', async () => {
    const { controller, chatLoopService } = makeController();
    chatLoopService.createMessageStream.mockRejectedValue(
      new ModelConfigurationError('defaults.selector is required.'),
    );

    await expect(
      controller.createMessage(
        'verified-user',
        chat.id,
        {
          selector: 'system:openai:gpt-5.4-mini',
          message: {
            id: '1910fd41-1f2f-49de-b1c2-00ff4b3c7c60',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        },
        makeWritableResponse(),
      ),
    ).rejects.toMatchObject({
      status: 503,
      response: {
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'defaults.selector is required.',
        code: 'model_configuration_invalid',
      },
    });
  });

  it('resume: 204 with no active run — scoped to the verified user (RLS path)', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: undefined, afterSequence: 0 });
    const response = makeWritableResponse();
    const end = vi.spyOn(response, 'end');

    await controller.resumeChatStream(
      'verified-user',
      '3f9b2ab7-8ba1-4f34-9a4e-0f6e3f6a2b10',
      response,
    );

    // Tenant scoping comes from the session-derived userId, never the client.
    expect(runAsSpy).toHaveBeenCalledWith(
      'verified-user',
      expect.any(Function),
    );
    expect(response.status).toHaveBeenCalledWith(204);
    expect(end).toHaveBeenCalled();
    expect(bridge.createUiMessageStreamResponse).not.toHaveBeenCalled();
  });

  it('resume: a client already gone at registration never reaches the bridge', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    // Even with an active run, a response whose socket died before the
    // handler ran must exit after the (single) lookup without a write.
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    const response = makeWritableResponse();
    const end = vi.spyOn(response, 'end');
    response.destroy();

    await controller.resumeChatStream(
      'verified-user',
      '3f9b2ab7-8ba1-4f34-9a4e-0f6e3f6a2b10',
      response,
    );

    expect(bridge.createUiMessageStreamResponse).not.toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('resume: bridges the active run for the verified user', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 7 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response(null, { status: 200 }),
    );
    const response = makeWritableResponse();

    await controller.resumeChatStream(
      'verified-user',
      '3f9b2ab7-8ba1-4f34-9a4e-0f6e3f6a2b10',
      response,
    );

    expect(bridge.createUiMessageStreamResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-1',
        userId: 'verified-user',
        afterSequence: 7,
      }),
    );
  });

  it('returns 404 when the verified user does not own the chat', async () => {
    const { controller } = makeController({
      getChatById: vi.fn().mockResolvedValue(undefined),
    });

    await expect(
      controller.getChatById('verified-user', chat.id),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ChatsController response plumbing', () => {
  function makeWritableResponse() {
    const chunks: Array<string> = [];

    const response = Object.assign(
      new Writable({
        write(chunk: Buffer | string, _encoding, callback) {
          chunks.push(String(chunk));
          callback();
        },
      }),
      {
        status: vi.fn(),
        setHeader: vi.fn(),
        headersSent: false,
      },
    );

    response.status.mockReturnValue(response);
    response.setHeader.mockReturnValue(response);

    return Object.assign(response, { chunks });
  }

  function makeController() {
    const chatsService = {
      listChatsWithLastMessage: vi
        .fn<ChatsControllerService['listChatsWithLastMessage']>()
        .mockResolvedValue([]),
      searchChats: vi.fn<ChatsControllerService['searchChats']>(),
      getChatById: vi
        .fn<ChatsControllerService['getChatById']>()
        .mockResolvedValue(undefined),
      getChatMessages: vi
        .fn<ChatsControllerService['getChatMessages']>()
        .mockResolvedValue(undefined),
      updateChat: vi
        .fn<ChatsControllerService['updateChat']>()
        .mockResolvedValue(undefined),
      deleteChat: vi
        .fn<ChatsControllerService['deleteChat']>()
        .mockResolvedValue(false),
      forkChat: vi.fn<ChatsControllerService['forkChat']>(),
    } satisfies ChatsControllerService;

    const chatLoopService = {
      createMessageStream: vi.fn<ChatLoopService['createMessageStream']>(),
      createDeliveryMessage: vi.fn<ChatLoopService['createDeliveryMessage']>(),
      finalizeAcceptedRun: vi.fn<ChatLoopService['finalizeAcceptedRun']>(),
    } satisfies Pick<
      ChatLoopService,
      'createMessageStream' | 'createDeliveryMessage' | 'finalizeAcceptedRun'
    >;

    const followUpAdmission = {
      admitFollowUpRun: vi.fn<FollowUpAdmissionService['admitFollowUpRun']>(),
    } satisfies Pick<FollowUpAdmissionService, 'admitFollowUpRun'>;

    const chatJobs = {
      runningCounts: vi
        .fn<ChatJobsService['runningCounts']>()
        .mockResolvedValue(new Map([[chat.id, 2]])),
    } satisfies Pick<ChatJobsService, 'runningCounts'>;

    const tx: Db = drizzle.mock();

    const tenantDb: TenantRunner = {
      runAs: async <T>(_userId: string, callback: (scoped: Db) => Promise<T>) =>
        callback(tx),
    };

    const runAsSpy = vi.spyOn(tenantDb, 'runAs');

    const bridge = {
      createUiMessageStreamResponse:
        vi.fn<RunStreamResponder['createUiMessageStreamResponse']>(),
    } satisfies RunStreamResponder;

    const commands = asDouble<ChatCommandsService>({ execute: vi.fn() });

    return {
      controller: new ChatsController(
        chatsService,
        chatLoopService,
        tenantDb,
        bridge,
        followUpAdmission,
        chatJobs,
        commands,
      ),
      chatsService,
      chatLoopService,
      followUpAdmission,
      runAsSpy,
      bridge,
    };
  }

  const chatId = '3f9b2ab7-8ba1-4f34-9a4e-0f6e3f6a2b10';
  it('answers a follow-up request with no body as an empty request', async () => {
    const { controller, followUpAdmission } = makeController();
    followUpAdmission.admitFollowUpRun.mockRejectedValue(
      new BadRequestException('action must be continue'),
    );

    // The body a request without one delivers: the declared class cannot
    // express it, and an optional field carries its real type.
    const missingBody = asDouble<{ body?: ContinueFollowUpRunDto }>({}).body;

    await expect(
      controller.createFollowUpRun(
        'user',
        chatId,
        '9b2f1c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d',
        // SAFETY: a bodyless request delivers no body; the handler's class type
        // is what the validation pipeline names it, not what arrives.
        // eslint-disable-next-line typescript/no-unsafe-type-assertion
        missingBody as ContinueFollowUpRunDto,
        makeWritableResponse(),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    // No body is not "no request": the action check refuses it as a 400, where
    // reading a field off `undefined` would be a 500.
    expect(followUpAdmission.admitFollowUpRun).toHaveBeenCalledWith(
      expect.objectContaining({ request: {} }),
    );
  });

  it('releases the request listener even when the stream write throws', async () => {
    const { controller, chatLoopService } = makeController();
    chatLoopService.createMessageStream.mockRejectedValue(
      new Error('validation blew up'),
    );
    const response = makeWritableResponse();
    const off = vi.spyOn(response, 'off');

    await expect(
      controller.createMessage(
        'user',
        chatId,
        { selector: 'm', message: { id: 'x', parts: [] } },
        response,
      ),
    ).rejects.toThrow('validation blew up');

    // The abort listener is removed in `finally`, so a later close cannot
    // abort a signal nobody owns.
    expect(off).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('answers a client error frame and logs the model failure', async () => {
    const { controller, chatLoopService } = makeController();

    const logger = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const errors: Array<(error: unknown) => string> = [];
    chatLoopService.createMessageStream.mockResolvedValue({
      toUIMessageStreamResponse: (given) => {
        if (given?.onError !== undefined) errors.push(given.onError);

        return new Response(null);
      },
    });
    const response = makeWritableResponse();

    await controller.createMessage(
      'user',
      chatId,
      { selector: 'm', message: { id: 'x', parts: [] } },
      response,
    );

    expect(errors[0]?.(new Error('provider failed'))).toBe(
      'An error occurred.',
    );
    expect(logger).toHaveBeenCalledWith(
      'Model stream failed',
      expect.any(String),
    );
  });

  it('names the chat in every owner-scoped 404', async () => {
    const { controller } = makeController();

    await expect(controller.getChatById('u', chatId)).rejects.toThrow(
      `Chat ${chatId} not found`,
    );
    await expect(
      controller.getChatMessages('u', chatId, {
        limit: CHAT_MESSAGES_DEFAULT_LIMIT,
      }),
    ).rejects.toThrow(`Chat ${chatId} not found`);
    await expect(
      controller.updateChat('u', chatId, { title: 'x' }),
    ).rejects.toThrow(`Chat ${chatId} not found`);
    await expect(controller.deleteChat('u', chatId)).rejects.toThrow(
      `Chat ${chatId} not found`,
    );
  });

  it('forwards every list filter to the service verbatim', async () => {
    const { controller, chatsService } = makeController();

    await controller.getChats('u', {
      projectId: 'p-1',
      archived: 'only',
      pinned: 'exclude',
    });

    expect(chatsService.listChatsWithLastMessage).toHaveBeenCalledWith('u', {
      projectId: 'p-1',
      archived: 'only',
      pinned: 'exclude',
    });
  });

  it('forwards history pagination verbatim', async () => {
    const { controller, chatsService } = makeController();
    chatsService.getChatMessages.mockResolvedValue({
      messages: [],
      latestRun: undefined,
    });

    await controller.getChatMessages('u', chatId, {
      limit: 25,
      beforeSeq: 7,
      targetSeq: 3,
    });

    expect(chatsService.getChatMessages).toHaveBeenCalledWith(chatId, 'u', {
      limit: 25,
      beforeSeq: 7,
      targetSeq: 3,
    });
  });

  it('copies the bridged status and every header onto the Express response', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response('replayed', {
        status: 201,
        headers: {
          'content-type': 'text/event-stream',
          'x-vendor': 'llame',
        },
      }),
    );
    const response = makeWritableResponse();

    await controller.resumeChatStream('u', chatId, response);

    expect(response.status).toHaveBeenCalledWith(201);
    expect(response.setHeader).toHaveBeenCalledWith(
      'content-type',
      'text/event-stream',
    );
    expect(response.setHeader).toHaveBeenCalledWith('x-vendor', 'llame');
    expect(response.chunks.join('')).toBe('replayed');
  });

  it('ends the response without piping when the bridged response has no body', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response(null, { status: 204 }),
    );
    const response = makeWritableResponse();
    const end = vi.spyOn(response, 'end');

    await controller.resumeChatStream('u', chatId, response);

    expect(response.status).toHaveBeenCalledWith(204);
    expect(end).toHaveBeenCalled();
    expect(response.chunks).toEqual([]);
  });

  it('keeps replayed provider metadata out of the owner-visible error and the log when the model request fails', async () => {
    const { controller, chatLoopService } = makeController();

    const errorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});

    // Production shape: the SDK's APICallError carries the request body it
    // sent — including any replayed reasoning item and its encrypted content —
    // on `requestBodyValues`, while `message`/`stack` hold the response side.
    const providerError = new APICallError({
      message: 'invalid request',
      url: 'https://provider.example.test/v1/responses',
      requestBodyValues: {
        input: [
          {
            type: 'reasoning',
            id: 'PRIVATE_ITEM_ID',
            encrypted_content: 'PRIVATE_ENCRYPTED_CONTENT',
          },
        ],
      },
      statusCode: 400,
      isRetryable: false,
    });

    const streamResult = streamText({
      model: new MockLanguageModelV3({
        provider: 'test',
        modelId: 'test',
        doStream: () => Promise.reject(providerError),
      }),
      messages: [{ role: 'user', content: 'Hello' }],
    });

    chatLoopService.createMessageStream.mockResolvedValue(streamResult);

    const response = makeWritableResponse();

    try {
      await controller.createMessage(
        'u',
        chatId,
        {
          selector: 'system:openai:gpt-5.4-mini',
          message: {
            id: '0910fd41-1f2f-49de-b1c2-00ff4b3c7c60',
            parts: [{ type: 'text' as const, text: 'Hello' }],
          },
        },
        response,
      );

      const body = response.chunks.join('');
      expect(body).toContain('An error occurred.');
      expect(body).not.toMatch(
        /PRIVATE_ITEM_ID|PRIVATE_ENCRYPTED_CONTENT|encrypted_content/,
      );
      expect(JSON.stringify(errorSpy.mock.calls)).not.toMatch(
        /PRIVATE_ITEM_ID|PRIVATE_ENCRYPTED_CONTENT/,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('destroys the connection instead of rethrowing when the stream fails after headers', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response(
        new ReadableStream({
          start(stream) {
            stream.error(new Error('upstream died'));
          },
        }),
        { status: 200 },
      ),
    );
    const response = makeWritableResponse();
    // A finished writable never arms the disconnect abort, so the failure is
    // classified by headersSent alone.
    Object.defineProperty(response, 'writableEnded', {
      value: true,
      configurable: true,
    });
    response.headersSent = true;

    await expect(
      controller.resumeChatStream('u', chatId, response),
    ).resolves.toBeUndefined();
    expect(response.destroyed).toBe(true);
  });

  it('rethrows a stream failure that happened before any header was flushed', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response(
        new ReadableStream({
          start(stream) {
            stream.error(new Error('upstream died'));
          },
        }),
        { status: 200 },
      ),
    );
    const response = makeWritableResponse();
    Object.defineProperty(response, 'writableEnded', {
      value: true,
      configurable: true,
    });

    await expect(
      controller.resumeChatStream('u', chatId, response),
    ).rejects.toThrow('upstream died');
  });

  it('swallows a stream failure that is really the client having disconnected', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response(
        new ReadableStream({
          start(stream) {
            stream.error(new Error('client went away'));
          },
        }),
        { status: 200 },
      ),
    );
    // Headers were never flushed, so only the abort tells this apart from a
    // genuine pre-header failure — which must still reach the exception filter.
    const response = makeWritableResponse();

    await expect(
      controller.resumeChatStream('u', chatId, response),
    ).resolves.toBeUndefined();
  });

  it('removes its close listener once the handler returns', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    bridge.createUiMessageStreamResponse.mockReturnValue(
      new Response(null, { status: 200 }),
    );
    const response = makeWritableResponse();

    await controller.resumeChatStream('u', chatId, response);

    expect(response.listenerCount('close')).toBe(0);
  });

  it('aborts the bridged stream when the client disconnects mid-stream', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    let captured: AbortSignal | undefined;
    bridge.createUiMessageStreamResponse.mockImplementation((input) => {
      captured = input.abortSignal;

      return new Response(null, { status: 200 });
    });
    const response = makeWritableResponse();

    await controller.resumeChatStream('u', chatId, response);
    expect(captured?.aborted).toBe(false);

    // The listener is detached on return, so a fresh handler proves the wiring.
    const live = makeWritableResponse();
    let liveSignal: AbortSignal | undefined;
    bridge.createUiMessageStreamResponse.mockImplementation((input) => {
      liveSignal = input.abortSignal;
      live.emit('close');

      return new Response(null, { status: 200 });
    });
    await controller.resumeChatStream('u', chatId, live);

    expect(liveSignal?.aborted).toBe(true);
  });

  it('does not abort when the response closed only because it finished writing', async () => {
    const { controller, runAsSpy, bridge } = makeController();
    runAsSpy.mockResolvedValue({ run: { id: 'run-1' }, afterSequence: 0 });
    const response = makeWritableResponse();
    Object.defineProperty(response, 'writableEnded', {
      value: true,
      configurable: true,
    });
    let captured: AbortSignal | undefined;
    bridge.createUiMessageStreamResponse.mockImplementation((input) => {
      captured = input.abortSignal;
      response.emit('close');

      return new Response(null, { status: 200 });
    });

    await controller.resumeChatStream('u', chatId, response);

    expect(captured?.aborted).toBe(false);
  });
});
