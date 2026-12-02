import { workspacePinNotice } from './context-item-producers';
import { toSharedChatResponse } from './dto/chats.dto';
import { workspacePinDenied } from '../tools/workspace-pin';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { drizzle } from 'drizzle-orm/postgres-js';

import type { Chat, ChatJob, Message, Run } from '../db/schema';
import { TenantDbService, type Db } from '../db/tenant-db.service';
import { noopEmbedDispatch } from '../search/search-embed-dispatch.stub';
import { noopQueryEmbedder } from '../search/chat-search-query-embedder.stub';
import { noopReindexDispatch } from '../search/search-reindex-dispatch.stub';
import type { ChatModelSelection } from '../models/model-selection';
import { WorkspaceBindingRepository } from './workspace-binding.repository';
import { RunsRepository } from '../runs/runs-repository';
import { ChatsRepository, MessagesRepository } from './chats-repository';
import { ChatsService } from './chats.service';
import { ChatJobsRepository } from '../jobs/chat-jobs.repository';
import { type MachineConnector } from '../machines/machine-connector.service';
import { localMachineConnector } from '../testing/local-machine';

describe('ChatsService.searchChats', () => {
  it('maps internal ranked candidates to the public web result shape', async () => {
    const db: Db = drizzle.mock();

    const tenantDb = new TenantDbService({
      transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
    });

    vi.spyOn(tenantDb, 'runAs').mockImplementation(
      async <T>(_userId: string, callback: (tx: Db) => Promise<T>) =>
        callback(db),
    );

    const internalRows = [
      {
        id: 'chat-1',
        title: 'A chat',
        snippet: 'A matching excerpt',
        updatedAt: new Date('2026-08-27T00:00:00Z'),
        bestDocumentId: 'document-1',
      },
    ];

    vi.spyOn(ChatsRepository.prototype, 'searchByOwner').mockResolvedValue(
      internalRows,
    );

    const service = new ChatsService(
      tenantDb,
      noopReindexDispatch(),
      noopEmbedDispatch(),
      noopQueryEmbedder(),
    );

    await expect(service.searchChats('user-1', 'matching', 5)).resolves.toEqual(
      [
        {
          id: 'chat-1',
          title: 'A chat',
          snippet: 'A matching excerpt',
          updatedAt: new Date('2026-08-27T00:00:00Z'),
        },
      ],
    );
  });
});

