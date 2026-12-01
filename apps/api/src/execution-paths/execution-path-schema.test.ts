import { getTableName } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';

import { checkoutRemovalOperations, executionPathUses } from '../db/schema';

it.each([
  {
    name: 'execution-path uses',
    table: executionPathUses,
    references: [
      {
        columns: ['run_id', 'owner_user_id'],
        table: 'runs',
        foreignColumns: ['id', 'user_id'],
      },
      {
        columns: ['job_id', 'owner_user_id'],
        table: 'chat_jobs',
        foreignColumns: ['id', 'owner_user_id'],
      },
      {
        columns: ['chat_id', 'owner_user_id'],
        table: 'chats',
        foreignColumns: ['id', 'owner_user_id'],
      },
    ],
  },
  {
    name: 'removal operations',
    table: checkoutRemovalOperations,
    references: [
      {
        columns: ['owner_user_id', 'checkout_id'],
        table: 'checkouts',
        foreignColumns: ['owner_user_id', 'id'],
      },
    ],
  },
])(
  'keeps $name owner-scoped and prevents cascading evidence deletion',
  ({ table, references }) => {
    const config = getTableConfig(table);
    expect(config.enableRLS).toBe(true);

    const keys = config.foreignKeys.map((key) => {
      const reference = key.reference();
      expect(key.onDelete).toBe('restrict');

      return {
        columns: reference.columns.map((column) => column.name),
        table: getTableName(reference.foreignTable),
        foreignColumns: reference.foreignColumns.map((column) => column.name),
      };
    });

    expect(keys).toEqual(expect.arrayContaining(references));
  },
);

it('allows chat_creation uses without a Run and rejects mixed identity shapes', () => {
  const config = getTableConfig(executionPathUses);
  const dialect = new PgDialect();

  const sourceCheck = config.checks.find(
    (constraint) => constraint.name === 'execution_path_uses_source_check',
  );

  expect(sourceCheck).toBeDefined();

  if (sourceCheck === undefined) throw new Error('source check missing');

  expect(dialect.sqlToQuery(sourceCheck.value).sql).toContain(
    "'chat_creation'",
  );
  expect(dialect.sqlToQuery(sourceCheck.value).sql).toContain(
    'run_id" IS NULL',
  );
  expect(dialect.sqlToQuery(sourceCheck.value).sql).toContain(
    'chat_id" IS NOT NULL',
  );
});

it.each([
  { name: 'execution-path uses', table: executionPathUses },
  { name: 'removal operations', table: checkoutRemovalOperations },
])(
  'emits valid $name constraints and authenticated owner policies',
  ({ table }) => {
    const config = getTableConfig(table);
    const dialect = new PgDialect();
    expect(config.checks.length).toBeGreaterThan(0);

    for (const constraint of config.checks) {
      expect(constraint.name.trim()).not.toBe('');
      expect(dialect.sqlToQuery(constraint.value).sql.trim()).not.toBe('');
    }

    for (const index of config.indexes) {
      if (index.config.where) {
        expect(dialect.sqlToQuery(index.config.where).sql.trim()).not.toBe('');
      }
    }

    expect(config.policies).toHaveLength(1);

    for (const policy of config.policies) {
      expect(policy.name.trim()).not.toBe('');
      expect(policy.using).toBeDefined();

      if (!policy.using)
        throw new Error('An owner policy requires an authenticated predicate');
      expect(dialect.sqlToQuery(policy.using).sql).toContain(
        "owner_user_id = current_setting('app.current_user_id', true)",
      );
    }
  },
);
