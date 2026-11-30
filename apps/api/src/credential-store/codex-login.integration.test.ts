import * as fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { isString } from '@workspace/runtime-safety';
import type { Server } from 'node:http';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import type { Sql } from 'postgres';

import { InstanceConfigService } from '../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config-defaults';
import { StoredCredentialRepository } from './stored-credential.repository';
import { DEFAULT_ATTEMPT_MS, CodexLoginService } from './codex-login';
import type { CodexLoginIo } from './codex-login';
import { parseCredentialKeys } from './credential-keys';
import { CredentialResolver } from './credential-resolver';
import { DEFAULT_CREDENTIAL_REFRESH_OPTIONS } from './credential-refresh-options';
import { createCredentialFetch } from './credential-request';
import { openCodexLogin, sealPayload } from './credential-cipher';
import {
  CodexDeviceLoginDisabledError,
  CodexLoginError,
} from './codex-login-client';
import { fakeCodexJwt } from '../testing/codex-test-tokens';

type FsPathInput = fs.PathLike;

function trackCliPath(
  filePath: FsPathInput,
  codexHome: string,
  observed: Array<string>,
): void {
  const candidate = String(filePath);

  if (
    candidate === codexHome ||
    candidate.startsWith(`${codexHome}${path.sep}`)
  )
    observed.push(candidate);
}

const ring = parseCredentialKeys([Buffer.alloc(32, 21).toString('base64')]);

const accessToken = fakeCodexJwt({
  exp: Math.floor(Date.now() / 1000) + 3600,
});

const accountId = 'chatgpt-account-test';

const idToken = fakeCodexJwt({
  email: 'codex@example.test',
  'https://api.openai.com/auth': { chatgpt_account_id: accountId },
});

const refreshToken = 'refresh-token-issued-by-fake';

type SqlClient = Sql;

type CallbackOutput = {
  url: URL;
  state: string;
  redirect: string;
};

type LoginInput = {
  readonly service: CodexLoginService;
  readonly name: string;
  readonly issuer: string;
  readonly device?: boolean;
  readonly attemptMs?: number;
  readonly ports?: ReadonlyArray<number>;
  readonly lines?: LineQueue;
  readonly now?: () => number;
};

class LineQueue implements AsyncIterable<string> {
  private queue: Array<string> = [];
  private waiting: Array<(result: IteratorResult<string, void>) => void> = [];
  private closed = false;

  push(line: string): void {
    const waiter = this.waiting.shift();

    if (waiter !== undefined) waiter({ done: false, value: line });
    else this.queue.push(line);
  }

  [Symbol.asyncIterator](): AsyncIterator<string, void> {
    return {
      next: async (): Promise<IteratorResult<string, void>> => {
        const line = this.queue.shift();

        if (line !== undefined) return { done: false, value: line };

        if (this.closed) return { done: true, value: undefined };

        return new Promise<IteratorResult<string, void>>((resolve) =>
          this.waiting.push(resolve),
        );
      },
      return: () => {
        this.closed = true;

        for (const resolve of this.waiting.splice(0))
          resolve({ done: true, value: undefined });

        return Promise.resolve<IteratorResult<string, void>>({
          done: true,
          value: undefined,
        });
      },
    };
  }
}

function tokenServer(
  options: {
    readonly device?: boolean;
    readonly missingAccount?: boolean;
  } = {},
): Promise<{
  server: Server;
  issuer: string;
  requests: Array<string>;
  tokenBodies: Array<string>;
}> {
  const requests: Array<string> = [];
  const tokenBodies: Array<string> = [];

  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.url === '/oauth/token')
        tokenBodies.push(Buffer.concat(chunks).toString('utf8'));
    });
    requests.push(request.url ?? '');
    response.setHeader('content-type', 'application/json');

    if (request.url === '/oauth/token') {
      request.on('end', () => {
        response.end(
          JSON.stringify({
            access_token: accessToken,
            refresh_token: refreshToken,
            id_token: options.missingAccount
              ? fakeCodexJwt({ email: 'x@example.test' })
              : idToken,
          }),
        );
      });

      return;
    }

    if (request.url === '/api/accounts/deviceauth/usercode') {
      if (options.device === false) response.writeHead(404).end();
      else
        response.end(
          JSON.stringify({
            device_auth_id: 'device-auth',
            user_code: 'ABCD-EFGH',
            interval: 0.01,
          }),
        );

      return;
    }

    if (request.url === '/api/accounts/deviceauth/token') {
      response.end(
        JSON.stringify({
          authorization_code: 'device-code',
          code_verifier: 'device-verifier',
        }),
      );

      return;
    }

    response.writeHead(404).end();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();

      if (address === null || isString(address))
        reject(new Error('issuer did not bind'));
      else
        resolve({
          server,
          issuer: `http://127.0.0.1:${address.port}`,
          requests,
          tokenBodies,
        });
    });
  });
}

