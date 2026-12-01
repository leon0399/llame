import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import {
  checkoutRemovalOperations,
  checkouts,
  repositories,
  users,
} from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import { RemovalOperationsRepository } from './removal-operations.repository';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl)
  throw new Error('Removal operation tests require TEST_DATABASE_URL');

describe('durable removal operations', () => {
  let client: Sql;
  let tenants: TenantDbService;
  const ownerUserId = crypto.randomUUID();
  const repositoryId = crypto.randomUUID();
  const mainId = crypto.randomUUID();
  const checkoutId = crypto.randomUUID();
  const otherCheckoutId = crypto.randomUUID();
  const machineInstanceId = crypto.randomUUID();

  const input = {
    id: crypto.randomUUID(),
    ownerUserId,
    checkoutId,
    machineName: 'fixture',
    machineInstanceId,
    canonicalPath: '/fixture/linked',
    force: true,
  };

  beforeAll(async () => {
    client = postgres(databaseUrl, { max: 2 });
    tenants = new TenantDbService(drizzle({ client }));
    await drizzle({ client })
      .insert(users)
      .values({ id: ownerUserId, name: 'Removal fixture' });
    await tenants.runAs(ownerUserId, async (tx) => {
      await tx.insert(repositories).values({
        id: repositoryId,
        ownerUserId,
        displayName: 'Removal fixture',
      });
      await tx.insert(checkouts).values([
        {
          id: mainId,
          ownerUserId,
          repositoryId,
          executorId: 'fixture',
          path: '/fixture/main',
          kind: 'main',
          origin: 'registered',
        },
        {
          id: checkoutId,
          ownerUserId,
          repositoryId,
          executorId: 'fixture',
          path: '/fixture/linked',
          kind: 'worktree',
          parentCheckoutId: mainId,
          origin: 'registered',
        },
      ]);
      await tx.insert(checkouts).values({
        id: otherCheckoutId,
        ownerUserId,
        repositoryId,
        executorId: 'fixture',
        path: '/other',
        kind: 'worktree',
        parentCheckoutId: mainId,
        origin: 'registered',
      });
    });
  });

  afterEach(async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx.delete(checkoutRemovalOperations),
    );
  });
  afterAll(async () => {
    await drizzle({ client }).delete(users).where(eq(users.id, ownerUserId));
    await client.end();
  });

  const rows = () =>
    tenants.runAs(ownerUserId, (tx) =>
      tx.select().from(checkoutRemovalOperations),
    );

  const reserve = (override: Partial<typeof input> = {}) =>
    tenants.runAs(ownerUserId, (tx) =>
      new RemovalOperationsRepository(tx).reserve({ ...input, ...override }),
    );

  it('persists pending protection before a daemon acknowledgement exists', async () => {
    await reserve();
    expect(await rows()).toMatchObject([
      { ...input, state: 'pending', daemonEpoch: null, evidenceId: null },
    ]);
  });

  it('seals only a pending operation with matching Machine identity', async () => {
    await reserve();

    const acknowledgement = {
      id: input.id,
      ownerUserId,
      machineInstanceId,
      daemonEpoch: crypto.randomUUID(),
      evidenceId: crypto.randomUUID(),
    };

    await tenants.runAs(ownerUserId, (tx) =>
      new RemovalOperationsRepository(tx).seal(acknowledgement),
    );
    expect(await rows()).toMatchObject([
      { ...acknowledgement, state: 'sealed' },
    ]);
    await expect(
      tenants.runAs(ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).seal(acknowledgement),
      ),
    ).rejects.toThrow('Worktree removal protection conflict');
  });

  it('refuses a main checkout and a mismatched Machine', async () => {
    await expect(reserve({ checkoutId: mainId })).rejects.toThrow(
      'Worktree removal protection conflict',
    );
    await expect(reserve({ machineName: 'different' })).rejects.toThrow(
      'Worktree removal protection conflict',
    );
    expect(await rows()).toEqual([]);
  });

  it('hides another owners checkout', async () => {
    await expect(
      tenants.runAs('foreign-owner', (tx) =>
        new RemovalOperationsRepository(tx).reserve({
          ...input,
          ownerUserId: 'foreign-owner',
        }),
      ),
    ).rejects.toThrow('Worktree removal protection conflict');
    expect(await rows()).toEqual([]);
  });

  it('refuses a reservation for a different path than its checkout', async () => {
    await expect(reserve({ canonicalPath: '/different' })).rejects.toThrow(
      'Worktree removal protection conflict',
    );
    expect(await rows()).toEqual([]);
  });

  it('binds a Machine locator to its decoded canonical path', async () => {
    await tenants.runAs(ownerUserId, (tx) =>
      tx
        .update(checkouts)
        .set({ path: 'machine://fixture/fixture/linked' })
        .where(eq(checkouts.id, checkoutId)),
    );

    try {
      await reserve();
      expect(await rows()).toMatchObject([
        { canonicalPath: '/fixture/linked' },
      ]);
    } finally {
      await tenants.runAs(ownerUserId, (tx) =>
        tx
          .update(checkouts)
          .set({ path: input.canonicalPath })
          .where(eq(checkouts.id, checkoutId)),
      );
    }
  });

  it('preserves pending protection when sealing names another Machine', async () => {
    await reserve();
    await expect(
      tenants.runAs(ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).seal({
          id: input.id,
          ownerUserId,
          machineInstanceId: crypto.randomUUID(),
          daemonEpoch: crypto.randomUUID(),
          evidenceId: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow('Worktree removal protection conflict');
    expect(await rows()).toMatchObject([
      { state: 'pending', daemonEpoch: null },
    ]);
  });

  it('rolls back a conflicting reservation without erasing existing protection', async () => {
    const otherId = crypto.randomUUID();
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(checkoutRemovalOperations).values({
        ...input,
        id: otherId,
        checkoutId: otherCheckoutId,
        canonicalPath: '/fixture',
      }),
    );
    await expect(reserve()).rejects.toThrow(
      'Worktree removal protection conflict',
    );
    expect(await rows()).toMatchObject([{ id: otherId, state: 'pending' }]);
    expect(await rows()).toHaveLength(1);
  });

  it('retains pending protection when final sealing cannot prove the current epoch', async () => {
    await reserve();
    await tenants.runAs(ownerUserId, (tx) =>
      tx.insert(checkoutRemovalOperations).values({
        ...input,
        id: crypto.randomUUID(),
        checkoutId: otherCheckoutId,
        canonicalPath: '/unrelated',
        state: 'unknown',
      }),
    );
    await expect(
      tenants.runAs(ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).seal({
          id: input.id,
          ownerUserId,
          machineInstanceId,
          daemonEpoch: crypto.randomUUID(),
          evidenceId: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow('Worktree removal protection conflict');
    const records = await rows();
    expect(records.find((row) => row.id === input.id)).toMatchObject({
      state: 'pending',
      daemonEpoch: null,
      evidenceId: null,
    });
    expect(records).toHaveLength(2);
  });

  it('retains unknown and incomplete outcomes, and never resurrects a terminal operation', async () => {
    await reserve();
    const identity = { id: input.id, ownerUserId, machineInstanceId };

    for (const state of ['unknown', 'incomplete', 'failed'] as const) {
      await tenants.runAs(ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).recordOutcome({
          ...identity,
          state,
        }),
      );
      const [record] = await rows();
      expect(record?.state).toBe(state);

      if (state === 'failed') expect(record?.completedAt).toBeInstanceOf(Date);
      else expect(record?.completedAt).toBeNull();
    }

    await expect(
      tenants.runAs(ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).recordOutcome({
          ...identity,
          state: 'unknown',
        }),
      ),
    ).rejects.toThrow('Worktree removal protection conflict');
    expect(await rows()).toMatchObject([{ state: 'failed' }]);
  });
});
