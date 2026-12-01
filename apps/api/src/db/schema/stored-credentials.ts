import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  pgPolicy,
  pgTable,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { bytea, timestamptz } from '../columns';
import { users } from './auth';

export type StoredCredentialService = 'static' | 'openai-codex';

export type StoredCredentialKind = 'api_key' | 'oauth';

export type StoredCredentialStatus = 'active' | 'needs_login';

export const storedCredentials = pgTable(
  'stored_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: text('owner_user_id').references(() => users.id, {
      onDelete: 'cascade',
    }),
    name: text('name'),
    service: text('service').$type<StoredCredentialService>().notNull(),
    kind: text('kind').$type<StoredCredentialKind>().notNull(),
    status: text('status')
      .$type<StoredCredentialStatus>()
      .notNull()
      .default('active'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    keyId: text('key_id').notNull(),
    payloadFormat: smallint('payload_format').notNull(),
    payload: bytea('payload').notNull(),
    expiresAt: timestamptz('expires_at'),
    accountLabel: text('account_label'),
    refreshOwner: text('refresh_owner'),
    refreshLeaseUntil: timestamptz('refresh_lease_until'),
    exchangeVersion: bigint('exchange_version', { mode: 'number' }),
    exchangeStartedAt: timestamptz('exchange_started_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (table) => [
    check(
      'stored_credentials_service_check',
      sql`${table.service} in ('static', 'openai-codex')`,
    ),
    check(
      'stored_credentials_kind_check',
      sql`${table.kind} in ('api_key', 'oauth')`,
    ),
    check(
      'stored_credentials_status_check',
      sql`${table.status} in ('active', 'needs_login')`,
    ),
    check(
      'stored_credentials_name_check',
      sql`${table.service} not in ('static', 'openai-codex') or ${table.name} is not null`,
    ),
    uniqueIndex('stored_credentials_installation_name_unique')
      .on(table.name)
      .where(sql`${table.ownerUserId} is null and ${table.name} is not null`),
    pgPolicy('stored_credentials_system', {
      for: 'all',
      using: sql`${table.ownerUserId} is null and current_setting('app.credential_system', true) = '1'`,
      withCheck: sql`${table.ownerUserId} is null and current_setting('app.credential_system', true) = '1'`,
    }),
  ],
).enableRLS();
