import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import {
  storedCredentials,
  type StoredCredentialKind,
  type StoredCredentialService,
} from '../../db/schema';

import type { SealedPayload } from './credential-cipher';

export type StoredCredentialRow = typeof storedCredentials.$inferSelect;

type Row = StoredCredentialRow;

const CREDENTIAL_SYSTEM_MARKER = sql`select set_config('app.credential_system', '1', true)`;

const CLEAR_REFRESH_STATE = {
  refreshOwner: null,
  refreshLeaseUntil: null,
  exchangeVersion: null,
  exchangeStartedAt: null,
} as const;

function atVersion(id: string, version: number) {
  return sql`${storedCredentials.id} = ${id} and ${storedCredentials.version} = ${version}`;
}

type Transaction = Parameters<
  Parameters<PostgresJsDatabase['transaction']>[0]
>[0];

type InsertInstallationInput = SealedPayload & {
  readonly id: string;
  readonly name: string;
  readonly service: StoredCredentialService;
  readonly kind: StoredCredentialKind;
  readonly expiresAt: Date | null;
  readonly accountLabel: string | null;
};

type ReplacePayloadInput = SealedPayload & {
  readonly id: string;
  readonly expectedVersion: number;
  readonly expiresAt: Date | null;
  readonly accountLabel: string | null;
};

@Injectable()
export class StoredCredentialRepository {
  constructor(
    @Inject('DB_DEV')
    private readonly db: PostgresJsDatabase,
  ) {}

  async findInstallationByName(name: string): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(storedCredentials)
        .where(eq(storedCredentials.name, name))
        .limit(1);

