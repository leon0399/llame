/**
 * TenantDbService unit tests.
 *
 * Proves that runAs:
 *  1. opens a transaction
 *  2. issues set_config('app.current_user_id', <userId>, true) as the first
 *     statement inside that transaction
 *  3. delegates to the caller-supplied callback with the tx handle
 *  4. returns the callback's result
 *
 * Uses a spy/mock fake db — no real Postgres connection required.
 */

import { is, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import {
  TenantDbService,
  bindOwnerRunner,
  type Db,
  type TenantRunner,
  type TenantTransactionExecutor,
} from './tenant-db.service';

function makeFakeDb() {
  const fakeTx: Db = drizzle.mock();

  const executeSpy = vi.spyOn(fakeTx, 'execute').mockResolvedValue(
    Object.assign([], {
      columns: [],
      count: 0,
      command: 'SELECT',
      statement: { name: '', string: '', types: [], columns: [] },
      state: { status: 'I', pid: 0, secret: 0 },
    }),
  );

  const db: TenantTransactionExecutor = {
    transaction: <T>(fn: (tx: Db) => Promise<T>) => fn(fakeTx),
  };

  const transactionSpy = vi.spyOn(db, 'transaction');

  return { db, fakeTx, executeSpy, transactionSpy };
}

describe('TenantDbService.runAs', () => {
  const userId = 'user-abc-123';

  it('opens a transaction', async () => {
    const { db, transactionSpy } = makeFakeDb();
    const svc = new TenantDbService(db);

    await svc.runAs(userId, () => Promise.resolve(undefined));

    expect(transactionSpy).toHaveBeenCalledTimes(1);
  });

  it('calls set_config(app.current_user_id, userId, true) — key, value, and is_local all correct', async () => {
    const { db, executeSpy } = makeFakeDb();
    const svc = new TenantDbService(db);

    await svc.runAs(userId, () => Promise.resolve(undefined));

    expect(executeSpy).toHaveBeenCalledTimes(1);

    // Compile the executed statement to SQL + params via the real dialect, so the
    // assertion fails if the config KEY changes or is_local is flipped to false —
    // not just if the userId happens to appear somewhere.
    const executed = executeSpy.mock.calls[0][0];

    if (!is(executed, SQL)) {
      throw new Error('Expected a compiled SQL query object');
    }

    const dialect = new PgDialect();
    const { sql: compiled, params } = dialect.sqlToQuery(executed);

    expect(compiled).toContain('set_config');
    expect(compiled).toContain('app.current_user_id');
    expect(compiled).toContain('true'); // is_local = true (transaction-local)
    expect(params).toContain(userId); // userId bound as a parameter
  });

  it('passes the tx handle into the callback', async () => {
    const { db, fakeTx } = makeFakeDb();
    const svc = new TenantDbService(db);
    let capturedTx: unknown;

    await svc.runAs(userId, (tx) => {
      capturedTx = tx;

      return Promise.resolve(undefined);
    });

    expect(capturedTx).toBe(fakeTx);
  });

  it('returns the result from the callback', async () => {
    const { db } = makeFakeDb();
    const svc = new TenantDbService(db);

    const result = await svc.runAs(userId, () => Promise.resolve(42));

    expect(result).toBe(42);
  });

  it.each(['', '   '])(
    'rejects an empty userId before opening a transaction: %j',
    async (emptyUserId) => {
      const { db, transactionSpy } = makeFakeDb();
      const svc = new TenantDbService(db);

      await expect(
        svc.runAs(emptyUserId, () => Promise.resolve(undefined)),
      ).rejects.toThrow('TenantDbService.runAs requires a non-empty userId');
      expect(transactionSpy).not.toHaveBeenCalled();
    },
  );
});

describe('bindOwnerRunner', () => {
  it('opens every transaction as the bound owner, whatever the callback does', async () => {
    const { db, executeSpy } = makeFakeDb();
    const owner = bindOwnerRunner(new TenantDbService(db), 'owner-a');

    await owner.run(() => Promise.resolve());
    await owner.run(() => Promise.resolve());

    const bound = executeSpy.mock.calls.map(([query]) => {
      if (!is(query, SQL)) throw new Error('Expected a compiled SQL query');

      return new PgDialect().sqlToQuery(query).params;
    });

    expect(bound).toEqual([['owner-a'], ['owner-a']]);
  });

  it('forwards the transaction config and the callback result', async () => {
    const calls: Array<[string, unknown]> = [];

    const tenantDb: TenantRunner = {
      runAs: (userId, fn, config) => {
        calls.push([userId, config]);

        return fn(drizzle.mock());
      },
    };

    const result = await bindOwnerRunner(tenantDb, 'owner-a').run(
      () => Promise.resolve('done'),
      { isolationLevel: 'repeatable read' },
    );

    expect(result).toBe('done');
    expect(calls).toEqual([['owner-a', { isolationLevel: 'repeatable read' }]]);
  });

  it('offers no way to name another owner', () => {
    const owner = bindOwnerRunner(
      { runAs: (_userId, fn) => fn(drizzle.mock()) },
      'owner-a',
    );

    expect(Object.keys(owner)).toEqual(['run']);
    // Compile-time only, never called: `run` takes the callback first.

    const rejected = () =>
      // @ts-expect-error an owner id is not an argument.
      owner.run('owner-b', () => Promise.resolve());

    expect(rejected).toBeTypeOf('function');
  });
});
