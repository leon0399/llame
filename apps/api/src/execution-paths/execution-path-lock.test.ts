import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { type Db } from '../db/tenant-db.service';
import { asDouble } from '../testing/support';
import { tryExecutionPathLock } from './execution-path-lock';

const INSTANCE_ID = 'e4e6f674-45a6-44e1-a17e-8e2cc3e858a7';

describe('tryExecutionPathLock', () => {
  it.each([true, false])('returns the database verdict %s', async (locked) => {
    const execute = vi.fn((_statement: SQL) => Promise.resolve([{ locked }]));

    await expect(
      tryExecutionPathLock(asDouble<Db>({ execute }), INSTANCE_ID),
    ).resolves.toBe(locked);
    expect(execute).toHaveBeenCalledTimes(1);
    const statement = execute.mock.calls[0]?.[0];

    if (!statement) throw new Error('Expected the advisory-lock query');

    const query = new PgDialect().sqlToQuery(statement);

    expect(query.sql).toContain('pg_try_advisory_xact_lock(');
    expect(query.params).toEqual([`execution-path:${INSTANCE_ID}`]);
  });

  it('normalizes UUID case before deriving the lock key', async () => {
    const execute = vi.fn((_statement: SQL) =>
      Promise.resolve([{ locked: true }]),
    );

    await tryExecutionPathLock(
      asDouble<Db>({ execute }),
      INSTANCE_ID.toUpperCase(),
    );
    const statement = execute.mock.calls[0]?.[0];

    if (!statement) throw new Error('Expected the advisory-lock query');

    expect(new PgDialect().sqlToQuery(statement).params).toEqual([
      `execution-path:${INSTANCE_ID}`,
    ]);
  });

  it('fails closed on an empty result', async () => {
    const tx = asDouble<Db>({ execute: () => Promise.resolve([]) });

    await expect(tryExecutionPathLock(tx, INSTANCE_ID)).resolves.toBe(false);
  });
});
