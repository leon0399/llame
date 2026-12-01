import { drizzle } from 'drizzle-orm/postgres-js';
import { Writable } from 'node:stream';

import { TenantDbService, type Db } from '../db/tenant-db.service';
import { asDouble } from '../testing/support';
import { localMachineConnector } from '../testing/local-machine';
import { type CheckoutRegistrationService } from './checkout-registration.service';
import { type CheckoutInventoryService } from './checkout-inventory.service';
import { CheckoutsController } from './checkouts.controller';
import { type CheckoutSummary, CheckoutsService } from './checkouts.service';
import { type CheckoutResponse, toCheckoutResponse } from './dto/checkouts.dto';
import { type ChatStreamResponse } from '../chats/chat-stream-response';
import { WorktreeRemovalService } from './worktree-removal.service';

const summary: CheckoutSummary = {
  id: '0b6f5499-dde4-43cf-89fe-037998a0fe64',
  ownerUserId: 'owner-a',
  repositoryId: '1b6f5499-dde4-43cf-89fe-037998a0fe64',
  executorId: 'local-exec',
  path: '/home/me/llame',
  kind: 'main',
  parentCheckoutId: null,
  branch: 'main',
  origin: 'registered',
  worktreeBase: '/srv/worktrees',
  createdAt: new Date('2026-10-24T00:00:00.000Z'),
  updatedAt: new Date('2026-10-24T00:00:00.000Z'),
  chatIds: ['chat-a', 'chat-b'],
  leaseChatId: 'chat-c',
  removalState: null,
};

const response: CheckoutResponse = {
  id: summary.id,
  repositoryId: summary.repositoryId,
  executorId: summary.executorId,
  path: summary.path,
  kind: summary.kind,
  parentCheckoutId: summary.parentCheckoutId,
  branch: summary.branch,
  origin: summary.origin,
  worktreeBase: summary.worktreeBase,
  chatIds: ['chat-a', 'chat-b'],
  leaseChatId: summary.leaseChatId,
  removalState: summary.removalState,
  createdAt: summary.createdAt,
  updatedAt: summary.updatedAt,
};

/**
 * The service's registration dependency: every route under test is spied on
 * the service itself, so this member is never reached. The class carries
 * injected private state, so a structural object cannot name its type.
 */
function unusedRegistration(): CheckoutRegistrationService {
  // SAFETY: no test in this file reaches `register`; the controller tests spy
  // the service method they exercise instead.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  return { register: vi.fn() } as never;
}

/**
 * The removal service's own gate never runs in this file, so a stub that records
 * the forwarded call stands in for it. The class carries injected private state,
 * so a structural object cannot name its type.
 */
function worktrees(remove: () => Promise<void>): WorktreeRemovalService {
  // SAFETY: the controller only calls `remove`, which the stub supplies.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  return { remove } as never;
}

function requestResponse(): ChatStreamResponse {
  const writable = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });

  Object.assign(writable, {
    destroyed: false,
    headersSent: false,
    status: () => writable,
    setHeader: () => writable,
  });

  return asDouble<ChatStreamResponse>(writable);
}

