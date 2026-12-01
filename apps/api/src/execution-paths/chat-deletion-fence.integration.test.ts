import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import { ChatsRepository } from '../chats/chats-repository';
import { chats, executionPathUses, runs, users } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import {
  assertChatPathsSettled,
  listSettledChatPaths,
} from './chat-deletion-fence';
import { tryExecutionPathLock } from './execution-path-lock';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl)
  throw new Error('Chat path deletion tests require TEST_DATABASE_URL');

describe('Chat execution-path retention', () => {
  let client: Sql;
  let tenants: TenantDbService;
  const ownerUserId = crypto.randomUUID();
  const chatId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const useId = crypto.randomUUID();
  const machineInstanceId = crypto.randomUUID();

  beforeAll(async () => {
    client = postgres(databaseUrl, { max: 2 });
    tenants = new TenantDbService(drizzle({ client }));
    await drizzle({ client })
      .insert(users)
      .values({ id: ownerUserId, name: 'Chat path fixture' });
    await tenants.runAs(ownerUserId, async (tx) => {
      await tx.insert(chats).values({ id: chatId, ownerUserId });
      await tx.insert(runs).values({
        id: runId,
        chatId,
        userId: ownerUserId,
        modelId: 'fixture',
        selector: 'fixture',
        status: 'completed',
      });
    });
  });

  afterEach(async () => {
    await tenants.runAs(ownerUserId, async (tx) => {
      await tx.delete(executionPathUses);
      await tx
        .update(runs)
        .set({ status: 'completed' })
        .where(eq(runs.id, runId));
    });
  });
  afterAll(async () => {
    await drizzle({ client }).delete(users).where(eq(users.id, ownerUserId));
    await client.end();
  });

  const protect = () =>
    tenants.runAs(ownerUserId, async (tx) => {
      await new ChatsRepository(tx).lock(chatId, ownerUserId);
      await assertChatPathsSettled(tx, ownerUserId, chatId);
    });

  it.each(['pending', 'admitted', 'unknown'] as const)(
    'retains a terminal Runs %s native use',
    async (state) => {
      await tenants.runAs(ownerUserId, (tx) =>
        tx.insert(executionPathUses).values({
          id: useId,
          ownerUserId,
          runId,
          kind: 'native_attempt',
          toolCallId: 'call',
          machineName: 'fixture',
          machineInstanceId,
          canonicalPath: '/fixture',
          state,
          daemonEpoch: crypto.randomUUID(),
          evidenceId: crypto.randomUUID(),
        }),
      );
      await expect(protect()).rejects.toThrow(
        'The Chat has execution paths whose settlement is unconfirmed.',
      );
      expect(
        await tenants.runAs(ownerUserId, (tx) =>
          tx.select().from(executionPathUses),
        ),
      ).toMatchObject([{ id: useId, state }]);
    },
  );

  it('refuses deletion while its Run is still active', async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx
        .update(runs)
        .set({ status: 'running_model' })
        .where(eq(runs.id, runId)),
    );
    await expect(protect()).rejects.toThrow(
      'The Chat has a Run that has not stopped.',
    );
  });

  it('cleans only confirmed settled uses before the Chat cascade', async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(executionPathUses).values({
        id: useId,
        ownerUserId,
        runId,
        kind: 'run_root',
        machineName: 'fixture',
        machineInstanceId,
        canonicalPath: '/fixture',
        state: 'settled',
        settledAt: new Date(),
      }),
    );
    await protect();
    expect(
      await tenants.runAs(ownerUserId, (tx) =>
        tx.select().from(executionPathUses),
      ),
    ).toEqual([]);
  });

  it('fences a settled Chat-creation use without a Run', async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(executionPathUses).values({
        id: useId,
        ownerUserId,
        runId: null,
        chatId,
        kind: 'chat_creation',
        machineName: 'fixture',
        machineInstanceId,
        canonicalPath: '/fixture/creation',
        state: 'settled',
        settledAt: new Date(),
      }),
    );

    const settled = await tenants.runAs(ownerUserId, (tx) =>
      listSettledChatPaths(tx, ownerUserId, chatId),
    );

    expect(settled).toMatchObject([
      { useId, machineName: 'fixture', ack: null },
    ]);
    await protect();
    expect(
      await tenants.runAs(ownerUserId, (tx) =>
        tx.select().from(executionPathUses),
      ),
    ).toEqual([]);
  });

  it('requires private release confirmation before deleting an acknowledged use', async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(executionPathUses).values({
        id: useId,
        ownerUserId,
        runId,
        kind: 'run_root',
        machineName: 'fixture',
        machineInstanceId,
        canonicalPath: '/fixture',
        state: 'settled',
        settledAt: new Date(),
        daemonEpoch: crypto.randomUUID(),
        evidenceId: crypto.randomUUID(),
      }),
    );

    const settled = await tenants.runAs(ownerUserId, (tx) =>
      listSettledChatPaths(tx, ownerUserId, chatId),
    );

    expect(settled).toHaveLength(1);
    await expect(
      tenants.runAs(ownerUserId, (tx) =>
        assertChatPathsSettled(tx, ownerUserId, chatId),
      ),
    ).rejects.toThrow('settlement is unconfirmed');

    await tenants.runAs(ownerUserId, (tx) =>
      assertChatPathsSettled(tx, ownerUserId, chatId, new Set([useId])),
    );
    expect(
      await tenants.runAs(ownerUserId, (tx) =>
        tx.select().from(executionPathUses),
      ),
    ).toEqual([]);
  });

  it('preserves a newly settled acknowledged use outside the release safelist', async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(executionPathUses).values([
        {
          id: first,
          ownerUserId,
          runId,
          kind: 'run_root',
          machineName: 'fixture',
          machineInstanceId,
          canonicalPath: '/fixture/a',
          state: 'settled',
          settledAt: new Date(),
          daemonEpoch: crypto.randomUUID(),
          evidenceId: crypto.randomUUID(),
        },
        {
          id: second,
          ownerUserId,
          runId,
          kind: 'run_root',
          machineName: 'fixture',
          machineInstanceId,
          canonicalPath: '/fixture/b',
          state: 'settled',
          settledAt: new Date(),
          daemonEpoch: crypto.randomUUID(),
          evidenceId: crypto.randomUUID(),
        },
      ]),
    );
    await expect(
      tenants.runAs(ownerUserId, (tx) =>
        assertChatPathsSettled(tx, ownerUserId, chatId, new Set([first])),
      ),
    ).rejects.toThrow('settlement is unconfirmed');
    expect(
      await tenants.runAs(ownerUserId, (tx) =>
        tx.select().from(executionPathUses),
      ),
    ).toHaveLength(2);
  });

  it('refuses a busy Machine fence without erasing settled evidence', async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(executionPathUses).values({
        id: useId,
        ownerUserId,
        runId,
        kind: 'run_root',
        machineName: 'fixture',
        machineInstanceId,
        canonicalPath: '/fixture',
        state: 'settled',
        settledAt: new Date(),
      }),
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const holding = tenants.runAs('other-owner', async (tx) => {
      expect(await tryExecutionPathLock(tx, machineInstanceId)).toBe(true);
      entered.resolve();
      await release.promise;
    });

    void holding.catch(entered.reject);

    try {
      await entered.promise;
      await expect(protect()).rejects.toThrow(
        'The Chat execution paths are busy. Retry deletion.',
      );
    } finally {
      release.resolve();
      await holding;
    }

    expect(
      await tenants.runAs(ownerUserId, (tx) =>
        tx.select().from(executionPathUses),
      ),
    ).toHaveLength(1);
  });

  it('serializes a new Run against the final Chat deletion fence', async () => {
    const deletingChat = crypto.randomUUID();
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(chats).values({ id: deletingChat, ownerUserId }),
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const deleting = tenants.runAs(ownerUserId, async (tx) => {
      const repository = new ChatsRepository(tx);
      await repository.lock(deletingChat, ownerUserId);
      await assertChatPathsSettled(tx, ownerUserId, deletingChat);
      entered.resolve();
      await release.promise;
      await repository.deleteById(deletingChat, ownerUserId);
    });

    void deleting.catch(entered.reject);

    const createRun = () =>
      tenants.runAs(ownerUserId, async (tx) => {
        await tx.execute(sql`select set_config('lock_timeout', '100ms', true)`);
        await tx.insert(runs).values({
          id: crypto.randomUUID(),
          chatId: deletingChat,
          userId: ownerUserId,
          modelId: 'fixture',
          selector: 'fixture',
          status: 'queued',
        });
      });

    try {
      await entered.promise;
      await expect(createRun()).rejects.toMatchObject({
        cause: { code: '55P03' },
      });
    } finally {
      release.resolve();
      await deleting;
    }

    await expect(createRun()).rejects.toMatchObject({
      cause: { code: '42501' },
    });
  });

  it('neither blocks on nor erases another owners unrelated protection', async () => {
    const foreignOwner = crypto.randomUUID();
    const foreignChat = crypto.randomUUID();
    const foreignRun = crypto.randomUUID();
    const foreignUse = crypto.randomUUID();
    await drizzle({ client })
      .insert(users)
      .values({ id: foreignOwner, name: 'Foreign path fixture' });

    try {
      await tenants.runAs(foreignOwner, async (tx) => {
        await tx
          .insert(chats)
          .values({ id: foreignChat, ownerUserId: foreignOwner });
        await tx.insert(runs).values({
          id: foreignRun,
          chatId: foreignChat,
          userId: foreignOwner,
          modelId: 'fixture',
          selector: 'fixture',
          status: 'completed',
        });
        await tx.insert(executionPathUses).values({
          id: foreignUse,
          ownerUserId: foreignOwner,
          runId: foreignRun,
          kind: 'run_root',
          machineName: 'fixture',
          machineInstanceId,
          canonicalPath: '/private/foreign',
          state: 'unknown',
        });
      });
      await protect();
      expect(
        await tenants.runAs(foreignOwner, (tx) =>
          tx.select().from(executionPathUses),
        ),
      ).toMatchObject([{ id: foreignUse, state: 'unknown' }]);
    } finally {
      await tenants.runAs(foreignOwner, (tx) => tx.delete(executionPathUses));
      await drizzle({ client }).delete(users).where(eq(users.id, foreignOwner));
    }
  });
});
