import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { beforeAll, afterAll, afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { sealPayload } from './storage/credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import { StoredCredentialRepository } from './storage/stored-credential.repository';

const key = Buffer.alloc(32, 23).toString('base64');
const ring = parseCredentialKeys([key]);

type SqlClient = ReturnType<typeof postgres>;

describe('stored credential refresh lease', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  const insertedIds: Array<string> = [];

  async function insert() {
    const id = randomUUID();
    const name = `refresh-${id}`;

    const binding = {
      id,
      ownerUserId: null,
      name,
      service: 'openai-codex',
      kind: 'oauth',
    } as const;

    const sealed = sealPayload(ring, binding, {
      accessToken: 'access',
      refreshToken: 'refresh',
      idToken: 'identity',
      accountId: 'account',
    });

    const row = await repository.insertInstallation({
      ...binding,
      ...sealed,
      expiresAt: null,
      accountLabel: null,
    });

    insertedIds.push(id);

    return row;
  }

  beforeAll(() => {
    const databaseUrl = z.string().min(1).parse(process.env.POSTGRES_URL);
    sql = postgres(databaseUrl, { max: 4 });
    repository = new StoredCredentialRepository(drizzle({ client: sql }));
  });

  afterEach(async () => {
    for (const id of insertedIds.splice(0)) {
      const row = await repository.findById(id);

      if (row)
        await repository.deleteById({ id, expectedVersion: row.version });
    }
  });

  afterAll(async () => {
    if (sql) await sql.end();
  });

  it('A second owner cannot take a live lease', async () => {
    const row = await insert();
    const lease = { id: row.id, version: row.version, leaseMs: 10_000 };

    const first = await repository.takeRefreshLease({
      ...lease,
      owner: 'first',
    });

    const second = await repository.takeRefreshLease({
      ...lease,
      owner: 'second',
    });

    expect(first?.refreshOwner).toBe('first');
    expect(second).toBeUndefined();
    expect((await repository.findById(row.id))?.version).toBe(row.version);
  });

  it('An expired lease can be taken and lease writes preserve the version', async () => {
    const row = await insert();
    const lease = { id: row.id, version: row.version };

    expect(
      await repository.takeRefreshLease({
        ...lease,
        owner: 'first',
        leaseMs: 1,
      }),
    ).toBeDefined();
    await delay(20);

    const taken = await repository.takeRefreshLease({
      ...lease,
      owner: 'second',
      leaseMs: 10_000,
    });

    expect(taken?.refreshOwner).toBe('second');
    expect(
      await repository.renewRefreshLease({
        ...lease,
        owner: 'second',
        leaseMs: 10_000,
      }),
    ).toBe(true);
    expect((await repository.findById(row.id))?.version).toBe(row.version);
  });

  it('Exchange start requires a live lease and can be cleared before release', async () => {
    const row = await insert();
    const input = { id: row.id, version: row.version, owner: 'owner' };

    expect(await repository.markExchangeStarted(input)).toBe(false);
    expect(
      await repository.takeRefreshLease({ ...input, leaseMs: 1 }),
    ).toBeDefined();
    await delay(20);
    expect(await repository.markExchangeStarted(input)).toBe(false);

    expect(
      await repository.takeRefreshLease({ ...input, leaseMs: 10_000 }),
    ).toBeDefined();
    expect(await repository.markExchangeStarted(input)).toBe(true);
    expect(await repository.clearExchangeStart(input)).toBe(true);
    expect(await repository.releaseRefreshLease(input)).toBe(true);
    const released = await repository.findById(row.id);
    expect(released?.refreshOwner).toBeNull();
    expect(released?.refreshLeaseUntil).toBeNull();
    expect(released?.version).toBe(row.version);
  });

  it('Payload replacement clears the lease and exchange columns', async () => {
    const row = await insert();
    const lease = { id: row.id, version: row.version, owner: 'owner' };

    await repository.takeRefreshLease({ ...lease, leaseMs: 10_000 });
    await repository.markExchangeStarted(lease);

    const replaced = await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      keyId: row.keyId,
      payloadFormat: row.payloadFormat,
      payload: Buffer.from(row.payload),
      expiresAt: null,
      accountLabel: null,
    });

    expect(replaced?.refreshOwner).toBeNull();
    expect(replaced?.refreshLeaseUntil).toBeNull();
    expect(replaced?.exchangeVersion).toBeNull();
    expect(replaced?.exchangeStartedAt).toBeNull();
  });

  it('An exchange with a live lease or a recent start is not abandoned', async () => {
    const row = await insert();
    const lease = { id: row.id, version: row.version, owner: 'owner' };

    await repository.takeRefreshLease({ ...lease, leaseMs: 10_000 });
    await repository.markExchangeStarted(lease);
    expect(
      await repository.markAbandonedExchangeNeedsLogin({
        id: row.id,
        version: row.version,
        abandonedMs: 60_000,
      }),
    ).toBeUndefined();
    await repository.renewRefreshLease({ ...lease, leaseMs: 1 });
    await delay(20);
    expect(
      await repository.markAbandonedExchangeNeedsLogin({
        id: row.id,
        version: row.version,
        abandonedMs: 60_000,
      }),
    ).toBeUndefined();
  });

  it('An abandoned exchange needs login after the lease and start are old', async () => {
    const row = await insert();
    const lease = { id: row.id, version: row.version, owner: 'owner' };

    await repository.takeRefreshLease({ ...lease, leaseMs: 10_000 });
    await repository.markExchangeStarted(lease);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`
        update stored_credentials
        set refresh_lease_until = now() - interval '1 second',
            exchange_started_at = now() - interval '1 second'
        where id = ${row.id}
      `;
    });

    const abandoned = await repository.markAbandonedExchangeNeedsLogin({
      id: row.id,
      version: row.version,
      abandonedMs: 30,
    });

    expect(abandoned?.status).toBe('needs_login');
    expect(abandoned?.version).toBe(row.version + 1);
    expect(abandoned?.refreshOwner).toBeNull();
    expect(abandoned?.refreshLeaseUntil).toBeNull();
    expect(abandoned?.exchangeVersion).toBeNull();
    expect(abandoned?.exchangeStartedAt).toBeNull();
  });

  it('A row with an exchange version cannot take a refresh lease', async () => {
    const row = await insert();
    const input = { id: row.id, version: row.version, owner: 'owner' };

    await repository.takeRefreshLease({ ...input, leaseMs: 10_000 });
    await repository.markExchangeStarted(input);

    expect(
      await repository.takeRefreshLease({
        ...input,
        owner: 'second',
        leaseMs: 10_000,
      }),
    ).toBeUndefined();
  });
});
