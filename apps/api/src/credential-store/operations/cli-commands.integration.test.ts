import { createServer } from 'node:http';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { isString } from '@workspace/runtime-safety';

import { CoreInfraModule } from '../../core-infra.module';
import { BUILT_IN_DEFAULTS } from '../../instance-config/llame-config';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { PgBossQueueService } from '../../queue/pgboss-queue.service';
import {
  CredentialCommandModule,
  CredentialMaintenanceModule,
} from './credential-operations.module';
import { runCredentialCommand } from './cli-commands';
import {
  CREDENTIAL_REFERENCES,
  CredentialOperations,
} from '../credential-operations';
import { CODEX_ISSUER } from '../codex-oauth';
import { CodexLoginService } from '../codex-login';
import type { PayloadBinding } from '../credential-cipher';
import { parseCredentialKeys } from '../credential-keys';
import { sealPayload } from '../credential-cipher';
import { StoredCredentialRepository } from '../stored-credential.repository';

type SqlClient = ReturnType<typeof postgres>;

const hasDb = Boolean(process.env.POSTGRES_URL);
const describeWithDb = hasDb ? describe : describe.skip;
const key = Buffer.alloc(32, 17).toString('base64');
const alternateKey = Buffer.alloc(32, 18).toString('base64');

function config(keys: ReadonlyArray<string>) {
  return { ...BUILT_IN_DEFAULTS, credentialStore: { keys } };
}

async function startRejectingIssuer() {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'invalid_grant' }));
  });

  const bound = Promise.withResolvers<number>();
  server.once('error', bound.reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();

    if (address === null || isString(address)) {
      bound.reject(new Error('issuer failed to bind'));
    } else {
      bound.resolve(address.port);
    }
  });
  const port = await bound.promise;

  return { server, issuer: `http://127.0.0.1:${port}` };
}

async function runLoginFailure(
  moduleRef: TestingModule,
  endpoint: string,
): Promise<{
  readonly code: number;
  readonly err: ReadonlyArray<string>;
  readonly out: ReadonlyArray<string>;
}> {
  const out: Array<string> = [];
  const err: Array<string> = [];
  const authorizationReady = Promise.withResolvers<string>();

  const command = runCredentialCommand(['login', 'codex-login'], {
    operations: moduleRef.get(CredentialOperations),
    login: moduleRef.get(CodexLoginService),
    endpoint: { issuer: endpoint },
    readAll: () => Promise.resolve(''),
    lines: (async function* () {})(),
    out: (line) => {
      out.push(line);
      authorizationReady.resolve(line);
    },
    err: (line) => err.push(line),
  });

  const authorization = new URL(await authorizationReady.promise);
  const redirect = authorization.searchParams.get('redirect_uri');
  const state = authorization.searchParams.get('state');

  if (redirect === null || state === null)
    throw new Error('invalid authorization URL');
  const callback = new URL(redirect);
  callback.searchParams.set('code', 'code-secret-value');
  callback.searchParams.set('state', state);
  await fetch(callback);

  return { code: await command, err, out };
}

