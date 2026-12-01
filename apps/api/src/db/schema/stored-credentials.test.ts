import { is, SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';

import { storedCredentials } from './index';

const dialect = new PgDialect();

function sqlText(value: SQL): string {
  return dialect.sqlToQuery(value).sql;
}

describe('stored_credentials schema', () => {
  it('keeps timestamp column names and required/default behavior', () => {
    const config = getTableConfig(storedCredentials);

    const columns = Object.fromEntries(
      config.columns.map((column) => [column.name, column]),
    );

    expect(columns.created_at).toMatchObject({ notNull: true });
    expect(columns.updated_at).toMatchObject({ notNull: true });

    for (const column of [columns.created_at, columns.updated_at]) {
      if (!is(column.default, SQL))
        throw new Error('timestamp default missing');
      expect(sqlText(column.default)).toBe('now()');
    }
  });

  it('enforces the stored credential checks and installation-name uniqueness', () => {
    const config = getTableConfig(storedCredentials);

    expect(
      config.checks.map((check) => ({
        name: check.name,
        expression: sqlText(check.value),
      })),
    ).toEqual([
      {
        name: 'stored_credentials_service_check',
        expression: `"stored_credentials"."service" in ('static', 'openai-codex')`,
      },
      {
        name: 'stored_credentials_kind_check',
        expression: `"stored_credentials"."kind" in ('api_key', 'oauth')`,
      },
      {
        name: 'stored_credentials_status_check',
        expression: `"stored_credentials"."status" in ('active', 'needs_login')`,
      },
      {
        name: 'stored_credentials_name_check',
        expression: `"stored_credentials"."service" not in ('static', 'openai-codex') or "stored_credentials"."name" is not null`,
      },
    ]);

    const [index] = config.indexes;

    if (index === undefined) throw new Error('installation name index missing');
    expect(index.config.name).toBe(
      'stored_credentials_installation_name_unique',
    );

    if (!is(index.config.where, SQL))
      throw new Error('installation name predicate missing');

    expect(sqlText(index.config.where)).toBe(
      `"stored_credentials"."owner_user_id" is null and "stored_credentials"."name" is not null`,
    );
  });

  it('limits row access to the marked system context', () => {
    const config = getTableConfig(storedCredentials);

    expect(config.enableRLS).toBe(true);
    expect(
      config.policies.map((policy) => ({
        name: policy.name,
        for: policy.for,
        using: policy.using === undefined ? null : sqlText(policy.using),
        withCheck:
          policy.withCheck === undefined ? null : sqlText(policy.withCheck),
      })),
    ).toEqual([
      {
        name: 'stored_credentials_system',
        for: 'all',
        using: `"stored_credentials"."owner_user_id" is null and current_setting('app.credential_system', true) = '1'`,
        withCheck: `"stored_credentials"."owner_user_id" is null and current_setting('app.credential_system', true) = '1'`,
      },
    ]);
  });
});