describe('ChatsService.getChatMessages targetSeq', () => {
  const ownerUserId = 'owner-1';

  const chat: Chat = {
    workspacePin: null,
    id: 'chat-1',
    ownerUserId,
    title: 'Target chat',
    visibility: 'private',
    createdAt: new Date('2026-08-28T00:00:00.000Z'),
    updatedAt: new Date('2026-08-28T00:00:00.000Z'),
    archivedAt: null,
    projectId: null,
    skillCatalogBaseline: null,
    skillCatalogRebakedFrom: null,
    skillCatalogTold: null,
    workspaceRoot: null,
    workspaceExecutorId: null,
    workspaceGeneration: 0,
    artifactSeq: 0,
    workspaceTold: null,
    workspaceToldFrom: null,
    workspaceToldAvailable: null,
    workspaceDetachReason: null,
    modelSelection: null,
  };

  function message(seq: number, overrides: Partial<Message> = {}): Message {
    return {
      id: `message-${seq}`,
      chatId: chat.id,
      seq,
      role: 'user',
      senderUserId: ownerUserId,
      parts: [{ type: 'text', text: `message ${seq}` }],
      attachments: [],
      usage: null,
      absorbedThroughSeq: null,
      inReplyTo: null,
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      revisedAt: null,
      ...overrides,
    };
  }

  function checkpoint(seq: number, boundary: number): Message {
    return message(seq, {
      id: `checkpoint-${boundary}`,
      role: 'checkpoint',
      senderUserId: null,
      parts: [
        {
          type: 'data-context',
          data: { text: `checkpoint ${boundary}` },
        },
      ],
      absorbedThroughSeq: boundary,
    });
  }

  function makeService(db: Db): ChatsService {
    const tenantDb = new TenantDbService({
      transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
    });

    vi.spyOn(tenantDb, 'runAs').mockImplementation(
      async <T>(_userId: string, callback: (tx: Db) => Promise<T>) =>
        callback(db),
    );
    vi.spyOn(RunsRepository.prototype, 'findLatestByChatId').mockResolvedValue(
      undefined,
    );

    return new ChatsService(
      tenantDb,
      noopReindexDispatch(),
      noopEmbedDispatch(),
      noopQueryEmbedder(),
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses one target-bounded history query and returns a chronological window ending at the target', async () => {
    const db: Db = drizzle.mock();

    const findById = vi
      .spyOn(ChatsRepository.prototype, 'findById')
      .mockResolvedValue(chat);

    const findByChatId = vi
      .spyOn(MessagesRepository.prototype, 'findByChatId')
      .mockResolvedValue([message(20), message(30)]);

    const countAbsorbedMessages = vi.spyOn(
      MessagesRepository.prototype,
      'countAbsorbedMessages',
    );

    await expect(
      makeService(db).getChatMessages(chat.id, ownerUserId, {
        limit: 2,
        targetSeq: 30,
      }),
    ).resolves.toEqual({
      messages: [message(20), message(30)],
      latestRun: undefined,
    });

    expect(findById).toHaveBeenCalledWith(chat.id, ownerUserId);
    expect(findByChatId).toHaveBeenCalledWith(chat.id, ownerUserId, {
      limit: 2,
      maxSeq: 30,
    });
    expect(countAbsorbedMessages).not.toHaveBeenCalled();
  });

  it('returns the closed missing-chat result when the bounded window does not end at the target', async () => {
    const db: Db = drizzle.mock();
    vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);

    const findByChatId = vi
      .spyOn(MessagesRepository.prototype, 'findByChatId')
      .mockResolvedValue([message(20)]);

    await expect(
      makeService(db).getChatMessages(chat.id, ownerUserId, {
        limit: 2,
        targetSeq: 30,
      }),
    ).resolves.toBeUndefined();

    expect(findByChatId).toHaveBeenCalledWith(chat.id, ownerUserId, {
      limit: 2,
      maxSeq: 30,
    });
  });

  it('counts absorbed rows only for the checkpoints in the requested window', async () => {
    const db: Db = drizzle.mock();
    const secondCheckpoint = checkpoint(6, 5);
    vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);

    const findByChatId = vi
      .spyOn(MessagesRepository.prototype, 'findByChatId')
      .mockResolvedValue([message(5), secondCheckpoint]);

    const countAbsorbedMessages = vi
      .spyOn(MessagesRepository.prototype, 'countAbsorbedMessages')
      .mockResolvedValue(new Map([[secondCheckpoint.id, 2]]));

    await expect(
      makeService(db).getChatMessages(chat.id, ownerUserId, {
        limit: 2,
        targetSeq: secondCheckpoint.seq,
      }),
    ).resolves.toEqual({
      messages: [message(5), { ...secondCheckpoint, absorbedMessageCount: 2 }],
      latestRun: undefined,
    });

    expect(findByChatId).toHaveBeenCalledTimes(1);
    expect(countAbsorbedMessages).toHaveBeenCalledWith(chat.id, ownerUserId, [
      secondCheckpoint.id,
    ]);
  });
});

