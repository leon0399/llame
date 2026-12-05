import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { Server } from 'node:net';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { sql } from 'drizzle-orm';

import { WorkerModule } from '../worker.module';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import type { SteadConfig } from '../instance-config/stead-config';
import type { SystemModelCatalogEntry } from '../models/model-catalog';
import { TenantDbService, type Db } from '../db/tenant-db.service';
import { QUEUE, type Queue } from '../queue/queue';
import { createUser, dispatchRun, seedRun } from '../testing/worker-harness';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { RUNS_QUEUE } from './run-queues';
import { CREDENTIAL_REFRESH_OPTIONS } from '../credential-store/credential-refresh-options';
import { parseCredentialKeys } from '../credential-store/credential-keys';
import { sealPayload } from '../credential-store/storage/credential-cipher';
import { StoredCredentialRepository } from '../credential-store/storage/stored-credential.repository';
import { fakeCodexJwt } from '../testing/codex-test-tokens';
import { startLocalDaemon, type LocalDaemon } from '../testing/local-daemon';
import { MachineConnector } from '../machines/machine-connector.service';
import { MachinesService } from '../machines/machines.service';
import { waitFor } from '../testing/support';

if (!process.env.TEST_DATABASE_URL) {
  throw new Error(
    'codex-credential-runs.integration.test.ts requires TEST_DATABASE_URL',
  );
}

const MODEL_ID = 'system:codex:integration';

const CODEX: SystemModelCatalogEntry = {
  id: MODEL_ID,
  source: 'system',
  contextWindowTokens: 128_000,
  input: ['text'],
  provider: 'codex',
  providerModelId: 'gpt-5-codex',
  systemPromptTemplate: 'Integration prompt',
  systemPromptSource: 'project_default',
  referencesSkills: false,
};

const KEY = Buffer.alloc(32, 37).toString('base64');
const KEY_RING = parseCredentialKeys([KEY]);
const CODEX_NAME = 'codex-main';
const OTHER_MODEL_ID = 'system:openai:integration';

const OTHER: SystemModelCatalogEntry = {
  ...CODEX,
  id: OTHER_MODEL_ID,
  provider: 'other',
  providerModelId: 'gpt-4o-mini',
};

const REFRESHED_ACCESS_TOKEN = fakeCodexJwt({
  exp: Math.floor(Date.now() / 1000) + 3600,
  jti: 'codex-refreshed-access',
});

