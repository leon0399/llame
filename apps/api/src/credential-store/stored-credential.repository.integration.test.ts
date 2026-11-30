import { randomUUID } from 'node:crypto';
import { eq, sql as drizzleSql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import { TenantDbService } from '../db/tenant-db.service';
import { storedCredentials } from '../db/schema';
import { pgErrorCode } from '../db/pg-error';

import { openStaticKey, sealPayload } from './credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import { StoredCredentialRepository } from './stored-credential.repository';

const hasDb = !!process.env.POSTGRES_URL;
const d = hasDb ? describe : describe.skip;

type SqlClient = ReturnType<typeof postgres>;

const ringA = parseCredentialKeys([Buffer.alloc(32, 1).toString('base64')]);

const ringBThenA = parseCredentialKeys([
  Buffer.alloc(32, 2).toString('base64'),
  Buffer.alloc(32, 1).toString('base64'),
]);

function sealedRow(name: string, ring = ringA) {
  const id = randomUUID();

  const binding = {
    id,
    ownerUserId: null,
    name,
    service: 'static',
    kind: 'api_key',
    payloadFormat: 1,
  };

  return {
    ...binding,
    sealed: sealPayload(ring, binding, { key: 'sample-secret' }),
  };
}

d('stored_credentials repository', () => {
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
      keyId: row.sealed.keyId,
      payloadFormat: row.sealed.payloadFormat,
      payload: row.sealed.payload,
      expiresAt: null,
      accountLabel: null,
    });

    insertedIds.push(inserted.id);

    return inserted;
  }

  beforeAll(async () => {
    sql = postgres(process.env.POSTGRES_URL!, { max: 6 });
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

  it('The table reports relrowsecurity and relforcerowsecurity true', async () => {
    const [table] = await sql`
      SELECT relrowsecurity, relforcerowsecurity
      FROM pg_class WHERE relname = 'stored_credentials'
    `;

    expect(table.relrowsecurity).toBe(true);
    expect(table.relforcerowsecurity).toBe(true);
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

  it('A stale write changes no row', async () => {
    const row = await insert('stale-write');

    const first = await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      keyId: row.keyId,
      payloadFormat: row.payloadFormat,
      payload: Buffer.from(row.payload),
      expiresAt: null,
      accountLabel: null,
    });

    expect(first?.version).toBe(2);

    const stale = await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      keyId: row.keyId,
      payloadFormat: row.payloadFormat,
      payload: Buffer.from(row.payload),
      expiresAt: null,
      accountLabel: null,
    });

    expect(stale).toBeUndefined();
    expect(
      (await repository.findInstallationByName('stale-write'))?.version,
    ).toBe(2);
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
        payloadFormat: read.payloadFormat,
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
});
