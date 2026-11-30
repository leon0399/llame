import { Test } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';

import { InstanceConfigService } from '../instance-config/instance-config.service';

import { sealPayload } from './credential-cipher';
import { CredentialKeyCheck } from './credential-key-check';
import { parseCredentialKeys } from './credential-keys';
import { StoredCredentialRepository } from './stored-credential.repository';

const hasDb = !!process.env.POSTGRES_URL;
const d = hasDb ? describe : describe.skip;

type SqlClient = ReturnType<typeof postgres>;

const key = Buffer.alloc(32, 3).toString('base64');
const keyId = parseCredentialKeys([key]).primary!.id;
const otherKey = Buffer.alloc(32, 4).toString('base64');

d('CredentialKeyCheck', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  const insertedIds: Array<string> = [];

  async function check(
    configPath: string | undefined,
    keys: Array<string>,
    repo: Pick<StoredCredentialRepository, 'distinctKeyIds'> = repository,
  ) {
    const moduleRef = await Test.createTestingModule({
      providers: [
        CredentialKeyCheck,
        {
          provide: InstanceConfigService,
          useValue: { configPath, config: { credentialStore: { keys } } },
        },
        { provide: StoredCredentialRepository, useValue: repo },
      ],
    }).compile();

    return {
      checker: moduleRef.get(CredentialKeyCheck),
      close: () => moduleRef.close(),
    };
  }

  async function seed(name: string): Promise<string> {
    const id = randomUUID();

    const binding = {
      id,
      ownerUserId: null,
      name,
      service: 'static',
      kind: 'api_key',
      payloadFormat: 1,
    };

    const sealed = sealPayload(parseCredentialKeys([key]), binding, {
      key: 'sample-secret',
    });

    await repository.insertInstallation({
      id,
      name,
      service: binding.service,
      kind: binding.kind,
      keyId: sealed.keyId,
      payloadFormat: sealed.payloadFormat,
      payload: sealed.payload,
      expiresAt: null,
      accountLabel: null,
    });
    insertedIds.push(id);

    return id;
  }

  beforeAll(() => {
    sql = postgres(process.env.POSTGRES_URL!, { max: 4 });
    repository = new StoredCredentialRepository(drizzle({ client: sql }));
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
    if (sql) await sql.end();
  });

  it('A removed key stops startup', async () => {
    await seed('removed-key');
    const result = await check('/etc/llame/config.jsonc', [otherKey]);
    await expect(result.checker.onModuleInit()).rejects.toThrow(
      `stored Credential key id ${keyId} has no configured key in credentialStore.keys`,
    );
    await result.close();
  });

  it('No stored Credential needs no key', async () => {
    const result = await check('/etc/llame/config.jsonc', []);
    await expect(result.checker.onModuleInit()).resolves.toBeUndefined();
    await result.close();
  });

  it('No config file skips the key check', async () => {
    await seed('no-config');
    const spyRepository = { distinctKeyIds: vi.fn() };
    const result = await check(undefined, [], spyRepository);
    await expect(result.checker.onModuleInit()).resolves.toBeUndefined();
    expect(spyRepository.distinctKeyIds).not.toHaveBeenCalled();
    await result.close();
  });

  it('A stored Credential without keys stops startup', async () => {
    await seed('missing-keys');
    const result = await check('/etc/llame/config.jsonc', []);
    await expect(result.checker.onModuleInit()).rejects.toThrow(
      'credentialStore.keys',
    );
    await result.close();
  });
});