describe('ChatsService message windows, updates and forks', () => {
  const ownerUserId = 'owner-1';

  const chat: Chat = {
    workspacePin: null,
    id: 'chat-1',
    ownerUserId,
    title: 'Source',
    visibility: 'private',
    createdAt: new Date('2026-08-28T00:00:00.000Z'),
    updatedAt: new Date('2026-08-28T00:00:00.000Z'),
    archivedAt: null,
    projectId: null,
    skillCatalogBaseline: null,
    skillCatalogRebakedFrom: null,
    skillCatalogTold: null,
    workspaceRoot: null,
    workspaceExecutorId: null,
    workspaceGeneration: 0,
    artifactSeq: 0,
    workspaceTold: null,
    workspaceToldFrom: null,
    workspaceToldAvailable: null,
    workspaceDetachReason: null,
    modelSelection: null,
  };

  function message(seq: number, overrides: Partial<Message> = {}): Message {
    return {
      id: `message-${seq}`,
      chatId: chat.id,
      seq,
      role: 'user',
      senderUserId: ownerUserId,
      parts: [{ type: 'text', text: `message ${seq}` }],
      attachments: [],
      usage: null,
      absorbedThroughSeq: null,
      inReplyTo: null,
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      revisedAt: null,
      ...overrides,
    };
  }

  function makeService(machines?: MachineConnector) {
    const db: Db = drizzle.mock();

    const tenantDb = new TenantDbService({
      transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
    });

    const runAs = vi
      .spyOn(tenantDb, 'runAs')
      .mockImplementation(
        async <T>(_userId: string, callback: (tx: Db) => Promise<T>) =>
          callback(db),
      );

    vi.spyOn(tenantDb, 'runAsPublic').mockImplementation(
      async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
    );
    vi.spyOn(RunsRepository.prototype, 'findLatestByChatId').mockResolvedValue(
      undefined,
    );

    return {
      service: new ChatsService(
        tenantDb,
        noopReindexDispatch(),
        noopEmbedDispatch(),
        noopQueryEmbedder(),
        machines,
      ),
      runAs,
      db,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('getChatMessages', () => {
    it('reads the messages and the latest Run under one snapshot', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);
      vi.spyOn(MessagesRepository.prototype, 'findByChatId').mockResolvedValue([
        message(1),
      ]);
      const { service, runAs } = makeService();

      await service.getChatMessages(chat.id, ownerUserId, { limit: 5 });

      // READ COMMITTED would let a Run settle between the message window and
      // the latest-Run read, reporting a reply the window omits.
      expect(runAs).toHaveBeenCalledWith(ownerUserId, expect.any(Function), {
        isolationLevel: 'repeatable read',
      });
    });

    it('reports an absent chat as not found rather than an empty window', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(
        undefined,
      );

      const findByChatId = vi
        .spyOn(MessagesRepository.prototype, 'findByChatId')
        .mockResolvedValue([]);

      await expect(
        makeService().service.getChatMessages(chat.id, ownerUserId, {
          limit: 5,
        }),
      ).resolves.toBeUndefined();
      expect(findByChatId).not.toHaveBeenCalled();
    });

    it('translates the exclusive beforeSeq cursor into an inclusive maxSeq one below it', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);

      const findByChatId = vi
        .spyOn(MessagesRepository.prototype, 'findByChatId')
        .mockResolvedValue([message(7), message(8)]);

      await expect(
        makeService().service.getChatMessages(chat.id, ownerUserId, {
          limit: 2,
          beforeSeq: 9,
        }),
      ).resolves.toEqual({
        messages: [message(7), message(8)],
        latestRun: undefined,
      });

      expect(findByChatId).toHaveBeenCalledWith(chat.id, ownerUserId, {
        limit: 2,
        maxSeq: 8,
      });
    });

    it('leaves the window unbounded when no cursor is supplied', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);

      const findByChatId = vi
        .spyOn(MessagesRepository.prototype, 'findByChatId')
        .mockResolvedValue([message(1)]);

      await makeService().service.getChatMessages(chat.id, ownerUserId, {
        limit: 3,
      });

      expect(findByChatId).toHaveBeenCalledWith(chat.id, ownerUserId, {
        limit: 3,
        maxSeq: undefined,
      });
    });

    it('accepts a target window whose LAST row is the target, not merely one containing it', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);
      vi.spyOn(MessagesRepository.prototype, 'findByChatId').mockResolvedValue([
        message(10),
        message(20),
        message(30),
      ]);

      await expect(
        makeService().service.getChatMessages(chat.id, ownerUserId, {
          limit: 3,
          targetSeq: 30,
        }),
      ).resolves.toEqual({
        messages: [message(10), message(20), message(30)],
        latestRun: undefined,
      });
    });
  });

  describe('updateChat', () => {
    it.each([
      { status: 'not_found', message: undefined },
      {
        status: 'stale_generation',
        message: 'Workspace generation changed. Refresh the Session.',
      },
      {
        status: 'busy',
        message: 'Workspace pin changes require an idle Session.',
      },
      { status: 'unbound', message: 'A live Workspace is required to pin it.' },
    ] as const)(
      'refuses a Workspace pin change with $status without applying other fields',
      async ({ status, message }) => {
        vi.spyOn(
          WorkspaceBindingRepository.prototype,
          'setWorkspacePin',
        ).mockResolvedValue({ status });

        const update = vi
          .spyOn(ChatsRepository.prototype, 'update')
          .mockResolvedValue(chat);

        const result = makeService().service.updateChat(chat.id, ownerUserId, {
          title: 'Changed',
          workspace: { generation: 1, pin: 'workspace-write' },
        });

        if (status === 'not_found')
          await expect(result).resolves.toBeUndefined();
        else
          await expect(result).rejects.toMatchObject({ status: 409, message });
        expect(update).not.toHaveBeenCalled();
      },
    );

    it.each(['workspace-write', null] as const)(
      'applies pin %s through the owner-scoped repository and returns its persisted state',
      async (workspacePin) => {
        const pin = vi
          .spyOn(WorkspaceBindingRepository.prototype, 'setWorkspacePin')
          .mockResolvedValue(
            workspacePin === null
              ? { status: 'unpinned', workspacePin: null }
              : { status: 'pinned', workspacePin },
          );

        const update = vi
          .spyOn(ChatsRepository.prototype, 'update')
          .mockResolvedValue({ ...chat, workspacePin });

        await expect(
          makeService().service.updateChat(chat.id, ownerUserId, {
            workspace: { generation: 1, pin: workspacePin },
          }),
        ).resolves.toMatchObject({ workspacePin });
        expect(pin).toHaveBeenCalledWith({
          chatId: chat.id,
          ownerUserId,
          expectedGeneration: 1,
          pinned: workspacePin === 'workspace-write',
        });
        expect(update).toHaveBeenCalledWith(chat.id, ownerUserId, {
          workspace: { generation: 1, pin: workspacePin },
        });
      },
    );

    function pgError(code: string): Error {
      return Object.assign(new Error('update failed'), { code });
    }

    it('reports an FK violation on the patched project as a project 404', async () => {
      vi.spyOn(ChatsRepository.prototype, 'update').mockRejectedValue(
        pgError('23503'),
      );

      const rejected = makeService().service.updateChat(chat.id, ownerUserId, {
        projectId: 'missing-project',
      });

      await expect(rejected).rejects.toBeInstanceOf(NotFoundException);
      await expect(rejected).rejects.toThrow('Project not found');
    });

    it('reports an RLS denial on the patched project as the SAME project 404', async () => {
      vi.spyOn(ChatsRepository.prototype, 'update').mockRejectedValue(
        pgError('42501'),
      );

      const rejected = makeService().service.updateChat(chat.id, ownerUserId, {
        projectId: 'someone-elses-project',
      });

      await expect(rejected).rejects.toBeInstanceOf(NotFoundException);
      await expect(rejected).rejects.toThrow('Project not found');
    });

    it('lets a domain HttpException through untouched, even when it carries a mapped SQLSTATE', async () => {
      const guard = Object.assign(new BadRequestException('Chat is archived'), {
        code: '23503',
      });

      vi.spyOn(ChatsRepository.prototype, 'update').mockRejectedValue(guard);

      await expect(
        makeService().service.updateChat(chat.id, ownerUserId, {
          title: 'renamed',
        }),
      ).rejects.toBe(guard);
    });

    it('rethrows an unrelated Postgres failure rather than mislabelling it', async () => {
      const unrelated = pgError('23505');
      vi.spyOn(ChatsRepository.prototype, 'update').mockRejectedValue(
        unrelated,
      );

      await expect(
        makeService().service.updateChat(chat.id, ownerUserId, {
          title: 'renamed',
        }),
      ).rejects.toBe(unrelated);
    });

    it('returns the updated row when the patch succeeds', async () => {
      const updated: Chat = { ...chat, title: 'renamed' };
      vi.spyOn(ChatsRepository.prototype, 'update').mockResolvedValue(updated);

      await expect(
        makeService().service.updateChat(chat.id, ownerUserId, {
          title: 'renamed',
        }),
      ).resolves.toBe(updated);
    });
  });

  describe('getSharedChat', () => {
    it('applies the same exclusive-cursor translation as the owner read', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        chat,
      );

      const listPublic = vi
        .spyOn(MessagesRepository.prototype, 'listPublicByChatId')
        .mockResolvedValue([message(4)]);

      await expect(
        makeService().service.getSharedChat(chat.id, {
          limit: 2,
          beforeSeq: 5,
        }),
      ).resolves.toEqual({ chat, messages: [message(4)] });

      expect(listPublic).toHaveBeenCalledWith(chat.id, {
        limit: 2,
        maxSeq: 4,
      });
    });

    it('reads the whole conversation when no options are given', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        chat,
      );

      const listPublic = vi
        .spyOn(MessagesRepository.prototype, 'listPublicByChatId')
        .mockResolvedValue([]);

      await makeService().service.getSharedChat(chat.id);

      expect(listPublic).toHaveBeenCalledWith(chat.id, {
        limit: undefined,
        maxSeq: undefined,
      });
    });

    it('returns not-found for a private or absent chat without reading messages', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        undefined,
      );

      const listPublic = vi.spyOn(
        MessagesRepository.prototype,
        'listPublicByChatId',
      );

      await expect(
        makeService().service.getSharedChat(chat.id),
      ).resolves.toBeUndefined();
      expect(listPublic).not.toHaveBeenCalled();
    });
  });

  describe('forkChat', () => {
    // A held selection: model-roles says "An owner fork copies the selection
    // and the hold", so the fork must keep serving the held model until the
    // same `revertAt`.
    const modelSelection: ChatModelSelection = {
      revision: 3,
      selector: '@primary',
      effort: 'high',
      hold: {
        selector: '@primary',
        modelId: 'fallback-model',
        effort: 'high',
        revertAt: '2026-08-28T00:10:00.000Z',
      },
    };

    const heldChat: Chat = { ...chat, modelSelection };

    // The Chat-row values a fork copies off its source (complete-owner-forks
    // D3). This fixture carries no frozen baseline, so only the creation time
    // and model selection travel; skill-catalog baseline, told-set and
    // re-bake marker stay null rather than naming a copied checkpoint.
    const inheritedChatValues = {
      createdAt: heldChat.createdAt,
      modelSelection,
      skillCatalogBaseline: null,
      skillCatalogTold: null,
      skillCatalogRebakedFrom: null,
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceGeneration: 0,
      workspacePin: null,
      artifactSeq: 0,
    };

    it('copies the whole chat, renumbering seq from 1 and remapping in-reply-to edges', async () => {
      const first = message(5);

      const second = message(6, {
        role: 'assistant',
        senderUserId: null,
        inReplyTo: first.id,
        usage: { status: 'completed', totalTokens: 12 },
      });

      const created: Chat = {
        ...heldChat,
        id: 'chat-fork',
        title: 'Source (fork)',
      };

      const create = vi
        .spyOn(ChatsRepository.prototype, 'create')
        .mockResolvedValue(created);

      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(
        heldChat,
      );

      const findForkSource = vi
        .spyOn(MessagesRepository.prototype, 'findForkSource')
        .mockResolvedValue([first, second]);

      const createMany = vi
        .spyOn(MessagesRepository.prototype, 'createMany')
        .mockResolvedValue(undefined);

      await expect(
        makeService().service.forkChat(chat.id, ownerUserId),
      ).resolves.toBe(created);

      expect(create).toHaveBeenCalledWith({
        ownerUserId,
        title: 'Source (fork)',
        ...inheritedChatValues,
      });
      expect(findForkSource).toHaveBeenCalledWith(
        chat.id,
        ownerUserId,
        undefined,
      );

      const copied = createMany.mock.calls[0][0];
      expect(copied.map((m) => m.seq)).toEqual([1, 2]);
      expect(copied.map((m) => m.chatId)).toEqual(['chat-fork', 'chat-fork']);
      expect(copied.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(copied.map((m) => m.id)).not.toEqual([first.id, second.id]);
      expect(copied[1].inReplyTo).toBe(copied[0].id);
      expect(copied[0].inReplyTo).toBeNull();
      // Times and usage describe the ORIGINAL turn: the fork re-prices nothing
      // and rewrites no identifier inside a copied usage payload.
      expect(copied.map((m) => m.createdAt)).toEqual([
        first.createdAt,
        second.createdAt,
      ]);
      expect(copied.map((m) => m.usage)).toEqual([null, second.usage]);
    });

    it('leaves an untitled source untitled instead of forking an empty title', async () => {
      const untitled: Chat = { ...heldChat, title: null };

      const create = vi
        .spyOn(ChatsRepository.prototype, 'create')
        .mockResolvedValue({ ...untitled, id: 'chat-fork' });

      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(
        untitled,
      );
      vi.spyOn(
        MessagesRepository.prototype,
        'findForkSource',
      ).mockResolvedValue([]);
      vi.spyOn(MessagesRepository.prototype, 'createMany').mockResolvedValue(
        undefined,
      );

      await makeService().service.forkChat(chat.id, ownerUserId);

      expect(create).toHaveBeenCalledWith({
        ownerUserId,
        ...inheritedChatValues,
      });
    });

    it('bounds the source read to the anchor message seq', async () => {
      const anchor = message(7);
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);
      vi.spyOn(ChatsRepository.prototype, 'create').mockResolvedValue({
        ...chat,
        id: 'chat-fork',
      });

      const findById = vi
        .spyOn(MessagesRepository.prototype, 'findById')
        .mockResolvedValue(anchor);

      const findForkSource = vi
        .spyOn(MessagesRepository.prototype, 'findForkSource')
        .mockResolvedValue([anchor]);

      vi.spyOn(MessagesRepository.prototype, 'createMany').mockResolvedValue(
        undefined,
      );

      await makeService().service.forkChat(chat.id, ownerUserId, anchor.id);

      expect(findById).toHaveBeenCalledWith(chat.id, ownerUserId, anchor.id);
      expect(findForkSource).toHaveBeenCalledWith(chat.id, ownerUserId, 7);
    });

    it('reads the source and writes its copy in one repeatable-read transaction', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);
      vi.spyOn(ChatsRepository.prototype, 'create').mockResolvedValue({
        ...chat,
        id: 'chat-fork',
      });
      vi.spyOn(
        MessagesRepository.prototype,
        'findForkSource',
      ).mockResolvedValue([]);
      vi.spyOn(MessagesRepository.prototype, 'createMany').mockResolvedValue(
        undefined,
      );

      const { service, runAs } = makeService();
      await service.forkChat(chat.id, ownerUserId);

      // READ COMMITTED would give the Chat and message sequence separate
      // snapshots, letting a turn or checkpoint committed mid-fork land
      // half-copied; the fork needs one instant for both.
      expect(runAs).toHaveBeenCalledWith(ownerUserId, expect.any(Function), {
        isolationLevel: 'repeatable read',
      });
    });

    it('404s an unknown source chat before creating anything', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(
        undefined,
      );
      const create = vi.spyOn(ChatsRepository.prototype, 'create');

      const rejected = makeService().service.forkChat(chat.id, ownerUserId);
      await expect(rejected).rejects.toBeInstanceOf(NotFoundException);
      await expect(rejected).rejects.toThrow('Chat not found');
      expect(create).not.toHaveBeenCalled();
    });

    it('404s a fork-point message that is not in this chat', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findById').mockResolvedValue(chat);
      vi.spyOn(MessagesRepository.prototype, 'findById').mockResolvedValue(
        undefined,
      );
      const create = vi.spyOn(ChatsRepository.prototype, 'create');

      const rejected = makeService().service.forkChat(
        chat.id,
        ownerUserId,
        'foreign-message',
      );

      await expect(rejected).rejects.toBeInstanceOf(NotFoundException);
      await expect(rejected).rejects.toThrow(
        'Fork-point message not found in this chat',
      );
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe('forkSharedChat', () => {
    it('omits private pin state and denial records from shares and visitor forks', async () => {
      const workspacePin = {
        pin: 'workspace-write',
        root: 'machine://host/private/project',
      } as const;

      const source = {
        ...chat,
        workspaceRoot: workspacePin.root,
        workspaceGeneration: 4,
        workspacePin: workspacePin.pin,
      };

      const turn = message(1, {
        role: 'assistant',
        senderUserId: null,
        parts: [
          workspacePinNotice(
            '12345678-1234-4234-8234-123456789abc',
            workspacePin,
          ),
          {
            type: 'tool-enter_workspace',
            toolCallId: 'pin-denial',
            state: 'output-available',
            input: { path: '/private/other' },
            output: workspacePinDenied(),
          },
          { type: 'text', text: 'The Workspace transition was refused.' },
        ],
      });

      const projection = toSharedChatResponse(source, [turn]);
      expect(projection).not.toHaveProperty('workspace');
      expect(projection).not.toHaveProperty('workspacePin');
      expect(projection).not.toHaveProperty('workspaceGeneration');
      expect(JSON.stringify(projection)).not.toContain('private/project');
      expect(projection.messages[0]?.parts).toEqual([
        { type: 'text', text: 'The Workspace transition was refused.' },
      ]);
      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        source,
      );
      vi.spyOn(
        MessagesRepository.prototype,
        'listPublicByChatId',
      ).mockResolvedValue([turn]);

      const create = vi
        .spyOn(ChatsRepository.prototype, 'create')
        .mockResolvedValue({ ...chat, id: 'visitor-fork' });

      const copied = vi
        .spyOn(MessagesRepository.prototype, 'createMany')
        .mockResolvedValue(undefined);

      await makeService().service.forkSharedChat(chat.id, 'visitor-9');
      expect(create).toHaveBeenCalledWith({
        ownerUserId: 'visitor-9',
        title: 'Source (fork)',
      });
      expect(copied.mock.calls[0]?.[0][0]?.parts).toEqual([
        { type: 'text', text: 'The Workspace transition was refused.' },
      ]);
    });

    it('attributes copied user turns to the caller, assistant turns to nobody, and copies no attachments', async () => {
      const userTurn = message(1, {
        attachments: [{ type: 'file', url: 'https://example.test/a.png' }],
      });

      const assistantTurn = message(2, {
        role: 'assistant',
        senderUserId: null,
        inReplyTo: userTurn.id,
      });

      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        chat,
      );
      vi.spyOn(
        MessagesRepository.prototype,
        'listPublicByChatId',
      ).mockResolvedValue([userTurn, assistantTurn]);
      vi.spyOn(ChatsRepository.prototype, 'create').mockResolvedValue({
        ...chat,
        id: 'chat-fork',
      });

      const createMany = vi
        .spyOn(MessagesRepository.prototype, 'createMany')
        .mockResolvedValue(undefined);

      await makeService().service.forkSharedChat(chat.id, 'visitor-9');

      const copied = createMany.mock.calls[0][0];
      expect(copied.map((m) => m.senderUserId)).toEqual(['visitor-9', null]);
      expect(copied.map((m) => m.attachments)).toEqual([[], []]);
      expect(copied[1].inReplyTo).toBe(copied[0].id);
    });

    it('copies text parts only, skips an image-only user row, and drops a reply target it did not copy', async () => {
      const file = (id: string) => ({
        type: 'file',
        mediaType: 'image/png',
        url: `media://01920000-0000-7000-8000-00000000000${id}`,
      });

      const u1 = message(1, {
        parts: [{ type: 'text', text: 'see this' }, file('a')],
      });

      const a1 = message(2, {
        role: 'assistant',
        senderUserId: null,
        inReplyTo: u1.id,
      });

      const u2 = message(3, { parts: [file('b')] });

      const a2 = message(4, {
        role: 'assistant',
        senderUserId: null,
        inReplyTo: u2.id,
      });

      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        chat,
      );
      vi.spyOn(
        MessagesRepository.prototype,
        'listPublicByChatId',
      ).mockResolvedValue([u1, a1, u2, a2]);
      vi.spyOn(ChatsRepository.prototype, 'create').mockResolvedValue({
        ...chat,
        id: 'chat-fork',
      });

      const createMany = vi
        .spyOn(MessagesRepository.prototype, 'createMany')
        .mockResolvedValue(undefined);

      await makeService().service.forkSharedChat(chat.id, 'visitor-9');

      const copied = createMany.mock.calls[0][0];

      const projected = copied.map(({ seq, role, parts }) => ({
        seq,
        role,
        parts,
      }));

      expect(projected).toEqual([
        { seq: 1, role: 'user', parts: [{ type: 'text', text: 'see this' }] },
        { seq: 2, role: 'assistant', parts: a1.parts },
        { seq: 3, role: 'assistant', parts: a2.parts },
      ]);
      expect(copied[1].inReplyTo).toBe(copied[0].id);
      expect(copied[2].inReplyTo).toBeNull();
      expect(JSON.stringify(copied)).not.toContain('media://');
    });

    it('skips only user rows whose projection emptied of file parts', async () => {
      const u1 = message(1, { parts: [{ type: 'data-context', data: {} }] });

      const a1 = message(2, {
        role: 'assistant',
        senderUserId: null,
        parts: [
          {
            type: 'file',
            mediaType: 'image/png',
            url: 'media://01920000-0000-7000-8000-00000000000c',
          },
        ],
      });

      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        chat,
      );
      vi.spyOn(
        MessagesRepository.prototype,
        'listPublicByChatId',
      ).mockResolvedValue([u1, a1]);
      vi.spyOn(ChatsRepository.prototype, 'create').mockResolvedValue({
        ...chat,
        id: 'chat-fork',
      });

      const createMany = vi
        .spyOn(MessagesRepository.prototype, 'createMany')
        .mockResolvedValue(undefined);

      await makeService().service.forkSharedChat(chat.id, 'visitor-9');

      expect(
        createMany.mock.calls[0][0].map(({ seq, role, parts }) => ({
          seq,
          role,
          parts,
        })),
      ).toEqual([
        { seq: 1, role: 'user', parts: [] },
        { seq: 2, role: 'assistant', parts: [] },
      ]);
    });

    it('returns not-found for a chat that is not publicly shared', async () => {
      vi.spyOn(ChatsRepository.prototype, 'findPublicById').mockResolvedValue(
        undefined,
      );
      const create = vi.spyOn(ChatsRepository.prototype, 'create');

      await expect(
        makeService().service.forkSharedChat(chat.id, 'visitor-9'),
      ).resolves.toBeUndefined();
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe('deleteChat', () => {
    const activeRun: Run = {
      id: 'run-1',
      kind: 'turn',
      origin: 'owner',
      chatId: chat.id,
      messageId: null,
      userId: ownerUserId,
      selector: 'system:openai:public-model',
      modelId: 'system:openai:public-model',
      selectedEffort: null,
      selectionRevision: null,
      effort: null,
      permissionMode: 'default' as const,
      status: 'awaiting_jobs',
      workerId: null,
      activeAttemptId: null,
      completedAttemptId: null,
      turnToolAvailability: null,
      cancelRequestedAt: null,
      error: null,
      createdAt: new Date('2026-08-28T00:00:00.000Z'),
      startedAt: new Date('2026-08-28T00:00:00.000Z'),
      finishedAt: null,
      wakeGeneration: 0,
      currentJobId: null,
      awaiting: null,
      followUpAction: null,
      sourceRunId: null,
    };

    beforeEach(() => {
      vi.spyOn(ChatsRepository.prototype, 'lock').mockResolvedValue(chat);
      vi.spyOn(
        ChatJobsRepository.prototype,
        'listBindingsByChat',
      ).mockResolvedValue([]);
      vi.spyOn(
        ChatJobsRepository.prototype,
        'hasCreatingAttempt',
      ).mockResolvedValue(false);
    });

    it('cancels the in-flight run before deleting the chat', async () => {
      vi.spyOn(
        RunsRepository.prototype,
        'findActiveByChatId',
      ).mockResolvedValue(activeRun);

      const requestCancel = vi
        .spyOn(RunsRepository.prototype, 'requestCancel')
        .mockResolvedValue(activeRun);

      const deleteById = vi
        .spyOn(ChatsRepository.prototype, 'deleteById')
        .mockResolvedValue(true);

      const { service } = makeService();

      await expect(service.deleteChat(ownerUserId, chat.id)).resolves.toBe(
        true,
      );

      expect(requestCancel).toHaveBeenCalledWith(activeRun.id, ownerUserId);
      expect(deleteById).toHaveBeenCalledWith(chat.id, ownerUserId);
    });

    it('deletes a chat with no in-flight run without touching the cancel path', async () => {
      vi.spyOn(
        RunsRepository.prototype,
        'findActiveByChatId',
      ).mockResolvedValue(undefined);
      const requestCancel = vi.spyOn(RunsRepository.prototype, 'requestCancel');
      vi.spyOn(ChatsRepository.prototype, 'deleteById').mockResolvedValue(
        false,
      );
      const { service } = makeService();

      await expect(service.deleteChat(ownerUserId, chat.id)).resolves.toBe(
        false,
      );

      expect(requestCancel).not.toHaveBeenCalled();
    });

    it('does not delete or notify jobs when the owner cannot lock the Chat', async () => {
      vi.spyOn(
        RunsRepository.prototype,
        'findActiveByChatId',
      ).mockResolvedValue(undefined);

      const lock = vi
        .spyOn(ChatsRepository.prototype, 'lock')
        .mockResolvedValue(undefined);

      const deleteById = vi.spyOn(ChatsRepository.prototype, 'deleteById');

      const listJobs = vi.spyOn(
        ChatJobsRepository.prototype,
        'listBindingsByChat',
      );

      const { service, db } = makeService();

      const execute = vi.spyOn(db, 'execute').mockResolvedValue(
        Object.assign([], {
          columns: [],
          count: 0,
          command: 'SELECT',
          statement: { name: '', string: '', types: [], columns: [] },
          state: { status: 'I', pid: 0, secret: 0 },
        }),
      );

      await expect(service.deleteChat(ownerUserId, chat.id)).resolves.toBe(
        false,
      );

      expect(lock).toHaveBeenCalledWith(chat.id, ownerUserId);
      expect(listJobs).not.toHaveBeenCalled();
      expect(deleteById).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it('keeps the Chat when a running Machine cannot be reached', async () => {
      vi.spyOn(
        RunsRepository.prototype,
        'findActiveByChatId',
      ).mockResolvedValue(undefined);

      const job: ChatJob = {
        id: 'job-1',
        chatId: chat.id,
        ownerUserId,
        kind: 'bash',
        seq: 1,
        state: 'running',
        delivery: 'background',
        stoppedBy: null,
        runId: activeRun.id,
        toolCallId: 'call-1',
        intent: null,
        command: null,
        machineName: 'host-a',
        daemonInstanceId: crypto.randomUUID(),
        daemonJobId: crypto.randomUUID().replaceAll('-', ''),
        startedAt: new Date(),
        settledAt: null,
        deadlineAt: null,
        stopRequestedAt: null,
        stopRequestedBy: null,
        result: null,
        outputs: ['stdout', 'stderr'],
        artifactId: null,
        artifactReadable: true,
        settings: { selector: 'test-model', permissionMode: 'default' },
      };

      vi.spyOn(
        ChatJobsRepository.prototype,
        'listBindingsByChat',
      ).mockResolvedValue([job]);
      const connector = localMachineConnector();

      const jobsClient = vi
        .spyOn(connector, 'jobsClient')
        .mockRejectedValue(new Error('Machine unreachable'));

      const deleteById = vi.spyOn(ChatsRepository.prototype, 'deleteById');
      const { service, db } = makeService(connector);
      vi.spyOn(db, 'execute').mockResolvedValue(
        Object.assign([], {
          columns: [],
          count: 0,
          command: 'SELECT',
          statement: { name: '', string: '', types: [], columns: [] },
          state: { status: 'I', pid: 0, secret: 0 },
        }),
      );
      await expect(
        service.deleteChat(ownerUserId, chat.id),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(jobsClient).toHaveBeenCalledWith('host-a');
      expect(deleteById).not.toHaveBeenCalled();
    });
  });
});
