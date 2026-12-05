import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { Test } from '@nestjs/testing';
import { isString } from '@workspace/runtime-safety';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { storedCredentials } from '../../db/schema';
import { configuredCredentials } from '../../instance-config/configured-credentials';
import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import {
  InstanceConfigService,
  type InstanceConfigReader,
} from '../../instance-config/instance-config.service';

import {
  openCodexLogin,
  openStaticKey,
  sealPayload,
} from '../storage/credential-cipher';
import type {
  PayloadBinding,
  StoredSecret,
} from '../storage/credential-cipher';
import type { CodexOAuthEndpoint } from '../codex/codex-oauth';
import { CREDENTIAL_KEY_RING } from '../keys/credential-key-ring';
import {
  CREDENTIAL_REFERENCES,
  CredentialCommandError,
  CredentialOperations,
} from './credential-operations';
import type { CredentialKind } from '../credential-resolver';
import { parseCredentialKeys } from '../credential-keys';
import type { CredentialKeyRing } from '../credential-keys';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';

type SqlClient = ReturnType<typeof postgres>;

type Row = typeof storedCredentials.$inferSelect;

const oldValue = Buffer.alloc(32, 11).toString('base64');
const newValue = Buffer.alloc(32, 22).toString('base64');
const oldRing = parseCredentialKeys([oldValue]);
const activeRing = parseCredentialKeys([newValue, oldValue]);

const codexSecret = {
  accessToken: 'codex-access-token',
  refreshToken: 'refresh-token-very-long-with-randomness-7b3f84f2',
  idToken: 'codex-identity-token',
  accountId: 'account-id',
};

const servers: Array<Server> = [];
const config: InstanceConfigReader = { config: { ...BUILT_IN_DEFAULTS } };
let database: PostgresJsDatabase;

function operation(
  repository: StoredCredentialRepository,
  ring: CredentialKeyRing = activeRing,
  references: ReadonlyMap<string, CredentialKind> = new Map<
    string,
    CredentialKind
  >([['key', 'api-key']]),
): CredentialOperations {
  return new CredentialOperations(repository, ring, references, config);
}

function payloadBinding(
  name: string,
  kind: CredentialKind,
  id: string = randomUUID(),
): PayloadBinding {
  return {
    id,
    ownerUserId: null,
    name,
    service: kind === 'api-key' ? 'static' : 'openai-codex',
    kind: kind === 'api-key' ? 'api_key' : 'oauth',
  };
}

async function seed(
  repository: StoredCredentialRepository,
  input: {
    readonly name: string;
    readonly kind: CredentialKind;
    readonly ring?: CredentialKeyRing;
    readonly secret?: StoredSecret;
  },
): Promise<Row> {
  const { name, kind, ring = oldRing } = input;

  const secret =
    input.secret ??
    (kind === 'api-key' ? { key: 'old-static-key' } : codexSecret);

  const binding = payloadBinding(name, kind);

  const inserted = await repository.insertInstallation({
    id: binding.id,
    name,
    service: binding.service,
    kind: binding.kind,
    ...sealPayload(ring, binding, secret),
    expiresAt:
      kind === 'openai-codex' ? new Date('2030-01-01T00:00:00Z') : null,
    accountLabel: kind === 'openai-codex' ? 'account' : null,
  });

  return inserted;
}

function expectDecrypted(row: Row, ring: CredentialKeyRing): void {
  const binding = payloadBinding(
    row.name ?? '',
    row.service === 'static' ? 'api-key' : 'openai-codex',
    row.id,
  );

  const sealed = {
    keyId: row.keyId,
    payloadFormat: row.payloadFormat,
    payload: row.payload,
  };

  if (row.service === 'static') {
    expect(openStaticKey(ring, binding, sealed)).toEqual({
      key: 'old-static-key',
    });

    return;
  }

  expect(openCodexLogin(ring, binding, sealed)).toEqual(codexSecret);
}

async function listen(
  handler: (url: string, body: string) => void,
): Promise<CodexOAuthEndpoint> {
  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      handler(request.url ?? '', text);
      response.writeHead(200);
      response.end('{}');
    });
  });

  servers.push(server);
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  const address = server.address();

  if (address === null || isString(address))
    throw new Error('issuer did not bind');

  return { issuer: `http://127.0.0.1:${address.port}` };
}

