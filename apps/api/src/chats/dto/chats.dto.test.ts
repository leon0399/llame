import {
  ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { type Chat, type Message } from '../../db/schema';
import { chatDeliveryRow } from '../../testing/chat-delivery-rows';
import {
  CreateMessageDto,
  ForkChatDto,
  toChatMessageResponse,
  toChatResponse,
  UpdateChatDto,
  toSharedChatResponse,
} from './chats.dto';
import {
  ChatMessagesQueryDto,
  ChatSearchQueryDto,
  OwnerChatMessagesQueryDto,
} from './chats-query.dto';
import { createCompactionCheckpointPart } from '../context-item-producers';
import { toActiveRunResponse } from './active-runs.dto';
import { toChatDeliveryResponse } from './chat-deliveries.dto';

describe('toChatDeliveryResponse', () => {
  it('includes selected effort and omits it when none was selected', () => {
    const withEffort = toChatDeliveryResponse({
      item: chatDeliveryRow({
        settings: {
          selector: 'model-id',
          effort: 'high',
          permissionMode: 'default',
        },
      }),
      job: null,
    });

    expect(withEffort.effort).toBe('high');

    const withoutEffort = toChatDeliveryResponse({
      item: chatDeliveryRow({
        settings: { selector: 'model-id', permissionMode: 'default' },
      }),
      job: null,
    });

    expect(withoutEffort).not.toHaveProperty('effort');
  });

  it('echoes the selector the item named and never a served model id', () => {
    const named = toChatDeliveryResponse({
      item: chatDeliveryRow({
        settings: { selector: '@reasoning', permissionMode: 'default' },
      }),
      job: null,
    });

    expect(named.selector).toBe('@reasoning');
    expect(named).not.toHaveProperty('modelId');

    const unnamed = toChatDeliveryResponse({
      item: chatDeliveryRow({
        settings: { permissionMode: 'default' },
      }),
      job: null,
    });

    expect(unnamed).not.toHaveProperty('selector');
  });
  it('computes the compact command from pending owner text', () => {
    const compact = toChatDeliveryResponse({
      item: chatDeliveryRow({
        parts: [{ type: 'text', text: '/compact keep the plan' }],
      }),
      job: null,
    });

    const message = toChatDeliveryResponse({
      item: chatDeliveryRow({
        parts: [{ type: 'text', text: 'keep the plan' }],
      }),
      job: null,
    });

    expect(compact.command).toBe('compact');
    expect(message.command).toBeNull();
  });
});

describe('toChatResponse', () => {
  function ownerChat(overrides: Partial<Chat> = {}): Chat {
    return {
      id: '0b6f5499-dde4-43cf-89fe-037998a0fe64',
      ownerUserId: 'owner',
      title: null,
      visibility: 'private',
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      updatedAt: new Date('2026-11-01T00:00:00.000Z'),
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
      ...overrides,
    };
  }

  it('reports the stored selection without its internal revision', () => {
    const response = toChatResponse(
      ownerChat({
        modelSelection: {
          revision: 3,
          selector: '@reasoning',
          effort: 'high',
          hold: {
            selector: '@reasoning',
            modelId: 'system:openai:gpt-5.4-mini',
            effort: 'high',
            revertAt: '2026-12-01T00:00:00.000Z',
          },
        },
      }),
    );

    expect(response.modelSelection).toEqual({
      selector: '@reasoning',
      effort: 'high',
      hold: {
        selector: '@reasoning',
        modelId: 'system:openai:gpt-5.4-mini',
        effort: 'high',
        revertAt: '2026-12-01T00:00:00.000Z',
      },
    });
    expect(response.modelSelection).not.toHaveProperty('revision');
  });

  it('reports null when the Chat stored no selection and omits an absent hold', () => {
    expect(toChatResponse(ownerChat()).modelSelection).toBeNull();

    const response = toChatResponse(
      ownerChat({
        modelSelection: {
          revision: 1,
          selector: 'system:openai:gpt-5.4-mini',
          effort: null,
        },
      }),
    );

    expect(response.modelSelection).toEqual({
      selector: 'system:openai:gpt-5.4-mini',
      effort: null,
    });
    expect(response.modelSelection).not.toHaveProperty('hold');
    expect(response.modelSelection).not.toHaveProperty('revision');
  });

  it('projects the owner-only Workspace generation and pin state', () => {
    const response = toChatResponse(
      ownerChat({
        workspaceRoot: 'machine://devbox/srv/app',
        workspaceExecutorId: 'devbox',
        workspaceGeneration: 4,
        workspacePin: 'workspace-write',
      }),
    );

    expect(response.workspaceGeneration).toBe(4);
    expect(response.workspace).toEqual({
      root: 'machine://devbox/srv/app',
      pin: 'workspace-write',
    });
  });

  it('projects an unavailable Workspace pin without exposing a root', () => {
    const response = toChatResponse(
      ownerChat({
        workspaceGeneration: 5,
        workspacePin: 'workspace-write',
      }),
    );

    expect(response.workspace).toEqual({ root: null, pin: 'workspace-write' });
  });
});

describe('UpdateChatDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: UpdateChatDto,
  };

  it('rejects an explicit null Workspace patch', async () => {
    await expect(
      pipe.transform({ workspace: null }, metadata),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each(['workspace-only', 'active', '', false, undefined])(
    'rejects unsupported Workspace mode %s',
    async (pin) => {
      await expect(
        pipe.transform({ workspace: { generation: 1, pin } }, metadata),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it.each(['workspace-write', null])(
    'accepts Workspace mode %s',
    async (pin) => {
      await expect(
        pipe.transform({ workspace: { generation: 1, pin } }, metadata),
      ).resolves.toMatchObject({ workspace: { generation: 1, pin } });
    },
  );

  it('accepts a valid title and an absent title', async () => {
    await expect(
      pipe.transform({ title: 'Renamed' }, metadata),
    ).resolves.toMatchObject({ title: 'Renamed' });
    await expect(pipe.transform({}, metadata)).resolves.toEqual({});
  });

  it('rejects an explicit null title (would un-title the chat, #78)', async () => {
    await expect(
      pipe.transform({ title: null }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('accepts a valid visibility and an absent visibility', async () => {
    await expect(
      pipe.transform({ visibility: 'public' }, metadata),
    ).resolves.toMatchObject({ visibility: 'public' });
    await expect(pipe.transform({}, metadata)).resolves.toEqual({});
  });

  it('rejects a schema-fuzzed fractional generation with a valid pin', async () => {
    await expect(
      pipe.transform(
        { workspace: { generation: 2.1135933558841823e-135, pin: null } },
        metadata,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a generation for pinning and unpinning', async () => {
    await expect(
      pipe.transform(
        { workspace: { generation: 4, pin: 'workspace-write' } },
        metadata,
      ),
    ).resolves.toMatchObject({
      workspace: { generation: 4, pin: 'workspace-write' },
    });
    await expect(
      pipe.transform({ workspace: { generation: 4, pin: null } }, metadata),
    ).resolves.toMatchObject({
      workspace: { generation: 4, pin: null },
    });
  });

  it('rejects an invalid Workspace pin generation', async () => {
    for (const workspace of [
      {},
      { generation: -1 },
      { generation: 1.5 },
      { generation: '4' },
      { generation: 4 },
      { generation: 4, pin: 'yes' },
      { generation: 4, pin: 'workspace-write', root: '/srv/app' },
    ]) {
      await expect(
        pipe.transform({ workspace }, metadata),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('rejects an explicit null visibility (would violate the NOT NULL column — 400, not a 500)', async () => {
    await expect(
      pipe.transform({ visibility: null }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects an invalid visibility value', async () => {
    await expect(
      pipe.transform({ visibility: 'everyone' }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('accepts a valid projectId and an absent projectId (leaves filing unchanged)', async () => {
    await expect(
      pipe.transform(
        { projectId: '3f6f1e0a-6b8b-4b4a-9a1a-8e6e6f1b2c3d' },
        metadata,
      ),
    ).resolves.toMatchObject({
      projectId: '3f6f1e0a-6b8b-4b4a-9a1a-8e6e6f1b2c3d',
    });
    await expect(pipe.transform({}, metadata)).resolves.toEqual({});
  });

  it('accepts an explicit null projectId — unlike title/visibility, null is a legitimate value here (unfile)', async () => {
    await expect(
      pipe.transform({ projectId: null }, metadata),
    ).resolves.toMatchObject({ projectId: null });
  });

  it('rejects a non-uuid projectId', async () => {
    await expect(
      pipe.transform({ projectId: 'not-a-uuid' }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('ForkChatDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: ForkChatDto,
  };

  it('accepts a valid fromMessageId', async () => {
    await expect(
      pipe.transform(
        { fromMessageId: '3f6f1e0a-6b8b-4b4a-9a1a-8e6e6f1b2c3d' },
        metadata,
      ),
    ).resolves.toMatchObject({
      fromMessageId: '3f6f1e0a-6b8b-4b4a-9a1a-8e6e6f1b2c3d',
    });
  });

  it('accepts an absent fromMessageId — forks the whole conversation', async () => {
    await expect(pipe.transform({}, metadata)).resolves.toEqual({});
  });

  it('rejects a non-UUID fromMessageId', async () => {
    await expect(
      pipe.transform({ fromMessageId: 'not-a-uuid' }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects an explicit null fromMessageId instead of silently forking the whole chat', async () => {
    await expect(
      pipe.transform({ fromMessageId: null }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('CreateMessageDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const metadata: ArgumentMetadata = {
    type: 'body',
    metatype: CreateMessageDto,
  };

  const message = {
    id: '3f6f1e0a-6b8b-4b4a-9a1a-8e6e6f1b2c3d',
    parts: [{ type: 'text', text: 'Hello' }],
  };

  it('accepts an optional nonblank selector with no syntax restriction', async () => {
    await expect(
      pipe.transform(
        {
          selector: '@reasoning',
          message,
        },
        metadata,
      ),
    ).resolves.toMatchObject({
      selector: '@reasoning',
      message,
    });

    // Omitted: the Chat's stored selection (then the configured default)
    // resolves this send.
    await expect(pipe.transform({ message }, metadata)).resolves.toMatchObject({
      selector: undefined,
    });

    for (const selector of ['', '   ', null, 7, {}]) {
      await expect(
        pipe.transform({ selector, message }, metadata),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('rejects a body that still names the removed modelId field', async () => {
    await expect(
      pipe.transform(
        { modelId: 'system:openai:gpt-5.4-mini', message },
        metadata,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('accepts an optional nonblank effort with no vocabulary restriction', async () => {
    const selector = 'system:openai:gpt-5.4-mini';

    // No enum or pattern here on purpose: the legal values are the SELECTED
    // model's operator-declared provider tokens, checked by exact membership
    // once the model resolves. The DTO's only job is shape.
    for (const effort of ['none', 'MAX', 'very-high', 'effort_2']) {
      await expect(
        pipe.transform({ selector, effort, message }, metadata),
      ).resolves.toMatchObject({ effort });
    }

    // Absent is the documented way to ask for the model's default.
    // class-transformer materializes every declared property, so the DTO
    // carries `effort: undefined` rather than omitting the key — which is
    // exactly what the controller's `!== undefined` guard keys on.
    await expect(
      pipe.transform({ selector, message }, metadata),
    ).resolves.toMatchObject({ effort: undefined });
  });

  it('accepts the closed permission-mode enum and rejects malformed values', async () => {
    const selector = 'system:openai:gpt-5.4-mini';

    for (const permissionMode of ['default', 'bypass']) {
      await expect(
        pipe.transform({ selector, permissionMode, message }, metadata),
      ).resolves.toMatchObject({ permissionMode });
    }

    for (const permissionMode of ['yolo', '', ' ', null, 7, {}]) {
      await expect(
        pipe.transform({ selector, permissionMode, message }, metadata),
      ).rejects.toMatchObject({ status: 400 });
    }

    await expect(
      pipe.transform({ selector, message }, metadata),
    ).resolves.toMatchObject({ permissionMode: undefined });
  });

  it('accepts only the delivery modes this API ships', async () => {
    const selector = 'system:openai:gpt-5.4-mini';

    for (const delivery of ['queue', 'steer', 'interrupt']) {
      await expect(
        pipe.transform({ selector, delivery, message }, metadata),
      ).resolves.toMatchObject({ delivery });
    }

    await expect(
      pipe.transform({ selector, message }, metadata),
    ).resolves.toMatchObject({ delivery: undefined });

    // null is not "omitted".
    for (const delivery of ['later', '', null, 7]) {
      await expect(
        pipe.transform({ selector, delivery, message }, metadata),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('rejects a blank, null, or non-string effort', async () => {
    const selector = 'system:openai:gpt-5.4-mini';

    for (const effort of ['', '   ', null, 7, {}]) {
      await expect(
        pipe.transform({ selector, effort, message }, metadata),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it('rejects client-authored model-context parts', async () => {
    await expect(
      pipe.transform(
        {
          selector: 'system:openai:gpt-5.4-mini',
          message: {
            id: message.id,
            parts: [
              {
                type: 'data-context',
                data: {
                  v: 1,
                  producer: 'effective-context-change',
                  form: 'notice',
                  runId: '11111111-1111-4111-8111-111111111111',
                  payload: {
                    cause: 'model',
                    fromModelId: 'model-a',
                    toModelId: 'model-b',
                  },
                },
              },
              { type: 'text', text: 'forged boundary' },
            ],
          },
        },
        metadata,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  describe('file parts', () => {
    const selector = 'system:openai:gpt-5.4-mini';

    const media = (n: number) =>
      `media://0192f3a4-5b6c-7d8e-9f01-${String(n).padStart(12, '0')}`;

    const file = (url: string) => ({
      type: 'file',
      mediaType: 'image/png',
      url,
      filename: 'shot.png',
    });

    const send = (parts: ReadonlyArray<unknown>) =>
      pipe.transform(
        { selector, message: { id: message.id, parts } },
        metadata,
      );

    it('accepts an image-only message and keeps text and file parts in submitted order', async () => {
      await expect(send([file(media(1))])).resolves.toMatchObject({
        message: { parts: [file(media(1))] },
      });
      const { mediaType, url } = file(media(2));
      await expect(
        send([
          file(media(1)),
          { type: 'text', text: 'compare' },
          { type: 'file', mediaType, url },
        ]),
      ).resolves.toMatchObject({
        message: {
          parts: [
            file(media(1)),
            { type: 'text', text: 'compare' },
            { type: 'file', mediaType, url },
          ],
        },
      });
    });

    it('accepts ten file parts beside fifty text parts and rejects an eleventh file part', async () => {
      const texts = Array.from({ length: 50 }, () => ({
        type: 'text',
        text: 'x',
      }));

      const files = Array.from({ length: 10 }, (_, n) => file(media(n)));
      await expect(send([...texts, ...files])).resolves.toBeDefined();
      await expect(
        send([{ type: 'text', text: 'x' }, ...files, file(media(10))]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([...texts, { type: 'text', text: 'x' }]),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects an empty parts array', async () => {
      await expect(send([])).rejects.toMatchObject({ status: 400 });
    });

    it.each([
      ['a data URL', 'data:image/png;base64,iVBORw0KGgo='],
      ['an https URL', 'https://example.com/shot.png'],
      ['bare media://', 'media://'],
      ['an upper-case id', 'media://0192F3A4-5B6C-7D8E-9F01-00000000000A'],
      ['a suffixed id', `${media(1)}/x`],
    ])('rejects the whole message for %s', async (_label, url) => {
      await expect(
        send([{ type: 'text', text: 'see' }, file(url)]),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a file part without a mediaType, with extra keys, or of an unknown part type', async () => {
      await expect(
        send([{ type: 'file', url: media(1) }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([{ ...file(media(1)), providerMetadata: {} }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([{ type: 'image', url: media(1) }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(send([null])).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a part carrying display data', async () => {
      const display = { thumbnail: 'data:image/webp;base64,UklGRg==' };
      await expect(
        send([{ ...file(media(1)), display }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([{ type: 'text', text: 'see', display }]),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a part carrying a client-supplied thumbnail', async () => {
      const thumbnail = 'data:image/webp;base64,UklGRg==';
      await expect(
        send([{ ...file(media(1)), thumbnail }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([{ type: 'text', text: 'see', thumbnail }]),
      ).rejects.toMatchObject({ status: 400 });
    });
  });
});

describe('ChatMessagesQueryDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const metadata: ArgumentMetadata = {
    type: 'query',
    metatype: ChatMessagesQueryDto,
  };

  const ownerMetadata: ArgumentMetadata = {
    type: 'query',
    metatype: OwnerChatMessagesQueryDto,
  };

  it('accepts the maximum safe beforeSeq cursor', async () => {
    await expect(
      pipe.transform(
        {
          beforeSeq: String(Number.MAX_SAFE_INTEGER),
        },
        metadata,
      ),
    ).resolves.toMatchObject({ beforeSeq: Number.MAX_SAFE_INTEGER });
  });

  it('accepts the maximum safe targetSeq cursor', async () => {
    await expect(
      pipe.transform(
        {
          targetSeq: String(Number.MAX_SAFE_INTEGER),
        },
        ownerMetadata,
      ),
    ).resolves.toMatchObject({ targetSeq: Number.MAX_SAFE_INTEGER });
  });

  it('rejects unsafe beforeSeq cursors instead of rounding them', async () => {
    await expect(
      pipe.transform(
        {
          beforeSeq: '9007199254740993',
        },
        metadata,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it.each(['9007199254740991.1', '9007199254740990.9'])(
    'rejects non-integer beforeSeq cursor %s instead of rounding it',
    async (beforeSeq) => {
      await expect(
        pipe.transform({ beforeSeq }, metadata),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each([
    null,
    '',
    '   ',
    '0',
    '-1',
    '1.5',
    '9007199254740992',
    'not-a-number',
  ])('rejects invalid targetSeq cursor %j', async (targetSeq) => {
    await expect(
      pipe.transform({ targetSeq }, ownerMetadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects a null beforeSeq cursor instead of treating it as absent', async () => {
    await expect(
      pipe.transform({ beforeSeq: null }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects targetSeq and beforeSeq together', async () => {
    await expect(
      pipe.transform({ targetSeq: '7', beforeSeq: '6' }, ownerMetadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects targetSeq on the shared history query shape', async () => {
    await expect(
      pipe.transform({ targetSeq: '7' }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects unknown history query properties on the owner shape', async () => {
    await expect(
      pipe.transform({ targetSeq: '7', unexpected: 'value' }, ownerMetadata),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('ChatSearchQueryDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const metadata: ArgumentMetadata = {
    type: 'query',
    metatype: ChatSearchQueryDto,
  };

  it('accepts a non-empty q', async () => {
    await expect(
      pipe.transform({ q: 'hello' }, metadata),
    ).resolves.toMatchObject({ q: 'hello' });
  });

  it('rejects an empty q — the documented minLength: 1 must actually be enforced', async () => {
    await expect(pipe.transform({ q: '' }, metadata)).rejects.toMatchObject({
      status: 400,
    });
  });

  it('rejects a q over the documented maxLength', async () => {
    await expect(
      pipe.transform({ q: 'x'.repeat(201) }, metadata),
    ).rejects.toMatchObject({ status: 400 });
  });
});

// A17: effort travels with `modelId` and ONLY with it. These two surfaces
// carry no modelId, so they must carry no effort either — the guard exists so
// a later change broadening effort has to cross this boundary deliberately.
describe('surfaces without model identity carry no effort', () => {
  it('the active-runs list exposes neither modelId nor effort', () => {
    const dto = toActiveRunResponse({
      id: 'run-1',
      chatId: 'chat-1',
      chatTitle: 'A chat',
      status: 'queued',
      createdAt: new Date('2026-08-24T00:00:00.000Z'),
      awaiting: null,
    });

    expect(Object.keys(dto).sort()).toEqual([
      'chatId',
      'chatTitle',
      'createdAt',
      'quotaWait',
      'runId',
      'status',
    ]);
    expect(dto.quotaWait).toBeNull();
  });

  it('includes only the public quota wait fields for an awaiting run', () => {
    const dto = toActiveRunResponse({
      id: 'run-2',
      chatId: 'chat-1',
      chatTitle: 'A chat',
      status: 'awaiting_quota',
      createdAt: new Date('2026-08-24T00:00:00.000Z'),
      awaiting: {
        kind: 'quota',
        failureClass: 'quota_exhausted',
        resetsAt: '2026-11-20T12:00:00.000Z',
        wakeAt: '2026-11-20T12:01:00.000Z',
        resumeAt: 'request',
        waitCount: 2,
      },
    });

    expect(dto.quotaWait).toEqual({
      failureClass: 'quota_exhausted',
      resetsAt: '2026-11-20T12:00:00.000Z',
      wakeAt: '2026-11-20T12:01:00.000Z',
    });
  });

  it('the public shared-chat message view exposes no usage, and so no effort', () => {
    // Complete literal rather than a cast: the point is that a message
    // carrying an effort in its usage still yields a public view without one.
    const message: Message = {
      id: 'm1',
      chatId: 'chat-1',
      seq: 1,
      absorbedThroughSeq: null,
      role: 'assistant',
      senderUserId: null,
      parts: [{ type: 'text', text: 'hi' }],
      attachments: [],
      usage: { modelId: 'm', effort: 'high' },
      inReplyTo: null,
      createdAt: new Date('2026-08-24T00:00:00.000Z'),
      revisedAt: null,
    };

    const dto = toSharedChatResponse({ id: 'chat-1', title: 'T' }, [message]);

    expect(Object.keys(dto.messages[0] ?? {}).sort()).toEqual([
      'createdAt',
      'id',
      'parts',
      'role',
      'seq',
    ]);
  });
});

describe('toChatMessageResponse — owner egress preserves stored parts', () => {
  it.each([
    ['user', null, true],
    ['user', 'owner-id', false],
    ['assistant', null, false],
    ['system', null, false],
    ['tool', null, false],
  ] as const)(
    'classifies %s with sender %s as host=%s',
    (role, senderUserId, host) => {
      const message: Message = {
        id: 'message-id',
        chatId: 'chat-id',
        seq: 1,
        role,
        senderUserId,
        parts: [],
        attachments: [],
        usage: null,
        inReplyTo: null,
        absorbedThroughSeq: null,
        revisedAt: null,
        createdAt: new Date('2026-11-12T00:00:00.000Z'),
      };

      expect(toChatMessageResponse(message).host).toBe(host);
    },
  );

  it('returns every stored part unchanged and in its persisted order', () => {
    const parts = [
      {
        type: 'data-context',
        data: {
          v: 1,
          producer: 'temporal',
          form: 'snapshot',
          text: '<system-reminder>Current time is fixed</system-reminder>',
          payload: { instant: '2026-08-25T04:13:39.795Z' },
        },
      },
      { type: 'text', text: 'the user message' },
      {
        type: 'reasoning',
        text: 'PRIVATE_REASONING',
        providerMetadata: { provider: 'PRIVATE_PROVIDER' },
      },
      {
        type: 'source-url',
        sourceId: 'PRIVATE_SOURCE',
        url: 'https://private.example/source',
      },
      {
        type: 'data-cap-notice',
        data: { stepsUsed: 8, maxSteps: 8 },
      },
      {
        type: 'tool-grep',
        toolCallId: 'call-grep',
        state: 'output-available',
        input: { pattern: 'token' },
        output: { status: 'success', content: '1: token' },
        outcome: 'success',
        artifact: 'artifact://grep-7',
      },
    ];

    const message: Message = {
      id: 'm-owner',
      chatId: 'chat-owner',
      seq: 7,
      absorbedThroughSeq: null,
      role: 'user',
      senderUserId: 'owner',
      parts,
      attachments: [],
      usage: { modelId: 'PRIVATE_MODEL', providerMetadata: 'PRIVATE_META' },
      inReplyTo: null,
      createdAt: new Date('2026-08-25T00:00:00.000Z'),
      revisedAt: null,
    };

    expect(toChatMessageResponse(message).parts).toEqual(parts);
  });

  it('omits a text part’s and a tool call’s provider metadata, keeping the rest', () => {
    const parts = [
      {
        type: 'text',
        text: 'the answer',
        providerMetadata: { openai: { itemId: 'msg_1' } },
      },
      {
        type: 'tool-grep',
        toolCallId: 'call-grep',
        state: 'output-available',
        input: { pattern: 'token' },
        output: { status: 'success', content: '1: token' },
        outcome: 'success',
        providerMetadata: { openai: { itemId: 'fc_1' } },
      },
      {
        type: 'tool-bash',
        toolCallId: 'call-bash',
        state: 'output-error',
        input: { command: 'build' },
        errorText: 'cancelled',
        outcome: 'cancelled',
        // The owner-visible cancellation marker is not provider metadata and
        // must survive the strip.
        resultProviderMetadata: { llame: { cancelled: true } },
      },
      {
        type: 'reasoning',
        text: 'think',
        providerMetadata: { anthropic: { signature: 'SIG' } },
      },
    ];

    const message: Message = {
      id: 'm-egress',
      chatId: 'chat-owner',
      seq: 8,
      absorbedThroughSeq: null,
      role: 'assistant',
      senderUserId: null,
      parts,
      attachments: [],
      usage: { modelId: 'm' },
      inReplyTo: null,
      createdAt: new Date('2026-08-25T00:00:00.000Z'),
      revisedAt: null,
    };

    expect(toChatMessageResponse(message).parts).toEqual([
      { type: 'text', text: 'the answer' },
      {
        type: 'tool-grep',
        toolCallId: 'call-grep',
        state: 'output-available',
        input: { pattern: 'token' },
        output: { status: 'success', content: '1: token' },
        outcome: 'success',
      },
      parts[2],
      parts[3],
    ]);
    // The stored row keeps what a later request replays.
    expect(parts[0]).toHaveProperty('providerMetadata');
    expect(parts[1]).toHaveProperty('providerMetadata');
  });

  it('omits a refused call’s SDK-only fields, keeping stead’s error', () => {
    const refused = {
      type: 'tool-ghost_tool',
      toolCallId: 'call-9',
      state: 'output-error',
      input: { q: 'x' },
      errorText: 'Tool "ghost_tool" is not available.',
      outcome: 'not_available',
      sdkRefusal: {
        errorText:
          "Model tried to call unavailable tool 'ghost_tool'. No tools are available.",
        input: { q: 'x' },
      },
    };

    const message: Message = {
      id: 'm-refused',
      chatId: 'chat-owner',
      seq: 9,
      absorbedThroughSeq: null,
      role: 'assistant',
      senderUserId: null,
      parts: [refused],
      attachments: [],
      usage: { modelId: 'm' },
      inReplyTo: null,
      createdAt: new Date('2026-08-25T00:00:00.000Z'),
      revisedAt: null,
    };

    expect(toChatMessageResponse(message).parts).toEqual([
      {
        type: 'tool-ghost_tool',
        toolCallId: 'call-9',
        state: 'output-error',
        input: { q: 'x' },
        // The owner still sees Stead's refusal, never the SDK's raw text.
        errorText: 'Tool "ghost_tool" is not available.',
        outcome: 'not_available',
      },
    ]);
    // The stored row keeps the SDK fields a later request replays.
    expect(refused).toHaveProperty('sdkRefusal');
  });

  it('omits retained read bytes from a tool part and a prompt-import entry, changing nothing else', () => {
    const retainedMedia = {
      mediaType: 'image/png',
      width: 1600,
      height: 900,
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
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

    const importsPart = {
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
              retainedMedia,
            },
          ],
        },
      },
    };

    const message: Message = {
      id: 'm-assistant',
      chatId: 'chat-owner',
      seq: 8,
      absorbedThroughSeq: null,
      role: 'assistant',
      senderUserId: null,
      parts: [toolPart, importsPart],
      attachments: [],
      usage: null,
      inReplyTo: 'm-owner',
      createdAt: new Date('2026-08-25T00:00:01.000Z'),
      revisedAt: null,
    };

    const response = toChatMessageResponse(message);

    expect(response.parts).toEqual([
      {
        type: 'tool-read',
        toolCallId: 'call-1',
        state: 'output-available',
        input: { path: '/work/shot.png' },
        output: toolPart.output,
      },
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
    ]);
    expect(JSON.stringify(response)).not.toContain(retainedMedia.data);
    // The stored row keeps its bytes: a later request replays them.
    expect(JSON.stringify(message)).toContain(retainedMedia.data);
  });
});

it('adds checkpoint boundary, payload summary, count, and usage stats to owner rows', () => {
  const message: Message & { absorbedMessageCount: number } = {
    id: 'm-checkpoint',
    chatId: 'chat-owner',
    seq: 8,
    role: 'checkpoint',
    absorbedThroughSeq: 7,
    senderUserId: null,
    parts: [createCompactionCheckpointPart('Summarized earlier turns.')],
    attachments: [],
    usage: {
      inputTokens: 7100,
      outputTokens: 128,
      modelId: 'system:openai:gpt-5.4-mini',
      effort: 'high',
    },
    inReplyTo: null,
    createdAt: new Date('2026-08-25T00:00:00.000Z'),
    revisedAt: null,
    absorbedMessageCount: 3,
  };

  expect(toChatMessageResponse(message)).toMatchObject({
    role: 'checkpoint',
    host: false,
    absorbedThroughSeq: 7,
    absorbedMessageCount: 3,
    summary: 'Summarized earlier turns.',
    stats: {
      beforeTokens: 7100,
      afterTokens: 128,
      modelId: 'system:openai:gpt-5.4-mini',
      effort: 'high',
    },
  });
});

describe('toSharedChatResponse — public-share egress allowlist (tool-calling-loop task 3.3)', () => {
  const fakeChat = {
    id: 'chat-1',
    title: 'Shared chat',
    workspaceRoot: '/srv/private-owner-workspace',
  };

  function fakeMessage(overrides: Partial<Message>): Message {
    return {
      id: 'm-1',
      chatId: 'chat-1',
      seq: 1,
      absorbedThroughSeq: null,
      role: 'assistant',
      senderUserId: overrides.role === 'user' ? 'owner-id' : null,
      parts: [],
      attachments: [],
      usage: null,
      revisedAt: null,
      inReplyTo: null,
      createdAt: new Date('2026-07-11T00:00:00.000Z'),
      ...overrides,
    };
  }

  it('omits the entire host row while retaining its visible assistant reply', () => {
    const host = fakeMessage({
      id: 'host-id',
      role: 'user',
      senderUserId: null,
      parts: [
        {
          type: 'data-context',
          data: {
            v: 1,
            producer: 'job',
            form: 'notice',
            runId: '11111111-1111-4111-8111-111111111111',
            payload: { job: 'job://bash-7', state: 'failed' },
            text: '<system-reminder>PRIVATE_JOB_OUTPUT</system-reminder>',
          },
        },
      ],
    });

    const reply = fakeMessage({
      id: 'reply-id',
      inReplyTo: host.id,
      parts: [{ type: 'text', text: 'Visible answer' }],
    });

    const response = toSharedChatResponse(fakeChat, [host, reply]);

    expect(response.messages.map((message) => message.id)).toEqual([
      'reply-id',
    ]);
    expect(JSON.stringify(response)).not.toContain('PRIVATE_JOB_OUTPUT');
  });

  it('omits the owner-only Workspace binding from the shared projection', () => {
    const dto = toSharedChatResponse(fakeChat, []);

    expect(dto).not.toHaveProperty('workspaceRoot');
    expect(Object.keys(dto).sort()).toEqual(['id', 'messages', 'title']);
  });

  it('strips tool-<name> parts from the public payload (never leaked to a share)', () => {
    const message = fakeMessage({
      parts: [
        {
          type: 'text',
          text: 'the visible answer',
          // A text part's opaque provider metadata is server-side plumbing
          // for a later request, never public share content (design A7).
          providerMetadata: { openai: { itemId: 'msg_1' } },
        },
        {
          type: 'tool-search_conversations',
          toolCallId: 'call-1',
          state: 'output-available',
          input: { query: 'budget' },
          output: { status: 'success', results: [] },
          providerMetadata: { openai: { itemId: 'fc_1' } },
        },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages).toHaveLength(1);
    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'the visible answer' },
    ]);
    expect(JSON.stringify(dto)).not.toContain('providerMetadata');
    expect(JSON.stringify(dto)).not.toContain('msg_1');
  });

  it('strips the temporal row, so a share discloses neither send times nor the instance timezone', () => {
    const message = fakeMessage({
      role: 'user',
      parts: [
        {
          type: 'data-context',
          data: {
            v: 1,
            producer: 'temporal',
            form: 'snapshot',
            text: '<system-reminder>PRIVATE_TIME_REMINDER</system-reminder>',
            runId: '11111111-2222-4333-8444-555555555555',
            payload: {
              instant: '2026-08-19T16:36:00.000Z',
              timeZone: 'Europe/Madrid',
            },
          },
        },
        { type: 'text', text: 'the visible question' },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'the visible question' },
    ]);
    expect(JSON.stringify(dto)).not.toContain('Europe/Madrid');
  });

  it('carries only text parts of a message with owner file parts', () => {
    const message = fakeMessage({
      role: 'user',
      parts: [
        { type: 'text', text: 'see this' },
        {
          type: 'file',
          mediaType: 'image/png',
          url: 'media://01920000-0000-7000-8000-00000000000a',
          filename: 'shot.png',
        },
      ],
    });

    const imageOnly = fakeMessage({
      id: 'm-2',
      seq: 2,
      role: 'user',
      parts: [
        {
          type: 'file',
          mediaType: 'image/png',
          url: 'media://01920000-0000-7000-8000-00000000000b',
        },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message, imageOnly]);

    expect(dto.messages.map(({ parts }) => parts)).toEqual([
      [{ type: 'text', text: 'see this' }],
      [],
    ]);
    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain('media://');
    expect(serialized).not.toContain('[image');
    expect(serialized).not.toContain('shot.png');
  });

  it('strips the data-cap-notice step-cap marker part from the public payload', () => {
    const message = fakeMessage({
      parts: [
        { type: 'text', text: 'answered with what it had' },
        { type: 'data-cap-notice', data: { stepsUsed: 8, maxSteps: 8 } },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'answered with what it had' },
    ]);
  });

  it('strips instructions items, so a share exposes neither loaded paths nor a denial', () => {
    // The chip's metadata is owner-only disclosure (design D9): a public
    // share keeps the model-visible text out along with every path, the
    // canonical target, and the denied list.
    const message = fakeMessage({
      parts: [
        {
          type: 'data-context',
          data: {
            v: 1,
            producer: 'instructions',
            form: 'notice',
            runId: '33333333-3333-4333-8333-333333333333',
            payload: {
              files: [
                {
                  path: '/srv/PRIVATE_OWNER_WORKSPACE/AGENTS.md',
                  canonicalPath: '/srv/PRIVATE_DOTFILES/AGENTS.md',
                  truncated: true,
                },
              ],
              denied: ['/srv/PRIVATE_DENIED_AGENTS.md'],
            },
            text: '<system-reminder>PRIVATE_INSTRUCTIONS_TEXT</system-reminder>',
          },
        },
        { type: 'text', text: 'the visible answer' },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'the visible answer' },
    ]);
    expect(JSON.stringify(dto)).not.toMatch(
      /PRIVATE_|canonicalPath|instructions|data-context|system-reminder/i,
    );
  });

  it('strips prompt-imports items, so a share exposes no locator, resolved path, omitted marker, or imported body', () => {
    // The chip's metadata is owner-only disclosure: a public share keeps the
    // model-visible text (which carries imported file bodies) out along with
    // every locator, resolved path, outcome, and omitted marker.
    const message = fakeMessage({
      role: 'user',
      parts: [
        {
          type: 'data-context',
          data: {
            v: 1,
            producer: 'prompt-imports',
            form: 'notice',
            runId: '44444444-4444-4444-8444-444444444444',
            payload: {
              imports: [
                {
                  locator: 'PRIVATE_LOCATOR.md',
                  resolved: '/srv/PRIVATE_RESOLVED/PRIVATE_LOCATOR.md',
                  outcome: 'imported',
                  truncated: true,
                },
                { locator: 'PRIVATE_DENIED.md', outcome: 'denied' },
              ],
              omitted: ['PRIVATE_OMITTED.md'],
            },
            text: '<system-reminder producer="prompt-imports" form="notice">PRIVATE_IMPORTED_BODY</system-reminder>',
          },
        },
        { type: 'text', text: 'the visible question' },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'the visible question' },
    ]);
    expect(JSON.stringify(dto)).not.toMatch(
      /PRIVATE_|prompt-imports|imports|resolved|omitted|data-context|system-reminder/i,
    );
  });

  it('strips model-switch metadata and every effective-context reference from public shares', () => {
    const message = fakeMessage({
      role: 'user',
      parts: [
        {
          type: 'data-context',
          data: {
            v: 1,
            producer: 'effective-context-change',
            form: 'notice',
            runId: '11111111-1111-4111-8111-111111111111',
            payload: {
              cause: 'model',
              fromModelId: 'PRIVATE_PREVIOUS_MODEL',
              toModelId: 'PRIVATE_TARGET_MODEL',
            },
          },
        },
        {
          type: 'data-context',
          data: {
            v: 1,
            producer: 'tool-availability',
            form: 'notice',
            runId: '22222222-2222-4222-8222-222222222222',
            payload: {
              kind: 'delta',
              added: [],
              removed: ['PRIVATE_REMOVED_TOOL'],
              unavailable: [
                {
                  id: 'PRIVATE_UNAVAILABLE_TOOL',
                  reason: 'source_disconnected',
                },
              ],
              becameUnavailable: [],
              nowAvailable: [],
              generatedReminderFixture: 'PRIVATE_AVAILABILITY_REMINDER',
            },
          },
        },
        {
          type: 'conversation-checkpoint',
          summary: 'PRIVATE_GENERATED_COMPACTION_SUMMARY',
        },
        { type: 'text', text: 'visible human text' },
      ],
      usage: {
        runId: '22222222-2222-4222-8222-222222222222',
        effectiveContext: 'PRIVATE_EFFECTIVE_PROMPT_AND_TOOLS',
      },
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'visible human text' },
    ]);
    expect(JSON.stringify(dto)).not.toMatch(
      /PRIVATE_|context-receipt|system-reminder|data-context|effective-context-change|tool-availability/i,
    );
  });

  it('strips a reasoning part and its opaque provider metadata from the public payload', () => {
    // The metadata is durable with the part (design D15) but stays private:
    // a public share sees neither the reasoning text nor the opaque values.
    const message = fakeMessage({
      parts: [
        {
          type: 'reasoning',
          text: 'PRIVATE_REASONING_TEXT',
          providerMetadata: {
            openai: {
              itemId: 'PRIVATE_ITEM_ID',
              reasoningEncryptedContent: 'PRIVATE_ENCRYPTED_CONTENT',
            },
          },
        },
        { type: 'text', text: 'visible answer' },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages[0].parts).toEqual([
      { type: 'text', text: 'visible answer' },
    ]);
    expect(JSON.stringify(dto)).not.toMatch(
      /PRIVATE_REASONING_TEXT|PRIVATE_ITEM_ID|PRIVATE_ENCRYPTED_CONTENT|providerMetadata/,
    );
  });

  it('a message with ONLY tool/cap-notice parts (no text) still appears, with an empty parts array', () => {
    const message = fakeMessage({
      parts: [
        {
          type: 'tool-search_conversations',
          toolCallId: 'call-1',
          state: 'output-error',
          input: { query: 'x' },
          errorText: 'not available',
        },
      ],
    });

    const dto = toSharedChatResponse(fakeChat, [message]);

    expect(dto.messages).toHaveLength(1);
    expect(dto.messages[0].parts).toEqual([]);
  });
});
