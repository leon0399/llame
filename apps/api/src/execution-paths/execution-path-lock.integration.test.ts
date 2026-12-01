import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import { TenantDbService } from '../db/tenant-db.service';
import { tryExecutionPathLock } from './execution-path-lock';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  throw new Error('Execution-path lock tests require TEST_DATABASE_URL');
}

describe('execution-path transaction locking', () => {
  let client: Sql;
  let tenants: TenantDbService;

  beforeAll(() => {
    client = postgres(databaseUrl, { max: 2 });
    tenants = new TenantDbService(drizzle({ client }));
  });

  afterAll(async () => {
    await client.end();
  });

  it('excludes the same Machine across owners and releases at transaction end', async () => {
    const machine = crypto.randomUUID();
    const entered = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<void>();

    const first = tenants.runAs('owner-a', async (tx) => {
      entered.resolve(await tryExecutionPathLock(tx, machine));
      await release.promise;
    });

    void first.catch(entered.reject);

    try {
      expect(await entered.promise).toBe(true);

      const competing = await tenants.runAs('owner-b', async (tx) => ({
        same: await tryExecutionPathLock(tx, machine.toUpperCase()),
        different: await tryExecutionPathLock(tx, crypto.randomUUID()),
      }));

      expect(competing).toEqual({ same: false, different: true });
    } finally {
      release.resolve();
      await first;
    }

    await expect(
      tenants.runAs('owner-b', (tx) => tryExecutionPathLock(tx, machine)),
    ).resolves.toBe(true);
  });
});
