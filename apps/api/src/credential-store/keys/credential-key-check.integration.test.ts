import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import { CoreInfraModule } from '../../core-infra.module';
import { CredentialStoreModule } from '../credential-store.module';
import { parseCredentialKeys } from '../credential-keys';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';
import { sealPayload } from '../storage/credential-cipher';
import type { PayloadBinding } from '../storage/credential-cipher';

const hasDb = !!process.env.POSTGRES_URL;
const d = hasDb ? describe : describe.skip;

type SqlClient = ReturnType<typeof postgres>;

const key = Buffer.alloc(32, 3).toString('base64');
const keyId = parseCredentialKeys([key]).primary!.id;
const otherKey = Buffer.alloc(32, 4).toString('base64');

d('CredentialKeyCheck', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  let tempDir: string;
  let originalConfigPath: string | undefined;
  const insertedIds: Array<string> = [];

  function configFile(keys: ReadonlyArray<string>): string {
    const path = join(tempDir, `config-${randomUUID()}.jsonc`);
    writeFileSync(path, JSON.stringify({ credentialStore: { keys } }));
    process.env.STEAD_CONFIG_PATH = path;

    return path;
  }

  async function startModule(): Promise<TestingModule> {
    const moduleRef = await Test.createTestingModule({
      imports: [CoreInfraModule, CredentialStoreModule],
    }).compile();

    try {
      await moduleRef.init();

      return moduleRef;
    } catch (error) {
      await moduleRef.close();
      throw error;
    }
  }

  async function seed(name: string): Promise<string> {
    const id = randomUUID();

    const binding: PayloadBinding = {
      id,
      ownerUserId: null,
      name,
      service: 'static',
      kind: 'api_key',
    };

    const sealed = sealPayload(parseCredentialKeys([key]), binding, {
      key: 'sample-secret',
    });

    await repository.insertInstallation({
      id,
      name,
      service: binding.service,
      kind: binding.kind,
      ...sealed,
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

  beforeEach(async () => {
    originalConfigPath = process.env.STEAD_CONFIG_PATH;
    tempDir = mkdtempSync(join(tmpdir(), 'credential-key-check-'));
    await sql.begin(async (transaction) => {
      await transaction`select set_config('app.credential_system', '1', true)`;
      await transaction`delete from stored_credentials`;
    });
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

    if (originalConfigPath === undefined) delete process.env.STEAD_CONFIG_PATH;
    else process.env.STEAD_CONFIG_PATH = originalConfigPath;

    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    if (sql) await sql.end();
  });

  it('A removed key stops startup', async () => {
    await seed('removed-key');
    configFile([otherKey]);

    await expect(startModule()).rejects.toThrow(
      `stored Credential key id ${keyId} used by rows removed-key has no configured key in credentialStore.keys`,
    );
  });

  it('No stored Credential needs no key', async () => {
    configFile([]);
    const moduleRef = await startModule();

    try {
      expect(moduleRef).toBeDefined();
    } finally {
      await moduleRef.close();
    }
  });

  it('No config file skips the key check', async () => {
    await seed('no-config');
    process.env.STEAD_CONFIG_PATH = join(tempDir, 'missing.jsonc');
    const moduleRef = await startModule();

    try {
      expect(moduleRef).toBeDefined();
    } finally {
      await moduleRef.close();
    }
  });

  it('A stored Credential without keys stops startup', async () => {
    await seed('missing-keys');
    configFile([]);

    await expect(startModule()).rejects.toThrow(
      'credentialStore.keys: required because the store holds Credentials',
    );
  });
});
