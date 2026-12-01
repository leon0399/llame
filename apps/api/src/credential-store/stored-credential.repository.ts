import { Inject, Injectable } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

import {
  storedCredentials,
  type StoredCredentialKind,
  type StoredCredentialService,
} from '../db/schema';
import type { SealedPayload } from './credential-cipher';

const CREDENTIAL_SYSTEM_MARKER = sql`select set_config('app.credential_system', '1', true)`;

type Row = typeof storedCredentials.$inferSelect;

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
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

      const [row] = await tx
        .select()
        .from(storedCredentials)
        .where(eq(storedCredentials.name, name))
        .limit(1);

      return row;
    });
  }

  async insertInstallation(input: InsertInstallationInput): Promise<Row> {
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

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
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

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
          refreshOwner: null,
          refreshLeaseUntil: null,
          exchangeVersion: null,
          exchangeStartedAt: null,
          updatedAt: sql`now()`,
        })
        .where(
          sql`${storedCredentials.id} = ${input.id} and ${storedCredentials.version} = ${input.expectedVersion}`,
        )
        .returning();

      return row;
    });
  }

  async markNeedsLogin(input: {
    readonly id: string;
    readonly expectedVersion: number;
  }): Promise<Row | undefined> {
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

      const [row] = await tx
        .update(storedCredentials)
        .set({
          status: 'needs_login',
          version: sql`${storedCredentials.version} + 1`,
          refreshOwner: null,
          refreshLeaseUntil: null,
          exchangeVersion: null,
          exchangeStartedAt: null,
          updatedAt: sql`now()`,
        })
        .where(
          sql`${storedCredentials.id} = ${input.id} and ${storedCredentials.version} = ${input.expectedVersion}`,
        )
        .returning();

      return row;
    });
  }

  async deleteById(input: {
    readonly id: string;
    readonly expectedVersion: number;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

      const deleted = await tx
        .delete(storedCredentials)
        .where(
          sql`${storedCredentials.id} = ${input.id} and ${storedCredentials.version} = ${input.expectedVersion}`,
        );

      return (deleted.count ?? 0) > 0;
    });
  }

  async keyIdsInUse(): Promise<
    ReadonlyArray<{ keyId: string; name: string | null }>
  > {
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

      return tx
        .select({
          keyId: storedCredentials.keyId,
          name: storedCredentials.name,
        })
        .from(storedCredentials);
    });
  }

  async listInstallation(): Promise<ReadonlyArray<Row>> {
    return this.db.transaction(async (tx) => {
      await tx.execute(CREDENTIAL_SYSTEM_MARKER);

      return tx.select().from(storedCredentials);
    });
  }
}
