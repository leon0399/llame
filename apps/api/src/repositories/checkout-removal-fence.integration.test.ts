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
import {
  lockCheckoutForRemoval,
  prepareCheckoutUnregister,
} from './checkout-removal-fence';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl)
  throw new Error('Checkout fence tests require TEST_DATABASE_URL');

describe('checkout removal fence', () => {
  let client: Sql;
  let tenants: TenantDbService;
  const owner = crypto.randomUUID();
  const repositoryId = crypto.randomUUID();
  const checkoutId = crypto.randomUUID();
  const operationId = crypto.randomUUID();

  beforeAll(async () => {
    client = postgres(databaseUrl, { max: 2 });
    tenants = new TenantDbService(drizzle({ client }));
    await drizzle({ client })
      .insert(users)
      .values({ id: owner, name: 'Fence fixture' });
    await tenants.runAs(owner, async (tx) => {
      await tx.insert(repositories).values({
        id: repositoryId,
        ownerUserId: owner,
        displayName: 'Fence fixture',
      });
      await tx.insert(checkouts).values({
        id: checkoutId,
        ownerUserId: owner,
        repositoryId,
        executorId: 'offline',
        path: '/fixture',
        kind: 'main',
        origin: 'registered',
      });
    });
  });

  afterEach(async () => {
    await tenants.runAs(owner, (tx) => tx.delete(checkoutRemovalOperations));
  });

  afterAll(async () => {
    await drizzle({ client }).delete(users).where(eq(users.id, owner));
    await client.end();
  });

  it('hides foreign and absent checkouts', async () => {
    expect(
      await tenants.runAs('another-owner', (tx) =>
        prepareCheckoutUnregister(tx, 'another-owner', checkoutId),
      ),
    ).toBe('not_found');
    expect(
      await tenants.runAs(owner, (tx) =>
        prepareCheckoutUnregister(tx, owner, crypto.randomUUID()),
      ),
    ).toBe('not_found');
  });

  it.each(['pending', 'sealed', 'unknown', 'incomplete'] as const)(
    'retains a %s removal',
    async (state) => {
      await tenants.runAs(owner, async (tx) => {
        await tx.insert(checkoutRemovalOperations).values({
          id: operationId,
          ownerUserId: owner,
          checkoutId,
          machineName: 'offline',
          machineInstanceId: crypto.randomUUID(),
          canonicalPath: '/fixture',
          force: false,
          state,
          daemonEpoch: crypto.randomUUID(),
          evidenceId: crypto.randomUUID(),
        });
      });
      expect(
        await tenants.runAs(owner, (tx) =>
          prepareCheckoutUnregister(tx, owner, checkoutId),
        ),
      ).toBe('protected');

      const rows = await tenants.runAs(owner, (tx) =>
        tx.select().from(checkoutRemovalOperations),
      );

      expect(rows[0]?.checkoutId).toBe(checkoutId);
    },
  );

  it.each(['succeeded', 'failed'] as const)(
    'detaches a %s operation without losing its audit record',
    async (state) => {
      await tenants.runAs(owner, async (tx) => {
        await tx.insert(checkoutRemovalOperations).values({
          id: operationId,
          ownerUserId: owner,
          checkoutId,
          machineName: 'offline',
          machineInstanceId: crypto.randomUUID(),
          canonicalPath: '/fixture',
          force: false,
          state,
          completedAt: new Date(),
        });
      });
      expect(
        await tenants.runAs(owner, (tx) =>
          prepareCheckoutUnregister(tx, owner, checkoutId),
        ),
      ).toBe('ready');

      const rows = await tenants.runAs(owner, (tx) =>
        tx.select().from(checkoutRemovalOperations),
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: operationId,
        checkoutId: null,
        canonicalPath: '/fixture',
        state,
      });
    },
  );

  it('allows an offline checkout with no removal record', async () => {
    expect(
      await tenants.runAs(owner, (tx) =>
        prepareCheckoutUnregister(tx, owner, checkoutId),
      ),
    ).toBe('ready');
  });

  it('holds the same row fence for reservation and unregister', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const reservation = tenants.runAs(owner, async (tx) => {
      expect(await lockCheckoutForRemoval(tx, owner, checkoutId)).toBeDefined();
      await tx.insert(checkoutRemovalOperations).values({
        id: operationId,
        ownerUserId: owner,
        checkoutId,
        machineName: 'offline',
        machineInstanceId: crypto.randomUUID(),
        canonicalPath: '/fixture',
        force: false,
      });
      entered.resolve();
      await release.promise;
    });

    void reservation.catch(entered.reject);

    try {
      await entered.promise;
      await expect(
        tenants.runAs(owner, (tx) =>
          tx
            .select()
            .from(checkouts)
            .where(eq(checkouts.id, checkoutId))
            .for('update', { noWait: true }),
        ),
      ).rejects.toMatchObject({ cause: { code: '55P03' } });
    } finally {
      release.resolve();
      await reservation;
    }

    expect(
      await tenants.runAs(owner, (tx) =>
        prepareCheckoutUnregister(tx, owner, checkoutId),
      ),
    ).toBe('protected');
  });

  it('keeps the unregister fence until its transaction ends', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const unregister = tenants.runAs(owner, async (tx) => {
      expect(await prepareCheckoutUnregister(tx, owner, checkoutId)).toBe(
        'ready',
      );
      entered.resolve();
      await release.promise;
    });

    void unregister.catch(entered.reject);

    try {
      await entered.promise;
      await expect(
        tenants.runAs(owner, (tx) =>
          tx
            .select()
            .from(checkouts)
            .where(eq(checkouts.id, checkoutId))
            .for('update', { noWait: true }),
        ),
      ).rejects.toMatchObject({ cause: { code: '55P03' } });
    } finally {
      release.resolve();
      await unregister;
    }

    expect(
      await tenants.runAs(owner, (tx) =>
        lockCheckoutForRemoval(tx, owner, checkoutId),
      ),
    ).toBeDefined();
  });
});