function loginIo(lines = new LineQueue()) {
  const outputs: Array<string> = [];
  let notify: (() => void) | undefined;

  return {
    lines,
    outputs,
    io: {
      lines,
      out: (line: string) => {
        outputs.push(line);
        notify?.();
        notify = undefined;
      },
      closeLines: () => {
        void lines[Symbol.asyncIterator]().return?.();
      },
    } satisfies CodexLoginIo,
    waitOutput: async (count: number) => {
      while (outputs.length < count)
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
    },
  };
}

function callbackFromOutput(output: string): CallbackOutput {
  const authorize = new URL(output);
  const redirect = authorize.searchParams.get('redirect_uri');
  const state = authorize.searchParams.get('state');

  if (redirect === null || state === null)
    throw new Error('authorize URL is incomplete');
  const url = new URL(redirect);
  url.searchParams.set('state', state);
  url.searchParams.set('code', 'authorization-code');

  return { url, state, redirect };
}

describe('Codex login', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  let service: CodexLoginService;
  const ids: Array<string> = [];
  const servers: Array<Server> = [];

  beforeAll(() => {
    const url = z.string().url().parse(process.env.POSTGRES_URL);
    sql = postgres(url, { max: 4 });
    repository = new StoredCredentialRepository(drizzle({ client: sql }));
    service = new CodexLoginService(
      repository,
      ring,
      new InstanceConfigService(),
    );
  });

  afterEach(async () => {
    for (const id of ids.splice(0)) {
      const row = await repository.findInstallationByName(id);

      if (row !== undefined)
        await repository.deleteById({
          id: row.id,
          expectedVersion: row.version,
        });
    }

    for (const server of servers.splice(0))
      await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => sql.end());

  async function issuer(
    options: {
      readonly device?: boolean;
      readonly missingAccount?: boolean;
    } = {},
  ) {
    const running = await tokenServer(options);
    servers.push(running.server);

    return running;
  }

  function start(input: LoginInput) {
    const output = loginIo(input.lines);

    const options = {
      endpoint: { issuer: input.issuer },
      device: input.device ?? false,
      ports: input.ports ?? [0],
      now: input.now ?? Date.now,
    };

    const promise =
      input.attemptMs === undefined
        ? input.service.login(input.name, output.io, options)
        : input.service.login(input.name, output.io, {
            ...options,
            attemptMs: input.attemptMs,
          });

    return { ...output, promise };
  }

  async function completeLocal(output: Array<string>) {
    const callback = firstCallback(output);
    const response = await fetch(callback.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Authorization received');

    return callback;
  }

  function firstCallback(output: Array<string>) {
    const line = output.at(0);

    if (line === undefined)
      throw new Error('the authorize URL was not printed');

    return callbackFromOutput(line);
  }

  it('A local login completes', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const running = start({ service, name, issuer: fake.issuer });
    await running.waitOutput(1);
    await completeLocal(running.outputs);
    const result = await running.promise;
    const row = await repository.findInstallationByName(name);
    expect(result.version).toBe(1);
    expect(row?.status).toBe('active');
    expect(row).toBeDefined();

    if (row !== undefined)
      expect(
        openCodexLogin(
          ring,
          {
            id: row.id,
            ownerUserId: null,
            name,
            service: 'openai-codex',
            kind: 'oauth',
          },
          row,
        ),
      ).toEqual({ accessToken, refreshToken, idToken, accountId });
  });

  it('The Codex CLI file is untouched', async () => {
    const name = `codex-${randomUUID()}`;
    const home = fs.mkdtempSync(path.join(tmpdir(), 'codex-cli-home-'));
    const codexHome = path.join(home, '.codex');
    fs.mkdirSync(codexHome);
    const authFile = path.join(codexHome, 'auth.json');
    const authBytes = Buffer.from('{"cli":"must stay untouched"}');
    fs.writeFileSync(authFile, authBytes);
    const fixedTime = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(authFile, fixedTime, fixedTime);
    const originalBytes = fs.readFileSync(authFile);
    const originalMtime = fs.statSync(authFile).mtimeMs;
    const observed: Array<string> = [];
    const previousHome = process.env.HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    const originalOpenSync = fs.openSync;
    const originalOpen = fs.promises.open;

    const openSync = vi
      .spyOn(fs, 'openSync')
      .mockImplementation(
        (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
          trackCliPath(file, codexHome, observed);

          return originalOpenSync(file, flags, mode ?? undefined);
        },
      );

    const open = vi
      .spyOn(fs.promises, 'open')
      .mockImplementation(
        (file: fs.PathLike, flags?: string | number, mode?: fs.Mode | null) => {
          trackCliPath(file, codexHome, observed);

          return originalOpen(file, flags, mode ?? undefined);
        },
      );

    const spies = [openSync, open];

    try {
      process.env.HOME = home;
      process.env.CODEX_HOME = codexHome;
      const fake = await issuer();
      const running = start({ service, name, issuer: fake.issuer });
      await running.waitOutput(1);
      await completeLocal(running.outputs);
      await running.promise;
      ids.push(name);

      const resolver = new CredentialResolver(
        {
          config: {
            ...BUILT_IN_DEFAULTS,
            credentialStore: {
              keys: [Buffer.alloc(32, 21).toString('base64')],
            },
          },
        },
        ring,
        repository,
        DEFAULT_CREDENTIAL_REFRESH_OPTIONS,
      );

      const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

      const request = createCredentialFetch({
        base,
        resolver,
        credential: { kind: 'codex', name },
        authorize: () => undefined,
      });

      await request('https://chatgpt.com/backend-api/codex/responses');

      const headers = new Headers(base.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`);
      expect(headers.get('chatgpt-account-id')).toBe(accountId);
      expect(observed).toEqual([]);
      spies.forEach((spy) => spy.mockRestore());
      expect(fs.readFileSync(authFile)).toEqual(originalBytes);
      expect(fs.statSync(authFile).mtimeMs).toBe(originalMtime);
    } finally {
      spies.forEach((spy) => spy.mockRestore());

      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;

      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;

      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('A callback with another state is refused', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const running = start({ service, name, issuer: fake.issuer });
    await running.waitOutput(1);
    const callback = firstCallback(running.outputs);
    callback.url.searchParams.set('state', 'wrong-state');
    expect((await fetch(callback.url)).status).toBe(400);
    expect(fake.requests).not.toContain('/oauth/token');
    await completeLocal(running.outputs);
    await running.promise;
    expect(await repository.findInstallationByName(name)).toBeDefined();
  });

  it('An expired attempt is refused', async () => {
    const name = `codex-${randomUUID()}`;
    const fake = await issuer();
    let now = 1000;

    const running = start({
      service,
      name,
      issuer: fake.issuer,
      attemptMs: DEFAULT_ATTEMPT_MS,
      now: () => now,
    });

    const loginResult = running.promise.then(
      () => null,
      (error: unknown) => error,
    );

    await running.waitOutput(1);
    now += DEFAULT_ATTEMPT_MS;
    await fetch(firstCallback(running.outputs).url);

    const error = await loginResult;
    expect(error).toBeInstanceOf(CodexLoginError);
    expect(error).toMatchObject({ message: 'the login attempt expired' });
    expect(fake.requests).not.toContain('/oauth/token');
    expect(await repository.findInstallationByName(name)).toBeUndefined();
    expect(DEFAULT_ATTEMPT_MS).toBe(600_000);
  });
  it('Loopback login uses the fallback port when the first port is occupied', async () => {
    const occupied = createServer();
    await new Promise<void>((resolve) =>
      occupied.listen(0, '127.0.0.1', resolve),
    );
    const address = occupied.address();

    if (address === null || isString(address))
      throw new Error('occupied callback port did not bind');

    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();

    const running = start({
      service,
      name,
      issuer: fake.issuer,
      ports: [address.port, 0],
    });

    try {
      await running.waitOutput(1);
      const callback = firstCallback(running.outputs);
      expect(Number(callback.url.port)).not.toBe(address.port);
      await fetch(callback.url);
      await running.promise;
    } finally {
      const closed = Promise.withResolvers<void>();
      occupied.close(() => closed.resolve());
      await closed.promise;
    }
  });

  it('A pasted address completes a remote login', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const lines = new LineQueue();
    const running = start({ service, name, issuer: fake.issuer, lines });
    await running.waitOutput(1);
    const callback = firstCallback(running.outputs);
    lines.push(callback.url.toString());
    await running.promise;
  });

  it('A pasted address with another port is refused', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const lines = new LineQueue();
    const running = start({ service, name, issuer: fake.issuer, lines });
    await running.waitOutput(1);
    const callback = firstCallback(running.outputs);
    callback.url.port = String(Number(callback.url.port) + 1);
    lines.push(callback.url.toString());
    await running.waitOutput(2);
    lines.push(firstCallback(running.outputs).url.toString());
    await running.promise;
  });

  it('A pasted address of another attempt is refused', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const lines = new LineQueue();
    const running = start({ service, name, issuer: fake.issuer, lines });
    await running.waitOutput(1);
    const callback = firstCallback(running.outputs);
    callback.url.searchParams.set('state', 'another-attempt');
    lines.push(callback.url.toString());
    await running.waitOutput(2);
    lines.push(firstCallback(running.outputs).url.toString());
    await running.promise;
  });

  it('An error callback with another state is refused', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const running = start({ service, name, issuer: fake.issuer });
    await running.waitOutput(1);
    const callback = firstCallback(running.outputs);
    callback.url.searchParams.set('state', 'foreign-state');
    callback.url.searchParams.set('error', 'access_denied');
    expect((await fetch(callback.url)).status).toBe(400);
    expect(fake.requests).not.toContain('/oauth/token');
    await completeLocal(running.outputs);
    await running.promise;
  });
  it('A pasted authorization denial ends the login', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();
    const lines = new LineQueue();
    const running = start({ service, name, issuer: fake.issuer, lines });
    await running.waitOutput(1);
    const callback = firstCallback(running.outputs);
    callback.url.searchParams.set('error', 'access_denied');
    lines.push(callback.url.toString());

    await expect(running.promise).rejects.toThrow('Codex authorization failed');
    expect(fake.requests).not.toContain('/oauth/token');
    expect(await repository.findInstallationByName(name)).toBeUndefined();
  });

  it('A device login completes', async () => {
    const name = `codex-${randomUUID()}`;
    ids.push(name);
    const fake = await issuer();

    const running = start({
      service,
      name,
      issuer: fake.issuer,
      device: true,
    });

    await running.promise;
    expect(running.outputs.at(0)).toContain('ABCD-EFGH');
    const exchange = new URLSearchParams(fake.tokenBodies.at(0) ?? '');
    expect(exchange.get('code')).toBe('device-code');
    expect(exchange.get('code_verifier')).toBe('device-verifier');
    expect(exchange.get('redirect_uri')).toBe(
      `${fake.issuer}/deviceauth/callback`,
    );
    expect(await repository.findInstallationByName(name)).toBeDefined();
  });

  it('Device login is not enabled', async () => {
    const name = `codex-${randomUUID()}`;
    const fake = await issuer({ device: false });

    const running = start({
      service,
      name,
      issuer: fake.issuer,
      device: true,
    });

    await expect(running.promise).rejects.toThrow(
      CodexDeviceLoginDisabledError,
    );
    expect(running.outputs).toEqual([]);
  });

  it('An answer without an account id fails the login', async () => {
    const name = `codex-${randomUUID()}`;
    const fake = await issuer({ missingAccount: true });
    const running = start({ service, name, issuer: fake.issuer });
    await running.waitOutput(1);
    await completeLocal(running.outputs);
    await expect(running.promise).rejects.toThrow(CodexLoginError);
    expect(await repository.findInstallationByName(name)).toBeUndefined();
  });

  it('A login replaces a Credential that needs login', async () => {
    const name = `codex-${randomUUID()}`;
    const id = randomUUID();

    const binding = {
      id,
      ownerUserId: null,
      name,
      service: 'openai-codex' as const,
      kind: 'oauth' as const,
    };

    const sealed = sealPayload(ring, binding, {
      accessToken,
      refreshToken,
      idToken,
      accountId,
    });

    const original = await repository.insertInstallation({
      id,
      name,
      service: 'openai-codex',
      kind: 'oauth',
      ...sealed,
      expiresAt: new Date(Date.now() + 60_000),
      accountLabel: null,
    });

    ids.push(name);
    await repository.markNeedsLogin({ id, expectedVersion: original.version });
    const fake = await issuer();
    const running = start({ service, name, issuer: fake.issuer });
    await running.waitOutput(1);
    await completeLocal(running.outputs);
    const result = await running.promise;
    expect(result.version).toBe(original.version + 2);
    expect((await repository.findInstallationByName(name))?.status).toBe(
      'active',
    );
  });

  it('Login refuses a stored Credential of another kind', async () => {
    const name = `codex-${randomUUID()}`;
    const id = randomUUID();

    const binding = {
      id,
      ownerUserId: null,
      name,
      service: 'static' as const,
      kind: 'api_key' as const,
    };

    const row = await repository.insertInstallation({
      id,
      name,
      service: 'static',
      kind: 'api_key',
      ...sealPayload(ring, binding, { key: 'existing-static-key' }),
      expiresAt: null,
      accountLabel: null,
    });

    ids.push(name);
    const fake = await issuer();
    const running = start({ service, name, issuer: fake.issuer });

    await running.waitOutput(1);
    await completeLocal(running.outputs);
    await expect(running.promise).rejects.toThrow(
      `${name} holds a api-key Credential; disconnect it first`,
    );
    expect(await repository.findById(row.id)).toEqual(row);
  });

  it('Login is refused when no keys are configured', async () => {
    const fake = await issuer();

    const noKeyService = new CodexLoginService(
      repository,
      parseCredentialKeys([]),
      new InstanceConfigService(),
    );

    await expect(
      noKeyService.login(`codex-${randomUUID()}`, loginIo().io, {
        endpoint: { issuer: fake.issuer },
        device: true,
      }),
    ).rejects.toThrow(CodexLoginError);
    expect(fake.requests).toEqual([]);
  });
});