      return row;
    });
  }

  async insertInstallation(input: InsertInstallationInput): Promise<Row> {
    return this.systemTransaction(async (tx) => {
      const rows = await tx
        .insert(storedCredentials)
        .values({
          id: input.id,
          ownerUserId: null,
          name: input.name,
          service: input.service,
          kind: input.kind,
          keyId: input.keyId,
          payloadFormat: input.payloadFormat,
          payload: input.payload,
          expiresAt: input.expiresAt,
          accountLabel: input.accountLabel,
        })
        .returning();

      const row = rows[0];

      if (row === undefined)
        throw new Error('stored Credential insert returned no row');

      return row;
    });
  }

  async replacePayload(input: ReplacePayloadInput): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .update(storedCredentials)
        .set({
          keyId: input.keyId,
          payloadFormat: input.payloadFormat,
          payload: input.payload,
          expiresAt: input.expiresAt,
          accountLabel: input.accountLabel,
          status: 'active',
          version: sql`${storedCredentials.version} + 1`,
          ...CLEAR_REFRESH_STATE,
          updatedAt: sql`now()`,
        })
        .where(atVersion(input.id, input.expectedVersion))
        .returning();

      return row;
    });
  }
  async reencrypt(
    input: {
      readonly id: string;
      readonly expectedVersion: number;
    } & SealedPayload,
  ): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .update(storedCredentials)
        .set({
          keyId: input.keyId,
          payloadFormat: input.payloadFormat,
          payload: input.payload,
          version: sql`${storedCredentials.version} + 1`,
          ...CLEAR_REFRESH_STATE,
          updatedAt: sql`now()`,
        })
        .where(sql`${atVersion(input.id, input.expectedVersion)}
          and ${storedCredentials.exchangeVersion} is null
          and (${storedCredentials.refreshLeaseUntil} is null or ${storedCredentials.refreshLeaseUntil} <= now())`)
        .returning();

      return row;
    });
  }

  async markNeedsLogin(input: {
    readonly id: string;
    readonly expectedVersion: number;
  }): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .update(storedCredentials)
        .set({
          status: 'needs_login',
          version: sql`${storedCredentials.version} + 1`,
          ...CLEAR_REFRESH_STATE,
          updatedAt: sql`now()`,
        })
        .where(atVersion(input.id, input.expectedVersion))
        .returning();

      return row;
    });
  }

  async deleteById(input: {
    readonly id: string;
    readonly expectedVersion: number;
  }): Promise<boolean> {
    return this.systemTransaction(async (tx) => {
      const deleted = await tx
        .delete(storedCredentials)
        .where(atVersion(input.id, input.expectedVersion));

      return (deleted.count ?? 0) > 0;
    });
  }

  async keyIdsInUse(): Promise<
    ReadonlyArray<{ keyId: string; name: string | null }>
  > {
    return this.systemTransaction(async (tx) =>
      tx
        .select({
          keyId: storedCredentials.keyId,
          name: storedCredentials.name,
        })
        .from(storedCredentials),
    );
  }

  async listInstallation(): Promise<ReadonlyArray<Row>> {
    return this.systemTransaction(async (tx) =>
      tx.select().from(storedCredentials),
    );
  }

  async findById(id: string): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(storedCredentials)
        .where(eq(storedCredentials.id, id))
        .limit(1);

      return row;
    });
  }

  async takeRefreshLease(input: {
    readonly id: string;
    readonly version: number;
    readonly owner: string;
    readonly leaseMs: number;
  }): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .update(storedCredentials)
        .set({
          refreshOwner: input.owner,
          refreshLeaseUntil: sql`now() + make_interval(secs => ${input.leaseMs} / 1000.0)`,
        })
        .where(sql`${atVersion(input.id, input.version)}
          and ${storedCredentials.status} = 'active'
          and ${storedCredentials.exchangeVersion} is null
          and (${storedCredentials.refreshLeaseUntil} is null or ${storedCredentials.refreshLeaseUntil} < now())`)
        .returning();

      return row;
    });
  }

  async renewRefreshLease(input: {
    readonly id: string;
    readonly version: number;
    readonly owner: string;
    readonly leaseMs: number;
  }): Promise<boolean> {
    return this.systemTransaction(async (tx) => {
      const rows = await tx
        .update(storedCredentials)
        .set({
          refreshLeaseUntil: sql`now() + make_interval(secs => ${input.leaseMs} / 1000.0)`,
        })
        .where(
          sql`${atVersion(input.id, input.version)} and ${storedCredentials.refreshOwner} = ${input.owner}`,
        )
        .returning({ id: storedCredentials.id });

      return rows.length > 0;
    });
  }

  async markExchangeStarted(input: {
    readonly id: string;
    readonly version: number;
    readonly owner: string;
  }): Promise<boolean> {
    return this.systemTransaction(async (tx) => {
      const rows = await tx
        .update(storedCredentials)
        .set({
          exchangeVersion: input.version,
          exchangeStartedAt: sql`now()`,
        })
        .where(sql`${atVersion(input.id, input.version)}
          and ${storedCredentials.refreshOwner} = ${input.owner}
          and ${storedCredentials.exchangeVersion} is null
          and ${storedCredentials.refreshLeaseUntil} > now()`)
        .returning({ id: storedCredentials.id });

      return rows.length > 0;
    });
  }

  async clearExchangeStart(input: {
    readonly id: string;
    readonly version: number;
    readonly owner: string;
  }): Promise<boolean> {
    return this.systemTransaction(async (tx) => {
      const rows = await tx
        .update(storedCredentials)
        .set({ exchangeVersion: null, exchangeStartedAt: null })
        .where(sql`${atVersion(input.id, input.version)}
          and ${storedCredentials.refreshOwner} = ${input.owner}
          and ${storedCredentials.exchangeVersion} = ${input.version}`)
        .returning({ id: storedCredentials.id });

      return rows.length > 0;
    });
  }

  async releaseRefreshLease(input: {
    readonly id: string;
    readonly version: number;
    readonly owner: string;
  }): Promise<boolean> {
    return this.systemTransaction(async (tx) => {
      const rows = await tx
        .update(storedCredentials)
        .set({ refreshOwner: null, refreshLeaseUntil: null })
        .where(sql`${atVersion(input.id, input.version)}
          and ${storedCredentials.refreshOwner} = ${input.owner}
          and ${storedCredentials.exchangeVersion} is null`)
        .returning({ id: storedCredentials.id });

      return rows.length > 0;
    });
  }

  async markAbandonedExchangeNeedsLogin(input: {
    readonly id: string;
    readonly version: number;
    readonly abandonedMs: number;
  }): Promise<Row | undefined> {
    return this.systemTransaction(async (tx) => {
      const [row] = await tx
        .update(storedCredentials)
        .set({
          status: 'needs_login',
          version: sql`${storedCredentials.version} + 1`,
          ...CLEAR_REFRESH_STATE,
          updatedAt: sql`now()`,
        })
        .where(sql`${atVersion(input.id, input.version)}
          and ${storedCredentials.exchangeVersion} = ${input.version}
          and ${storedCredentials.refreshLeaseUntil} < now()
          and ${storedCredentials.exchangeStartedAt} < now() - interval '1 millisecond' * ${input.abandonedMs}`)
        .returning();

      return row;
    });
  }

  private async systemTransaction<T>(
    operation: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

      return operation(tx);
    });
  }
}