describe('credential operations', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  const insertedIds: Array<string> = [];

  async function add(
    name: string,
    kind: CredentialKind,
    ring: CredentialKeyRing = oldRing,
    secret?: StoredSecret,
  ): Promise<Row> {
    const row = await seed(repository, { name, kind, ring, secret });
    insertedIds.push(row.id);

    return row;
  }

  async function setRefreshState(id: string, exchange = true): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`update stored_credentials set refresh_owner = 'refresh-owner', refresh_lease_until = now() + interval '1 minute', exchange_version = ${exchange ? 1 : null}, exchange_started_at = ${exchange ? new Date() : null} where id = ${id}`;
    });
  }

  beforeAll(() => {
    const databaseUrl = z.string().url().parse(process.env.POSTGRES_URL);
    sql = postgres(databaseUrl, { max: 6 });
    database = drizzle({ client: sql });
    repository = new StoredCredentialRepository(database);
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
    await Promise.all(
      servers.splice(0).map((server) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        server.close(() => resolve());

        return promise;
      }),
    );

    if (sql) await sql.end();
  });

  it('An import replaces a stored key', async () => {
    const row = await add('key', 'api-key');

    const result = await operation(repository).importStaticKey(
      'key',
      'new-key-value\n',
    );

    const updated = await repository.findById(row.id);
    expect(result.version).toBe(row.version + 1);
    expect(updated).toBeDefined();

    if (updated === undefined)
      throw new Error('updated Credential was not stored');
    expect(
      openStaticKey(activeRing, payloadBinding('key', 'api-key', row.id), {
        keyId: updated.keyId,
        payloadFormat: updated.payloadFormat,
        payload: updated.payload,
      }).key,
    ).toBe('new-key-value');
  });

  it('An import refuses a blank key', async () => {
    await expect(
      operation(repository).importStaticKey('key', ' \t\n'),
    ).rejects.toThrow(CredentialCommandError);
    expect(await repository.findInstallationByName('key')).toBeUndefined();
  });

  it('An import refuses line breaks and NUL', async () => {
    for (const value of ['a\nb', 'a\rb', 'a\0b']) {
      await expect(
        operation(repository).importStaticKey('key', value),
      ).rejects.toThrow(CredentialCommandError);
      expect(await repository.findInstallationByName('key')).toBeUndefined();
    }
  });

  it('An import before the keys are configured', async () => {
    await expect(
      operation(repository, parseCredentialKeys([])).importStaticKey(
        'key',
        'value',
      ),
    ).rejects.toThrow('credentialStore.keys is necessary');
  });

  it('An import refuses a stored Credential of another kind', async () => {
    const row = await add('key', 'openai-codex');

    const service = operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['key', 'api-key']]),
    );

    await expect(service.importStaticKey('key', 'new-key')).rejects.toThrow(
      'key holds a openai-codex Credential; disconnect it first',
    );
    expect(await repository.findById(row.id)).toEqual(row);
  });

  it('Status shows a Credential that needs login', async () => {
    const row = await add('login', 'openai-codex');
    await repository.markNeedsLogin({
      id: row.id,
      expectedVersion: row.version,
    });

    const lines = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['login', 'openai-codex']]),
    ).status();

    expect(lines[0]?.state).toBe('needs login');
    expect(JSON.stringify(lines)).not.toContain(codexSecret.refreshToken);
  });

  it('A stored Credential needs no config reference', async () => {
    await add('unreferenced', 'api-key');
    expect(await operation(repository).status()).toEqual([
      {
        name: 'key',
        kind: 'api-key',
        state: 'not stored',
        accountLabel: null,
        expiresAt: null,
      },
    ]);
  });

  it('A command refuses a name that config does not reference', async () => {
    const testModule = await Test.createTestingModule({
      providers: [
        CredentialOperations,
        { provide: StoredCredentialRepository, useValue: repository },
        {
          provide: CREDENTIAL_REFERENCES,
          useValue: new Map<string, CredentialKind>(),
        },
        { provide: CREDENTIAL_KEY_RING, useValue: activeRing },
        { provide: InstanceConfigService, useValue: config },
      ],
    }).compile();

    try {
      await expect(
        testModule.get(CredentialOperations).importStaticKey('absent', 'key'),
      ).rejects.toThrow('config does not reference absent');
      expect(await repository.findInstallationByName('absent')).toBeUndefined();
    } finally {
      await testModule.close();
    }
  });

  it('Disconnect with the key revokes the grant', async () => {
    const row = await add('login', 'openai-codex');

    const endpoint = await listen((url, body) => {
      expect(url).toBe('/oauth/revoke');
      expect(body).toContain(codexSecret.refreshToken);
      expect(configuredCredentials(config.config)).toContain(
        codexSecret.refreshToken,
      );
    });

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['login', 'openai-codex']]),
    ).disconnect('login', endpoint);

    expect(result).toEqual({ deleted: true, revocation: 'confirmed' });
    expect(await repository.findById(row.id)).toBeUndefined();
  });
  it('Disconnect selects revocation from the stored Codex kind', async () => {
    const row = await add('login', 'openai-codex');
    const endpoint = await listen((url) => expect(url).toBe('/oauth/revoke'));

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['login', 'api-key']]),
    ).disconnect('login', endpoint);

    expect(result).toEqual({ deleted: true, revocation: 'confirmed' });
    expect(await repository.findById(row.id)).toBeUndefined();
  });

  it('Disconnect deletes a stored static key under a Codex reference', async () => {
    const row = await add('login', 'api-key');

    const endpoint = await listen(() => {
      throw new Error('a static Credential must not be revoked');
    });

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['login', 'openai-codex']]),
    ).disconnect('login', endpoint);

    expect(result).toEqual({ deleted: true, revocation: 'not_supported' });
    expect(await repository.findById(row.id)).toBeUndefined();
  });

  it('Revocation fails after a local delete', async () => {
    const row = await add('login', 'openai-codex');

    const server = createServer((_request, response) => {
      response.writeHead(500);
      response.end();
    });

    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();

    if (address === null || isString(address))
      throw new Error('issuer did not bind');

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['login', 'openai-codex']]),
    ).disconnect('login', {
      issuer: `http://127.0.0.1:${address.port}`,
    });

    expect(result).toEqual({ deleted: true, revocation: 'failed' });
    expect(await repository.findById(row.id)).toBeUndefined();
  });

  it('Disconnect after a lost key', async () => {
    const row = await add('login', 'openai-codex');

    const endpoint = await listen(() => {
      throw new Error('issuer request was not expected');
    });

    const result = await operation(
      repository,
      parseCredentialKeys([newValue]),
      new Map<string, CredentialKind>([['login', 'openai-codex']]),
    ).disconnect('login', endpoint);

    expect(result).toEqual({ deleted: true, revocation: 'not_attempted' });
    expect(await repository.findById(row.id)).toBeUndefined();
  });

  it('Disconnect during a refresh', async () => {
    const row = await add('login', 'openai-codex');
    await setRefreshState(row.id);
    const endpoint = await listen(() => undefined);

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['login', 'openai-codex']]),
    ).disconnect('login', endpoint);

    expect(result).toEqual({ deleted: true, revocation: 'confirmed' });

    const replaced = await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      ...sealPayload(
        activeRing,
        payloadBinding('login', 'openai-codex', row.id),
        codexSecret,
      ),
      expiresAt: row.expiresAt,
      accountLabel: row.accountLabel,
    });

    expect(replaced).toBeUndefined();
  });

  it('Rotation moves each row to the first key', async () => {
    const one = await add('one', 'api-key');
    const two = await add('two', 'openai-codex');

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([
        ['one', 'api-key'],
        ['two', 'openai-codex'],
      ]),
    ).rotateKeys();

    expect(result).toEqual({ rotated: 2, skipped: [], remaining: 0 });

    for (const row of [one, two]) {
      const updated = await repository.findById(row.id);

      if (updated === undefined)
        throw new Error('rotated Credential was not stored');
      expect(updated.keyId).toBe(activeRing.primary?.id);
      expectDecrypted(updated, activeRing);
    }
  });

  it('Rotation rotates a row with an expired lease', async () => {
    const row = await add('expired', 'api-key');
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`update stored_credentials set refresh_owner = 'stale-owner', refresh_lease_until = now() - interval '1 minute' where id = ${row.id}`;
    });

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['expired', 'api-key']]),
    ).rotateKeys();

    expect(result).toEqual({ rotated: 1, skipped: [], remaining: 0 });
    const updated = await repository.findById(row.id);

    if (updated === undefined)
      throw new Error('rotated Credential was not stored');
    expect(updated.refreshOwner).toBeNull();
    expect(updated.refreshLeaseUntil).toBeNull();
    expect(updated.exchangeVersion).toBeNull();
    expect(updated.exchangeStartedAt).toBeNull();
    expectDecrypted(updated, activeRing);
  });

  it('Rotation marks an abandoned exchange as needing login', async () => {
    const row = await add('abandoned', 'openai-codex');
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`update stored_credentials set refresh_owner = 'stale-owner', refresh_lease_until = now() - interval '1 minute', exchange_version = ${row.version}, exchange_started_at = now() - interval '2 minutes' where id = ${row.id}`;
    });

    const result = await operation(
      repository,
      activeRing,
      new Map<string, CredentialKind>([['abandoned', 'openai-codex']]),
    ).rotateKeys();

    expect(result).toEqual({
      rotated: 0,
      skipped: ['abandoned'],
      remaining: 1,
    });
    const updated = await repository.findById(row.id);

    if (updated === undefined)
      throw new Error('abandoned Credential was not stored');
    expect(updated.status).toBe('needs_login');
    expect(updated.refreshOwner).toBeNull();
    expect(updated.refreshLeaseUntil).toBeNull();
    expect(updated.exchangeVersion).toBeNull();
    expect(updated.exchangeStartedAt).toBeNull();
  });

  it('An interrupted rotation completes on a second run', async () => {
    const rows = await Promise.all(
      ['one', 'two', 'three', 'four'].map((name) => add(name, 'api-key')),
    );

    let writes = 0;

    class InterruptingRepository extends StoredCredentialRepository {
      override async reencrypt(
        input: Parameters<StoredCredentialRepository['reencrypt']>[0],
      ) {
        writes += 1;

        if (writes >= 3 && writes <= 5) return undefined;

        return super.reencrypt(input);
      }
    }

    const broken = new InterruptingRepository(database);
    const references = new Map<string, CredentialKind>();

    for (const row of rows) references.set(row.name ?? '', 'api-key');
    const service = operation(broken, activeRing, references);
    const first = await service.rotateKeys();
    expect(first.rotated).toBe(3);
    expect(first.remaining).toBe(1);

    for (const row of rows) {
      const updated = await repository.findById(row.id);

      if (updated === undefined)
        throw new Error('rotated Credential was not stored');
      expectDecrypted(updated, activeRing);
    }

    const second = await operation(
      repository,
      activeRing,
      references,
    ).rotateKeys();

    expect(second).toEqual({ rotated: 1, skipped: [], remaining: 0 });

    for (const row of rows) {
      const updated = await repository.findById(row.id);

      if (updated === undefined)
        throw new Error('rotated Credential was not stored');
      expectDecrypted(updated, activeRing);
    }
  });

  it('A row that a stale writer wrote is reported', async () => {
    const row = await add('key', 'api-key');
    await operation(repository, activeRing).rotateKeys();

    const oldPayload = sealPayload(
      oldRing,
      payloadBinding('key', 'api-key', row.id),
      { key: 'stale-key' },
    );

    const current = await repository.findById(row.id);

    if (current === undefined)
      throw new Error('stale Credential was not stored');
    await repository.replacePayload({
      id: row.id,
      expectedVersion: current.version,
      ...oldPayload,
      expiresAt: null,
      accountLabel: null,
    });
    const result = await operation(repository, activeRing).rotateKeys();
    expect(result).toEqual({ rotated: 1, skipped: [], remaining: 0 });
  });

  it('Rotation skips a live lease', async () => {
    const row = await add('key', 'api-key');
    await setRefreshState(row.id);
    const references = new Map<string, CredentialKind>([['key', 'api-key']]);

    const first = await operation(
      repository,
      activeRing,
      references,
    ).rotateKeys();

    expect(first.skipped).toEqual(['key']);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`update stored_credentials set refresh_owner = null, refresh_lease_until = null, exchange_version = null, exchange_started_at = null where id = ${row.id}`;
    });

    const second = await operation(
      repository,
      activeRing,
      references,
    ).rotateKeys();

    expect(second.rotated).toBe(1);
    const seeded = await add('race', 'api-key');

    class LeaseRaceRepository extends StoredCredentialRepository {
      override async reencrypt(
        input: Parameters<StoredCredentialRepository['reencrypt']>[0],
      ) {
        await setRefreshState(input.id, false);

        return super.reencrypt(input);
      }
    }

    const raceRepository = new LeaseRaceRepository(database);

    const raced = await operation(
      raceRepository,
      activeRing,
      new Map<string, CredentialKind>([['race', 'api-key']]),
    ).rotateKeys();

    expect(raced.skipped).toContain('race');
    expect(await repository.findById(seeded.id)).toBeDefined();
  });
});