const OTHER_STREAM = [
  `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'other-item' } })}\n\n`,
  `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'other-item', delta: 'other provider works' })}\n\n`,
  `data: ${JSON.stringify({ type: 'response.completed', response: { incomplete_details: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
  'data: [DONE]\n\n',
].join('');

const ACCOUNT_ID = 'account-integration-secret';

const ACCESS_TOKEN = fakeCodexJwt({
  exp: Math.floor(Date.now() / 1000) + 3600,
  jti: 'codex-original-access',
});

const REFRESH_TOKEN = 'refresh-integration-token';

const ID_TOKEN = fakeCodexJwt({
  'https://api.openai.com/auth': { chatgpt_account_id: ACCOUNT_ID },
});

const HOST = 'codex-credential-run-host';

const CONFIG: SteadConfig = {
  ...BUILT_IN_DEFAULTS,
  credentialStore: { keys: [KEY] },
  defaults: {
    ...BUILT_IN_DEFAULTS.defaults,
    selector: MODEL_ID,
    titleGenerationSelector: null,
  },
  providers: [
    { id: 'codex', type: 'openai-codex', credential: CODEX_NAME, headers: {} },
    {
      id: 'other',
      type: 'openai-responses',
      key: 'static-other-key',
      credential: null,
      baseUrl: 'https://other.example.test/v1',
      headers: {},
    },
  ],
  models: [CODEX, OTHER],
  tools: {
    ...BUILT_IN_DEFAULTS.tools,
    allowed: ['bash'],
    permissions: { bash: { allow: true } },
  },
  machines: { local: HOST, default: HOST, hosts: { [HOST]: {} } },
};

type IssuerAnswer = { status: number; body: string };

type RefreshBarrier = {
  started: Promise<void>;
  signalStarted: () => void;
  released: Promise<void>;
  release: () => void;
};

function createRefreshBarrier(): RefreshBarrier {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  return {
    started: started.promise,
    signalStarted: started.resolve,
    released: released.promise,
    release: released.resolve,
  };
}

function bashCallEvents(id: string, callId: string, command: string) {
  const argumentsJson = JSON.stringify({
    i: 'Running scripted shell command',
    command,
  });

  return [
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        type: 'function_call',
        id,
        call_id: callId,
        name: 'bash',
        arguments: '',
      },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: id,
      output_index: 0,
      delta: argumentsJson,
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'function_call',
        id,
        call_id: callId,
        name: 'bash',
        arguments: argumentsJson,
        status: 'completed',
      },
    },
    {
      type: 'response.completed',
      response: {
        incomplete_details: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
}

function bindingFor(id: string) {
  return {
    id,
    ownerUserId: null,
    name: CODEX_NAME,
    service: 'openai-codex' as const,
    kind: 'oauth' as const,
  };
}

describe('Codex Credential Runs through the worker', () => {
  let moduleRef: TestingModule | undefined;
  let tenantDb: TenantDbService;
  let queue: Queue;
  let userId: string;
  let issuer: Server;
  let daemon: LocalDaemon | undefined;
  let issuerUrl = '';
  let requests: Array<{ url: string; headers: Headers; body: string }> = [];
  let refreshAnswer: IssuerAnswer;
  let responseCalls = 0;
  let issuerCalls = 0;
  let refreshBarrier: RefreshBarrier | undefined;
  let toolResultToken = REFRESHED_ACCESS_TOKEN;

  let rejectionMode:
    | 'none'
    | 'peer-refreshed'
    | 'refresh-after-rejection'
    | 'second-rejection'
    | 'echo-account'
    | 'print-refreshed' = 'none';

  let toolGate: string | undefined;
  let previousFetch: typeof globalThis.fetch;

  function app(): TestingModule {
    if (!moduleRef) throw new Error('Codex Run fixture is not booted.');

    return moduleRef;
  }

  async function finishIssuerResponse(
    request: IncomingMessage,
    response: ServerResponse,
    body: string,
  ): Promise<void> {
    issuerCalls += 1;

    const current = refreshAnswer;

    const parsedHeaders = z
      .record(z.string(), z.union([z.string(), z.array(z.string())]))
      .parse(request.headers);

    const headers = new Headers();

    for (const [name, value] of Object.entries(parsedHeaders))
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    requests.push({ url: request.url ?? '', headers, body });

    if (refreshBarrier) {
      refreshBarrier.signalStarted();
      await refreshBarrier.released;
    }

    response.writeHead(current.status, { 'content-type': 'application/json' });
    response.end(current.body);
  }

  beforeAll(async () => {
    process.env.POSTGRES_URL = z
      .string()
      .url()
      .parse(process.env.TEST_DATABASE_URL);
    process.env.PGBOSS_SCHEMA = `codex_runs_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    issuer = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        body += z.string().parse(chunk);
      });
      request.on('end', () => {
        void finishIssuerResponse(request, response, body);
      });
    });
    await new Promise<void>((resolve) =>
      issuer.listen(0, '127.0.0.1', resolve),
    );

    const address = z
      .object({ port: z.number().int().positive() })
      .parse(issuer.address());

    issuerUrl = `http://127.0.0.1:${address.port}`;
    refreshAnswer = {
      status: 200,
      body: JSON.stringify({
        access_token: REFRESHED_ACCESS_TOKEN,
        refresh_token: 'refresh-rotated-token',
        id_token: ID_TOKEN,
      }),
    };

    daemon = startLocalDaemon({ roots: [process.cwd()], name: HOST });

    moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(InstanceConfigService)
      .useValue({ config: CONFIG, productUserAgent: 'stead/codex-integration' })
      .overrideProvider(CREDENTIAL_REFRESH_OPTIONS)
      .useValue({
        issuer: issuerUrl,
        leaseMs: 30_000,
        renewMs: 10_000,
        exchangeTimeoutMs: 5000,
        waitMs: 10_000,
        pollMs: 25,
        writeRetryMs: 1000,
        abandonedMs: 105_000,
        preSendRetries: 3,
        expiryMarginMs: 0,
      })
      .overrideProvider(MachineConnector)
      .useValue(daemon.connector)
      .overrideProvider(MachinesService)
      .useValue({
        list: () => Promise.resolve(daemon?.connector.names() ?? []),
      })
      .compile();
    await moduleRef.init();
    tenantDb = app().get(TenantDbService, { strict: false });
    queue = app().get<Queue>(QUEUE, { strict: false });
    userId = await createUser(
      app().get<Db>('DB_DEV', { strict: false }),
      'codex-credential-runs',
    );
    previousFetch = globalThis.fetch;

    const fetchStub: typeof globalThis.fetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : z.string().url().parse(input);

      if (url.includes('other.example.test')) {
        return new Response(OTHER_STREAM, {
          headers: { 'content-type': 'text/event-stream' },
        });
      }

      if (!url.includes('/backend-api/codex/responses'))
        return previousFetch(input, init);
      responseCalls += 1;
      const headers = new Headers(init?.headers);
      const body = z.string().parse(init?.body);
      requests.push({ url, headers, body });

      if (responseCalls > 1 && rejectionMode === 'echo-account')
        return new Response(
          JSON.stringify({
            error: { message: `upstream echoed ${ACCOUNT_ID}` },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );

      if (
        responseCalls === 1 &&
        (rejectionMode === 'peer-refreshed' ||
          rejectionMode === 'refresh-after-rejection' ||
          rejectionMode === 'second-rejection')
      ) {
        if (rejectionMode === 'peer-refreshed') {
          await replaceCredential(
            fakeCodexJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
          );
        }

        return new Response(
          JSON.stringify({ error: { message: 'unauthorized' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }

      if (responseCalls === 2 && rejectionMode === 'second-rejection')
        return new Response(
          JSON.stringify({ error: { message: 'unauthorized after refresh' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );

      const step = responseCalls;

      const eventData =
        step === 1
          ? bashCallEvents(
              'call-item',
              'call-tool',
              rejectionMode === 'echo-account'
                ? `printf ${ACCOUNT_ID}`
                : step === 1 && toolGate
                  ? `while [ ! -e ${toolGate} ]; do sleep 0.05; done; printf tool-result`
                  : 'printf tool-result',
            )
          : [
              {
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'message', id: `item-${step}` },
              },
              {
                type: 'response.output_text.delta',
                item_id: `item-${step}`,
                delta: 'Completed Codex run.',
              },
              {
                type: 'response.completed',
                response: {
                  incomplete_details: null,
                  usage: { input_tokens: 1, output_tokens: 1 },
                },
              },
            ];

      const toolPrint = rejectionMode === 'print-refreshed' && step === 2;

      const events = toolPrint
        ? bashCallEvents(
            'print-item',
            'print-token',
            `printf ${toolResultToken}`,
          )
        : eventData;

      const stream = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;

      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    globalThis.fetch = fetchStub;
  }, 60_000);

  afterEach(async () => {
    const repository = app().get(StoredCredentialRepository, { strict: false });
    const row = await repository.findInstallationByName(CODEX_NAME);

    if (row)
      await repository.deleteById({ id: row.id, expectedVersion: row.version });
    requests = [];
    responseCalls = 0;
    toolGate = undefined;
    rejectionMode = 'none';
    refreshBarrier?.release();
    refreshBarrier = undefined;
    toolResultToken = REFRESHED_ACCESS_TOKEN;
    CONFIG.defaults.titleGenerationSelector = null;
    refreshAnswer = {
      status: 200,
      body: JSON.stringify({
        access_token: REFRESHED_ACCESS_TOKEN,
        refresh_token: 'refresh-rotated-token',
        id_token: ID_TOKEN,
      }),
    };
  });

  afterAll(async () => {
    globalThis.fetch = previousFetch;

    if (moduleRef) await moduleRef.close();

    if (issuer)
      await new Promise<void>((resolve) => issuer.close(() => resolve()));
    daemon?.dispose();
  });

  async function storedCredential(
    input: { accessToken?: string; expiresInSeconds?: number } = {},
  ) {
    const repository = app().get(StoredCredentialRepository, { strict: false });
    const id = randomUUID();
    const accessToken = input.accessToken ?? ACCESS_TOKEN;

    const expiresAt = new Date(
      Date.now() + (input.expiresInSeconds ?? 3600) * 1000,
    );

    const binding = bindingFor(id);

    await repository.insertInstallation({
      ...binding,
      ...sealPayload(KEY_RING, binding, {
        accessToken,
        refreshToken: REFRESH_TOKEN,
        idToken: ID_TOKEN,
        accountId: ACCOUNT_ID,
      }),
      expiresAt,
      accountLabel: null,
    });
  }

  async function replaceCredential(
    accessToken: string,
    refreshToken = 'peer-refreshed-token',
  ) {
    const repository = app().get(StoredCredentialRepository, { strict: false });
    const row = await repository.findInstallationByName(CODEX_NAME);

    if (!row) throw new Error('Credential row missing during peer refresh.');

    const binding = bindingFor(row.id);

    await repository.replacePayload({
      ...binding,
      expectedVersion: row.version,
      ...sealPayload(KEY_RING, binding, {
        accessToken,
        refreshToken,
        idToken: ID_TOKEN,
        accountId: ACCOUNT_ID,
      }),
      expiresAt: new Date(Date.now() + 3_600_000),
      accountLabel: null,
    });
  }

  async function run(text = 'Use bash and finish.', modelId = MODEL_ID) {
    const seeded = await seedRun({
      tenantDb,
      userId,
      modelId,
      text,
      permissionMode: 'default',
    });

    const queueJobId = await dispatchRun({
      queue,
      ...seeded,
      userId,
      modelId,
      userMessage: seeded.userMessage,
    });

    return { ...seeded, queueJobId };
  }

  async function settled(runId: string) {
    return waitFor(
      async () => {
        const result = await tenantDb.runAs(userId, (tx) =>
          new RunsRepository(tx).findById(runId, userId),
        );

        return result &&
          ['completed', 'failed', 'cancelled'].includes(result.status)
          ? result
          : undefined;
      },
      10_000,
      'Codex Run settle',
    );
  }

  async function expireDuringBash(runId: string, gate: string) {
    await waitFor(
      async () =>
        (
          await tenantDb.runAs(userId, (tx) =>
            new RunEventsRepository(tx).listByRunId(runId, userId),
          )
        ).some((event) => event.eventType === 'tool.started')
          ? true
          : undefined,
      10_000,
      'Codex bash tool start',
    );

    await tenantDb.runAs(userId, async (tx) => {
      await tx.execute(
        sql`select set_config('app.credential_system', '1', true)`,
      );
      await tx.execute(
        sql`update stored_credentials set expires_at = now() - interval '1 second' where name = ${CODEX_NAME}`,
      );
    });

    writeFileSync(gate, '');
  }

  it('The Codex CLI file is untouched', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'codex-cli-run-'));
    const codexHome = path.join(home, '.codex');
    const authFile = path.join(codexHome, 'auth.json');
    mkdirSync(authFile, { recursive: true });
    const authFileBefore = statSync(authFile);
    const previousHome = process.env.HOME;
    const previousCodexHome = process.env.CODEX_HOME;

    try {
      process.env.HOME = home;
      process.env.CODEX_HOME = codexHome;
      await storedCredential({ expiresInSeconds: -1 });
      const runSeed = await run();
      expect((await settled(runSeed.runId)).status).toBe('completed');
      expect(issuerCalls).toBeGreaterThan(0);
      expect(responseCalls).toBeGreaterThanOrEqual(2);
      const authFileAfter = statSync(authFile);
      expect(authFileAfter.isDirectory()).toBe(true);
      expect(authFileAfter.ino).toBe(authFileBefore.ino);
      expect(authFileAfter.mtimeMs).toBe(authFileBefore.mtimeMs);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;

      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;

      rmSync(home, { recursive: true, force: true });
    }
  });

  it('A tool-capable Codex Run spans expiry', async () => {
    CONFIG.defaults.titleGenerationSelector = MODEL_ID;
    await storedCredential();
    const gate = path.join(process.cwd(), `.codex-run-gate-${randomUUID()}`);
    toolGate = gate;
    const runSeed = await run();

    try {
      await expireDuringBash(runSeed.runId, gate);
      const result = await settled(runSeed.runId);
      expect(result.status).toBe('completed');
      expect(responseCalls).toBeGreaterThanOrEqual(2);

      const codexRequests = requests.filter((request) =>
        request.url.includes('/backend-api/codex/responses'),
      );

      expect(codexRequests).toHaveLength(responseCalls);
      expect(codexRequests[0]?.body).toContain('"name":"bash"');
      expect(codexRequests[1]?.body).toContain('"type":"function_call_output"');
      expect(codexRequests[0]?.headers.get('authorization')).toBe(
        `Bearer ${ACCESS_TOKEN}`,
      );

      for (const request of codexRequests.slice(1)) {
        expect(request.headers.get('authorization')).toBe(
          `Bearer ${REFRESHED_ACCESS_TOKEN}`,
        );
        expect(request.headers.get('chatgpt-account-id')).toBe(ACCOUNT_ID);
      }

      expect(requests.some((request) => request.url === '/oauth/token')).toBe(
        true,
      );
    } finally {
      writeFileSync(gate, '');
      rmSync(gate, { force: true });
      toolGate = undefined;
    }
  });

  it('A Run spans the expiry of an access token', async () => {
    await storedCredential();
    const gate = path.join(process.cwd(), `.codex-run-gate-${randomUUID()}`);
    toolGate = gate;
    const runSeed = await run();

    try {
      await expireDuringBash(runSeed.runId, gate);
      expect((await settled(runSeed.runId)).status).toBe('completed');
      expect(requests.some((request) => request.url === '/oauth/token')).toBe(
        true,
      );
    } finally {
      writeFileSync(gate, '');
      rmSync(gate, { force: true });
      toolGate = undefined;
    }
  });

  it('A peer already refreshed', async () => {
    await storedCredential();
    rejectionMode = 'peer-refreshed';
    const runSeed = await run();
    expect((await settled(runSeed.runId)).status).toBe('completed');
    expect(requests.some((request) => request.url === '/oauth/token')).toBe(
      false,
    );
  });

  it('A refresh after the rejection', async () => {
    await storedCredential();
    rejectionMode = 'refresh-after-rejection';
    const runSeed = await run();
    expect((await settled(runSeed.runId)).status).toBe('completed');
    expect(requests.some((request) => request.url === '/oauth/token')).toBe(
      true,
    );
  });
  it('A second rejection logs the login command', async () => {
    await storedCredential();
    rejectionMode = 'second-rejection';

    const warning = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {
        expect(responseCalls).toBe(2);
      });

    try {
      const runSeed = await run();
      const result = await settled(runSeed.runId);

      expect(result.status).toBe('failed');
      expect(JSON.stringify(warning.mock.calls)).toContain(
        `credential:login ${CODEX_NAME}`,
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('A reused refresh token needs login', async () => {
    await storedCredential({ expiresInSeconds: -1 });
    refreshAnswer = {
      status: 400,
      body: JSON.stringify({ error: 'refresh_token_reused' }),
    };
    const runSeed = await run();
    const result = await settled(runSeed.runId);
    const repository = app().get(StoredCredentialRepository, { strict: false });

    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).toContain('"code":"auth"');
    expect((await repository.findInstallationByName(CODEX_NAME))?.status).toBe(
      'needs_login',
    );
  });

  it('A login after needs login', async () => {
    await storedCredential({ expiresInSeconds: -1 });
    refreshAnswer = {
      status: 400,
      body: JSON.stringify({ error: 'refresh_token_reused' }),
    };
    const failedRun = await run();
    expect((await settled(failedRun.runId)).status).toBe('failed');
    const repository = app().get(StoredCredentialRepository, { strict: false });
    const row = await repository.findInstallationByName(CODEX_NAME);
    expect(row).toBeDefined();

    if (!row) throw new Error('needs-login Credential row missing');

    await replaceCredential(ACCESS_TOKEN, 'login-refresh-token');
    const nextRun = await run();
    expect((await settled(nextRun.runId)).status).toBe('completed');
  });

  it('A refreshed token is redacted from a tool result', async () => {
    const refreshedToken = fakeCodexJwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: 'tool-result-access-token',
    });

    toolResultToken = refreshedToken;
    refreshAnswer = {
      status: 200,
      body: JSON.stringify({
        access_token: refreshedToken,
        refresh_token: 'refresh-rotated-token',
        id_token: ID_TOKEN,
      }),
    };
    await storedCredential({ expiresInSeconds: -1 });
    rejectionMode = 'print-refreshed';
    const runSeed = await run();
    const result = await settled(runSeed.runId);
    expect(result.status).toBe('completed');

    const toolEvents = await tenantDb.runAs(userId, (tx) =>
      new RunEventsRepository(tx).listByRunId(runSeed.runId, userId, {
        eventTypes: ['tool.completed'],
      }),
    );

    expect(toolEvents).not.toHaveLength(0);
    expect(JSON.stringify(toolEvents)).toContain('[REDACTED]');
    expect(JSON.stringify(toolEvents)).not.toContain(refreshedToken);
  });

  it('An echoed account id is redacted', async () => {
    await storedCredential();
    rejectionMode = 'echo-account';

    const errorLog = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    try {
      const failedRun = await run();
      const failure = await settled(failedRun.runId);
      expect(failure.status).toBe('failed');

      const events = await tenantDb.runAs(userId, (tx) =>
        new RunEventsRepository(tx).listByRunId(failedRun.runId, userId),
      );

      const toolEvents = events.filter(
        (event) => event.eventType === 'tool.completed',
      );

      expect(JSON.stringify(toolEvents)).toContain('[REDACTED]');
      expect(JSON.stringify(failure)).not.toContain(ACCOUNT_ID);
      expect(JSON.stringify(toolEvents)).not.toContain(ACCOUNT_ID);
      expect(errorLog).toHaveBeenCalled();
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(ACCOUNT_ID);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('A Credential with no login fails only its Runs', async () => {
    const runSeed = await run();
    const failed = await settled(runSeed.runId);
    expect(failed.status).toBe('failed');
    expect(JSON.stringify(failed)).toContain('auth');
    const other = await run('other provider is available', OTHER_MODEL_ID);
    expect((await settled(other.runId)).status).toBe('completed');
  });

  it('A login after the failure works without a restart', async () => {
    const runSeed = await run();
    expect((await settled(runSeed.runId)).status).toBe('failed');
    await storedCredential();
    const next = await run();
    expect((await settled(next.runId)).status).toBe('completed');
  });

  it('The owner sees the Credential name', async () => {
    const warning = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    try {
      const runSeed = await run();
      const result = await settled(runSeed.runId);

      expect(JSON.stringify(result)).toContain(
        `Credential \`${CODEX_NAME}\` needs a new login by the operator.`,
      );
      const ownerOutput = JSON.stringify(result);
      expect(ownerOutput).not.toContain('pnpm');
      expect(ownerOutput).not.toContain('credential:');
      expect(ownerOutput).not.toContain(ACCOUNT_ID);
      expect(JSON.stringify(warning.mock.calls)).toContain(
        `credential:login ${CODEX_NAME}`,
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('Disconnect during a refresh', async () => {
    const barrier = createRefreshBarrier();
    refreshBarrier = barrier;
    await storedCredential({ expiresInSeconds: -1 });
    const runSeed = await run();
    await barrier.started;

    const repository = app().get(StoredCredentialRepository, { strict: false });
    const row = await repository.findInstallationByName(CODEX_NAME);

    if (!row) throw new Error('Credential row missing during refresh.');
    await repository.deleteById({ id: row.id, expectedVersion: row.version });
    barrier.release();

    expect((await settled(runSeed.runId)).status).toBe('failed');
    expect(await repository.findInstallationByName(CODEX_NAME)).toBeUndefined();
  });

  it('A Credential that needs login is terminal', async () => {
    await storedCredential({ expiresInSeconds: -1 });
    refreshAnswer = {
      status: 400,
      body: JSON.stringify({ error: 'refresh_token_reused' }),
    };
    const runSeed = await run();
    const result = await settled(runSeed.runId);
    const queueJobId = runSeed.queueJobId;

    if (queueJobId === null)
      throw new Error('terminal Credential Run was not enqueued');
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).toContain('auth');
    await waitFor(
      async () =>
        (await queue.jobState(RUNS_QUEUE, queueJobId)) === 'completed'
          ? true
          : undefined,
      5000,
      'terminal Credential job completion',
    );
  });
});
