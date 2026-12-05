import { randomUUID } from 'node:crypto';
import {
  CredentialDecryptError,
  openStaticKey,
  sealPayload,
} from './credential-cipher';
import type { PayloadBinding, StoredSecret } from './credential-cipher';
import { eq, sql as drizzleSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';

import { TenantDbService } from '../../db/tenant-db.service';
import { storedCredentials } from '../../db/schema';
import { pgErrorCode } from '../../db/pg-error';

import { parseCredentialKeys } from '../credential-keys';
import { StoredCredentialRepository } from './stored-credential.repository';

type SqlClient = ReturnType<typeof postgres>;

const ringA = parseCredentialKeys([Buffer.alloc(32, 1).toString('base64')]);

const ringBThenA = parseCredentialKeys([
  Buffer.alloc(32, 2).toString('base64'),
  Buffer.alloc(32, 1).toString('base64'),
]);

const CLEARED_REFRESH_STATE = {
  refreshOwner: null,
  refreshLeaseUntil: null,
  exchangeVersion: null,
  exchangeStartedAt: null,
};

function sealedRow(name: string, ring = ringA) {
  const id = randomUUID();

  const binding: PayloadBinding = {
    id,
    ownerUserId: null,
    name,
    service: 'static',
    kind: 'api_key',
  };

  return {
    ...binding,
    sealed: sealPayload(ring, binding, { key: 'sample-secret' }),
  };
}

describe('stored_credentials repository', () => {
  let sql: SqlClient;
  let db: ReturnType<typeof drizzle>;
  let tenantDb: TenantDbService;
  let repository: StoredCredentialRepository;
  let userId = '';
  const insertedIds: Array<string> = [];

  async function insert(name: string, ring = ringA) {
    const row = sealedRow(name, ring);

    const inserted = await repository.insertInstallation({
      id: row.id,
      name,
      service: row.service,
      kind: row.kind,
      ...row.sealed,
      expiresAt: null,
      accountLabel: null,
    });

    insertedIds.push(inserted.id);

    return inserted;
  }

  async function setRefreshFields(id: string): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`
        update stored_credentials
        set refresh_owner = 'refresh-owner',
          refresh_lease_until = now() + interval '1 minute',
          exchange_version = 1,
          exchange_started_at = now()
        where id = ${id}
      `;
    });
  }

  async function seedDumpRow(
    binding: PayloadBinding & { readonly name: string },
    secret: StoredSecret,
    expiresAt: Date,
  ): Promise<void> {
    const sealed = sealPayload(ringA, binding, secret);
    await repository.insertInstallation({
      id: binding.id,
      name: binding.name,
      service: binding.service,
      kind: binding.kind,
      ...sealed,
      expiresAt,
      accountLabel: null,
    });
    insertedIds.push(binding.id);
  }

  beforeAll(async () => {
    sql = postgres(z.string().min(1).parse(process.env.POSTGRES_URL), {
      max: 6,
    });
    db = drizzle({ client: sql });
    tenantDb = new TenantDbService(db);
    repository = new StoredCredentialRepository(db);
    userId = randomUUID();
    await sql`INSERT INTO users (id, name, email) VALUES (${userId}, 'Credential Test', ${`credential-${userId}@test.com`})`;
  });

  afterEach(async () => {
    const ids = new Set(insertedIds.splice(0));
    const rows = await repository.listInstallation();
    await Promise.all(
      rows
        .filter((row) => ids.has(row.id))
        .map((row) =>
          repository.deleteById({ id: row.id, expectedVersion: row.version }),
        ),
    );
  });

  afterAll(async () => {
    if (userId) await sql`DELETE FROM users WHERE id = ${userId}`;

    if (sql) await sql.end();
  });

  it('The table enforces RLS for a non-bypass test role with one policy', async () => {
    const [role] = await sql`
      SELECT current_user, rolsuper, rolbypassrls
      FROM pg_roles
      WHERE rolname = current_user
    `;

    expect(role.rolsuper).toBe(false);
    expect(role.rolbypassrls).toBe(false);

    const [table] = await sql`
      SELECT relrowsecurity, relforcerowsecurity
      FROM pg_class WHERE relname = 'stored_credentials'
    `;

    expect(table.relrowsecurity).toBe(true);
    expect(table.relforcerowsecurity).toBe(true);

    const policies = await sql<Array<{ polname: string }>>`
      SELECT polname FROM pg_policy
      WHERE polrelid = 'stored_credentials'::regclass
      ORDER BY polname
    `;

    expect(policies.map(({ polname }) => polname)).toEqual([
      'stored_credentials_system',
    ]);
  });

  it('An owner reads an installation Credential', async () => {
    await insert('owned-read');

    const rows = await tenantDb.runAs(userId, (tx) =>
      tx.select().from(storedCredentials),
    );

    expect(rows).toEqual([]);
  });

  it('A transaction with no identity reads the table', async () => {
    await insert('identity-less');
    expect(await db.select().from(storedCredentials)).toEqual([]);
  });

  it('An owner inserts an installation Credential', async () => {
    const row = sealedRow('owner-insert');

    const error = await tenantDb
      .runAs(userId, (tx) =>
        tx.insert(storedCredentials).values({
          id: row.id,
          ownerUserId: null,
          name: row.name,
          service: row.service,
          kind: row.kind,
          keyId: row.sealed.keyId,
          payloadFormat: row.sealed.payloadFormat,
          payload: row.sealed.payload,
        }),
      )
      .catch((error: unknown) => error);

    expect(pgErrorCode(error)).toBe('42501');
  });

  it('An owner changes or deletes an installation Credential', async () => {
    const row = await insert('owner-mutate');

    const affected = await tenantDb.runAs(userId, async (tx) => {
      const updated = await tx
        .update(storedCredentials)
        .set({ name: 'forged' })
        .where(eq(storedCredentials.id, row.id));

      const deleted = await tx
        .delete(storedCredentials)
        .where(eq(storedCredentials.id, row.id));

      return [updated.count, deleted.count];
    });

    expect(affected).toEqual([0, 0]);
    const stored = await repository.findInstallationByName('owner-mutate');
    expect(stored?.id).toBe(row.id);
    expect(stored?.name).toBe('owner-mutate');
  });

  it('A request cannot set the system marker', async () => {
    const setting = await tenantDb.runAs(userId, async (tx) => {
      const rows = await tx.execute<{ marker: string | null }>(
        drizzleSql`select current_setting('app.credential_system', true) as marker`,
      );

      return rows[0]?.marker;
    });

    expect(setting).not.toBe('1');
  });

  it('Version-incrementing writes clear refresh state and stale writes change nothing', async () => {
    const row = await insert('stale-write');
    await setRefreshFields(row.id);

    const replaced = await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      keyId: row.keyId,
      payloadFormat: row.payloadFormat,
      payload: Buffer.from(row.payload),
      expiresAt: null,
      accountLabel: null,
    });

    expect(replaced).toMatchObject({
      version: 2,
      ...CLEARED_REFRESH_STATE,
    });

    await setRefreshFields(row.id);

    const marked = await repository.markNeedsLogin({
      id: row.id,
      expectedVersion: 2,
    });

    expect(marked).toMatchObject({
      version: 3,
      status: 'needs_login',
      ...CLEARED_REFRESH_STATE,
    });
    await expect(
      repository.markNeedsLogin({ id: row.id, expectedVersion: row.version }),
    ).resolves.toBeUndefined();
    await expect(
      repository.deleteById({ id: row.id, expectedVersion: row.version }),
    ).resolves.toBe(false);
    await expect(
      repository.replacePayload({
        id: row.id,
        expectedVersion: row.version,
        keyId: row.keyId,
        payloadFormat: row.payloadFormat,
        payload: Buffer.from(row.payload),
        expiresAt: null,
        accountLabel: null,
      }),
    ).resolves.toBeUndefined();
    expect(
      await repository.findInstallationByName('stale-write'),
    ).toMatchObject({ version: 3, status: 'needs_login' });
  });

  it('Two keys load in order', async () => {
    await insert('key-order');
    const read = await repository.findInstallationByName('key-order');

    if (read === undefined) throw new Error('stored Credential was not found');

    const opened = openStaticKey(
      ringBThenA,
      {
        id: read.id,
        ownerUserId: read.ownerUserId,
        name: read.name,
        service: read.service,
        kind: read.kind,
      },
      {
        keyId: read.keyId,
        payloadFormat: read.payloadFormat,
        payload: read.payload,
      },
    );

    expect(opened).toEqual({ key: 'sample-secret' });
    expect(ringBThenA.primary?.id).not.toBe(read.keyId);
  });
  it('A swap of two names does not decrypt', async () => {
    const first = await insert('swap-first');
    const second = await insert('swap-second');

    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`update stored_credentials set name = ${`swap-temp-${first.id}`} where id = ${first.id}`;
      await tx`update stored_credentials set name = 'swap-first' where id = ${second.id}`;
      await tx`update stored_credentials set name = 'swap-second' where id = ${first.id}`;
    });

    const swappedFirst = await repository.findInstallationByName('swap-second');
    const swappedSecond = await repository.findInstallationByName('swap-first');

    if (swappedFirst === undefined || swappedSecond === undefined) {
      throw new Error('swapped Credentials were not found');
    }

    expect(() =>
      openStaticKey(ringA, swappedFirst, {
        keyId: swappedFirst.keyId,
        payloadFormat: swappedFirst.payloadFormat,
        payload: swappedFirst.payload,
      }),
    ).toThrow(CredentialDecryptError);
    expect(() =>
      openStaticKey(ringA, swappedSecond, {
        keyId: swappedSecond.keyId,
        payloadFormat: swappedSecond.payloadFormat,
        payload: swappedSecond.payload,
      }),
    ).toThrow(CredentialDecryptError);
  });

  async function seedDumpCanaries(expiresAt: Date): Promise<{
    readonly staticId: string;
    readonly codexId: string;
    readonly staticCanary: string;
    readonly codexCanary: string;
  }> {
    const staticCanary = 'sk-dump-canary-7Qx2Lm9Vb4Rt8Wn3';
    const codexCanary = 'codex-dump-canary-4Vn8Qp2Ls6';
    const staticId = randomUUID();
    const codexId = randomUUID();
    await seedDumpRow(
      {
        id: staticId,
        ownerUserId: null,
        name: 'dump-static',
        service: 'static',
        kind: 'api_key',
      },
      { key: staticCanary },
      expiresAt,
    );
    await seedDumpRow(
      {
        id: codexId,
        ownerUserId: null,
        name: 'dump-codex',
        service: 'openai-codex',
        kind: 'oauth',
      },
      {
        accessToken: `${codexCanary}-access`,
        refreshToken: `${codexCanary}-refresh`,
        idToken: `${codexCanary}-id`,
        accountId: `${codexCanary}-account`,
      },
      expiresAt,
    );

    return { staticId, codexId, staticCanary, codexCanary };
  }

  it('A database dump holds no secret', async () => {
    const expiresAt = new Date('2030-01-01T00:00:00.000Z');

    const { staticId, codexId, staticCanary, codexCanary } =
      await seedDumpCanaries(expiresAt);

    const dumpedRows = await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;

      return tx`
        select row_to_json(t)::text as row, encode(t.payload, 'escape') as encoded_payload
        from stored_credentials t
        where t.id in (${staticId}, ${codexId})
      `;
    });

    const dump = dumpedRows
      .map(({ row, encoded_payload }) => `${row} ${encoded_payload}`)
      .join(String.raw`\n`);

    expect(dump).not.toContain(staticCanary);
    expect(dump).not.toContain(codexCanary);
    expect(dump).toContain('name');
    expect(dump).toContain('service');
    expect(dump).toContain('status');
    expect(dump).toContain('expires_at');
  });
});