// The controller is a mapping layer: each route forwards the verified user and
// its inputs to one service call, and hands back the row's public shape.
// `ownerUserId` is not part of that shape, so the mapping cannot leak an owner.
function makeController(
  inventory: Pick<CheckoutInventoryService, 'read'> = {
    read: vi.fn<CheckoutInventoryService['read']>(),
  },
) {
  const db: Db = drizzle.mock();

  const tenantDb = new TenantDbService({
    transaction: async <T>(callback: (tx: Db) => Promise<T>) => callback(db),
  });

  const service = new CheckoutsService(
    tenantDb,
    unusedRegistration(),
    localMachineConnector({ name: 'local-exec' }),
  );

  const register = vi.spyOn(service, 'register').mockResolvedValue(summary);

  const listCheckouts = vi
    .spyOn(service, 'listCheckouts')
    .mockResolvedValue([summary]);

  const setWorktreeBase = vi
    .spyOn(service, 'setWorktreeBase')
    .mockResolvedValue(summary);

  const deleteCheckout = vi
    .spyOn(service, 'deleteCheckout')
    .mockResolvedValue(undefined);

  const remove = vi.fn().mockResolvedValue(undefined);

  return {
    controller: new CheckoutsController(service, worktrees(remove), inventory),
    register,
    listCheckouts,
    setWorktreeBase,
    deleteCheckout,
    remove,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CheckoutsController', () => {
  it('registers with the verified user and maps the response', async () => {
    const { controller, register } = makeController();

    await expect(
      controller.registerCheckout('owner-a', { path: '/home/me/llame' }),
    ).resolves.toEqual(response);

    expect(register).toHaveBeenCalledWith('owner-a', {
      path: '/home/me/llame',
    });
  });

  it('lists with the verified user, the query filter, and maps every row', async () => {
    const second = { ...summary, id: '4b6f5499-dde4-43cf-89fe-037998a0fe64' };

    // The mapped row is spelled out rather than spread: `CheckoutResponse` is a
    // class, and a spread would drop its prototype.
    const secondResponse: CheckoutResponse = {
      id: second.id,
      repositoryId: response.repositoryId,
      executorId: response.executorId,
      path: response.path,
      kind: response.kind,
      parentCheckoutId: response.parentCheckoutId,
      branch: response.branch,
      origin: response.origin,
      worktreeBase: response.worktreeBase,
      chatIds: response.chatIds,
      leaseChatId: response.leaseChatId,
      removalState: response.removalState,
      createdAt: response.createdAt,
      updatedAt: response.updatedAt,
    };

    const { controller, listCheckouts } = makeController();
    listCheckouts.mockResolvedValue([summary, second]);

    await expect(
      controller.listCheckouts('owner-a', {
        repositoryId: summary.repositoryId,
      }),
    ).resolves.toEqual([response, secondResponse]);

    expect(listCheckouts).toHaveBeenCalledWith('owner-a', summary.repositoryId);
  });

  it('updates the worktree base with the verified user and the body value', async () => {
    const { controller, setWorktreeBase } = makeController();

    await expect(
      controller.updateCheckout('owner-a', summary.id, {
        worktreeBase: '/srv/worktrees',
      }),
    ).resolves.toEqual(response);

    expect(setWorktreeBase).toHaveBeenCalledWith(
      'owner-a',
      summary.id,
      '/srv/worktrees',
    );
  });

  it('removes a worktree through the removal service and answers no body', async () => {
    const { controller, remove } = makeController();

    await expect(
      controller.removeCheckoutWorktree('owner-a', summary.id),
    ).resolves.toBeUndefined();

    expect(remove).toHaveBeenCalledWith('owner-a', summary.id, false);
  });

  it('forwards only an explicit true force query', async () => {
    const { controller, remove } = makeController();
    await controller.removeCheckoutWorktree('owner-a', summary.id, 'true');
    expect(remove).toHaveBeenCalledWith('owner-a', summary.id, true);
  });

  it('rejects repeated force values before calling removal', async () => {
    const { controller, remove } = makeController();
    await expect(
      controller.removeCheckoutWorktree('owner-a', summary.id, [
        'true',
        'false',
      ]),
    ).rejects.toThrow('force must be a single true or false query parameter.');
    expect(remove).not.toHaveBeenCalled();
  });

  it('deletes the row through the service and answers no body', async () => {
    const { controller, deleteCheckout } = makeController();

    await expect(
      controller.deleteCheckout('owner-a', summary.id),
    ).resolves.toBeUndefined();

    expect(deleteCheckout).toHaveBeenCalledWith('owner-a', summary.id);
  });

  it('reads one worktree inventory with the verified user and request signal', async () => {
    const ownerMetadata = {
      id: response.id,
      repositoryId: response.repositoryId,
      executorId: response.executorId,
      path: response.path,
      kind: response.kind,
      parentCheckoutId: response.parentCheckoutId,
      chatIds: response.chatIds,
      leaseChatId: response.leaseChatId,
      removalState: response.removalState,
    };

    const read = vi.fn<CheckoutInventoryService['read']>().mockResolvedValue({
      main: {
        kind: 'registered',
        checkout: ownerMetadata,
        observation: {
          state: 'observed',
          path: response.path,
          branch: 'main',
          head: 'a'.repeat(40),
          locked: false,
          prunable: false,
          pathState: 'present',
        },
      },
      entries: [],
      mainRoot: response.path,
      observedAt: '2026-11-30T12:00:00.000Z',
      expiresAt: '2026-11-30T12:00:05.000Z',
      complete: true,
    });

    const { controller } = makeController({ read });

    await expect(
      controller.listCheckoutWorktrees(
        'owner-a',
        summary.id,
        requestResponse(),
      ),
    ).resolves.toMatchObject({ mainRoot: response.path, complete: true });
    expect(read).toHaveBeenCalledOnce();
    const call = read.mock.calls[0];

    expect(call?.[0]).toBe('owner-a');
    expect(call?.[1]).toBe(summary.id);
    expect(call?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('does not inspect a checkout after the response has disconnected', async () => {
    const read = vi.fn<CheckoutInventoryService['read']>();
    const { controller } = makeController({ read });
    const httpResponse = requestResponse();
    httpResponse.destroy();

    await expect(
      controller.listCheckoutWorktrees('owner-a', summary.id, httpResponse),
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(httpResponse.listenerCount('close')).toBe(0);
  });

  it('propagates inventory failure while the response remains connected', async () => {
    const failure = new Error('Inventory unavailable');

    const read = vi
      .fn<CheckoutInventoryService['read']>()
      .mockRejectedValue(failure);

    const { controller } = makeController({ read });
    const httpResponse = requestResponse();

    await expect(
      controller.listCheckoutWorktrees('owner-a', summary.id, httpResponse),
    ).rejects.toBe(failure);
    expect(httpResponse.listenerCount('close')).toBe(0);
  });

  it('suppresses an inventory failure after disconnect and removes its listener', async () => {
    const httpResponse = requestResponse();

    const read = vi
      .fn<CheckoutInventoryService['read']>()
      .mockImplementation(() => {
        httpResponse.emit('close');

        return Promise.reject(new Error('Cancelled inventory'));
      });

    const { controller } = makeController({ read });

    await expect(
      controller.listCheckoutWorktrees('owner-a', summary.id, httpResponse),
    ).resolves.toBeUndefined();
    expect(read.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(httpResponse.listenerCount('close')).toBe(0);
  });
});

describe('toCheckoutResponse', () => {
  it('passes every row field through and copies the chat ids', () => {
    expect(toCheckoutResponse(summary)).toEqual(response);
  });

  it('copies chatIds into a fresh array', () => {
    // The summary's array is readonly and shared with the row it came from, so
    // the response must not hand a caller that reference.
    expect(toCheckoutResponse(summary).chatIds).not.toBe(summary.chatIds);
    expect(toCheckoutResponse(summary).chatIds).toEqual(['chat-a', 'chat-b']);
  });
});