describeWithDb('credential CLI commands', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  let originalConfigPath: string | undefined;
  let tempDir: string;
  const insertedIds: Array<string> = [];

  function maintenanceModule(
    references: ReadonlyMap<string, 'api-key' | 'openai-codex'>,
    keys: ReadonlyArray<string>,
  ) {
    return Test.createTestingModule({ imports: [CredentialMaintenanceModule] })
      .overrideProvider(CREDENTIAL_REFERENCES)
      .useValue(references)
      .overrideProvider(InstanceConfigService)
      .useValue({ config: config(keys) })
      .compile();
  }

  async function seed(
    name: string,
    service: 'static' | 'openai-codex',
  ): Promise<string> {
    const id = randomUUID();
    const kind = service === 'static' ? 'api_key' : 'oauth';

    const binding: PayloadBinding = {
      id,
      ownerUserId: null,
      name,
      service,
      kind,
    };

    const payload =
      service === 'static'
        ? { key: 'secret-value' }
        : {
            accessToken: 'access-secret',
            refreshToken: 'refresh-secret',
            idToken: 'id-secret',
            accountId: 'acct',
          };

    const sealed = sealPayload(parseCredentialKeys([key]), binding, payload);
    await repository.insertInstallation({
      id,
      name,
      service: binding.service,
      kind: binding.kind,
      ...sealed,
      expiresAt: null,
      accountLabel: service === 'static' ? null : 'person@example.test',
    });
    insertedIds.push(id);

    return id;
  }

  beforeAll(() => {
    sql = postgres(process.env.POSTGRES_URL!, { max: 5 });
    repository = new StoredCredentialRepository(drizzle({ client: sql }));
  });

  beforeEach(() => {
    originalConfigPath = process.env.LLAME_CONFIG_PATH;
    tempDir = mkdtempSync(join(tmpdir(), 'credential-cli-'));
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

    if (originalConfigPath === undefined) delete process.env.LLAME_CONFIG_PATH;
    else process.env.LLAME_CONFIG_PATH = originalConfigPath;
    rmSync(tempDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    if (sql) await sql.end();
  });

  it('A command starts no worker', async () => {
    const app = await NestFactory.createApplicationContext(
      CredentialMaintenanceModule,
      { logger: false },
    );

    await expect(
      Promise.resolve().then(() =>
        app.get(PgBossQueueService, { strict: false }),
      ),
    ).rejects.toThrow(Error);
    await expect(
      Promise.resolve().then(() => app.get(HttpAdapterHost, { strict: false })),
    ).rejects.toThrow(Error);
    await app.close();
  });

  it('Import prints no key and stores it', async () => {
    const moduleRef = await maintenanceModule(
      new Map([['static-name', 'api-key']]),
      [key],
    );

    await moduleRef.init();
    const out: Array<string> = [];
    const err: Array<string> = [];

    const code = await runCredentialCommand(['import', 'static-name'], {
      operations: moduleRef.get(CredentialOperations),
      login: moduleRef.get(CodexLoginService),
      endpoint: { issuer: CODEX_ISSUER },
      readAll: () => Promise.resolve('secret-value\n'),
      lines: (async function* () {})(),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });

    expect(code).toBe(0);
    expect(out).toEqual(['Credential static-name imported.']);
    expect([...out, ...err].join('\n')).not.toContain('secret-value');
    expect(
      await repository.findInstallationByName('static-name'),
    ).toBeDefined();
    await moduleRef.close();
  });

  it('A failed exchange logs no login material', async () => {
    const { server, issuer } = await startRejectingIssuer();

    const moduleRef = await maintenanceModule(
      new Map([['codex-login', 'openai-codex']]),
      [key],
    );

    const logger = vi
      .spyOn(Logger, 'error')
      .mockImplementation(() => undefined);

    await moduleRef.init();

    try {
      const result = await runLoginFailure(moduleRef, issuer);

      const output = [
        ...result.out,
        ...result.err,
        ...logger.mock.calls.flatMap((call) => call.map(String)),
      ].join('\n');

      expect(result.code).toBe(1);
      expect(output).not.toContain('code-secret-value');
      expect(output).not.toContain('code_verifier');
      expect(output).not.toContain('access_token');
      expect(output).not.toContain('refresh_token');
      expect(result.err).toEqual([
        'the token endpoint refused the authorization code',
      ]);
    } finally {
      logger.mockRestore();
      await moduleRef.close();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  });

  it('Status output has no token text', async () => {
    await seed('codex-status', 'openai-codex');

    const moduleRef = await maintenanceModule(
      new Map([['codex-status', 'openai-codex']]),
      [key],
    );

    await moduleRef.init();
    const out: Array<string> = [];

    const code = await runCredentialCommand(['status'], {
      operations: moduleRef.get(CredentialOperations),
      login: moduleRef.get(CodexLoginService),
      endpoint: { issuer: CODEX_ISSUER },
      readAll: () => Promise.resolve(''),
      lines: (async function* () {})(),
      out: (line) => out.push(line),
      err: () => undefined,
    });

    expect(code).toBe(0);
    expect(out.join('\n')).toContain('codex-status  openai-codex  active');
    expect(out.join('\n')).not.toContain('access-secret');
    expect(out.join('\n')).not.toContain('refresh-secret');
    await moduleRef.close();
  });

  it('Disconnect without key works through CredentialMaintenanceModule', async () => {
    await seed('lost-codex', 'openai-codex');

    const moduleRef = await maintenanceModule(
      new Map([['lost-codex', 'openai-codex']]),
      [],
    );

    await moduleRef.init();
    const out: Array<string> = [];

    const code = await runCredentialCommand(['disconnect', 'lost-codex'], {
      operations: moduleRef.get(CredentialOperations),
      login: moduleRef.get(CodexLoginService),
      endpoint: { issuer: CODEX_ISSUER },
      readAll: () => Promise.resolve(''),
      lines: (async function* () {})(),
      out: (line) => out.push(line),
      err: () => undefined,
    });

    expect(code).toBe(0);
    expect(out).toContain('Credential lost-codex deleted.');
    expect(out).toContain(
      'Revocation was not attempted: the key that encrypted it is not configured.',
    );
    expect(
      await repository.findInstallationByName('lost-codex'),
    ).toBeUndefined();
    await moduleRef.close();
  });

  it('A removed key stops startup', async () => {
    await seed('removed-login-key', 'static');
    const path = join(tempDir, 'config.jsonc');
    writeFileSync(
      path,
      JSON.stringify({ credentialStore: { keys: [alternateKey] } }),
    );
    process.env.LLAME_CONFIG_PATH = path;

    const moduleRef = await Test.createTestingModule({
      imports: [CoreInfraModule, CredentialCommandModule],
    })
      .overrideProvider(CREDENTIAL_REFERENCES)
      .useValue(new Map([['removed-login-key', 'api-key']]))
      .compile();

    await expect(moduleRef.init()).rejects.toThrow(Error);
    await moduleRef.close();
  });

  it('A stored Credential without keys stops startup', async () => {
    await seed('missing-login-key', 'static');
    const path = join(tempDir, 'config-empty.jsonc');
    writeFileSync(path, JSON.stringify({ credentialStore: { keys: [] } }));
    process.env.LLAME_CONFIG_PATH = path;

    const moduleRef = await Test.createTestingModule({
      imports: [CoreInfraModule, CredentialCommandModule],
    })
      .overrideProvider(CREDENTIAL_REFERENCES)
      .useValue(new Map([['missing-login-key', 'api-key']]))
      .compile();

    await expect(moduleRef.init()).rejects.toThrow(Error);
    await moduleRef.close();
  });
});
