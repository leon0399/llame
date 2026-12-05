import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import type { SteadConfig } from '../../instance-config/stead-config';
import { ModelsService } from '../../models/models.service';
import { CredentialResolver } from '../credential-resolver';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';
import { CREDENTIAL_REFERENCES } from './credential-operations';
import { CredentialCommandModule } from './credential-operations.module';
import { MessagesRepository } from '../../chats/chats-repository';
import {
  RunEventsRepository,
  RunsRepository,
} from '../../runs/runs-repository';
import {
  bootWorkerHarness,
  createUser,
  seedAndDispatchRun,
} from '../../testing/worker-harness';
import { waitFor } from '../../testing/support';

const databaseUrl = z.string().url().parse(process.env.POSTGRES_URL);
const encryptionKey = Buffer.alloc(32, 17).toString('base64');
const providerKey = 'gw-key-9f8e7d6c5b4a3210';
const replacementKey = 'gw-new-key-0123456789abcdef';
const MODEL_ID = 'gw-model';

const SSE_BODY = [
  'data: {"id":"chunk-1","object":"chat.completion.chunk","created":0,"model":"test-model","choices":[{"index":0,"delta":{"content":"served"},"finish_reason":null}]}',
  'data: {"id":"chunk-2","object":"chat.completion.chunk","created":0,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: [DONE]',
  '',
].join('\n\n');

function config(baseUrl: string): SteadConfig {
  return {
    ...BUILT_IN_DEFAULTS,
    credentialStore: { keys: [encryptionKey] },
    credentialReferences: new Map<string, 'api-key' | 'openai-codex'>([
      ['gw', 'api-key'],
    ]),
    defaults: { selector: MODEL_ID, titleGenerationSelector: MODEL_ID },
    providers: [
      {
        id: 'gw',
        type: 'openai-completions',
        credential: 'gw',
        key: null,
        baseUrl,
        headers: {},
      },
    ],
    models: [
      {
        id: MODEL_ID,
        source: 'system',
        provider: 'gw',
        providerModelId: 'test-model',
        name: 'Gateway test model',
        contextWindowTokens: 4096,
        input: ['text'],
        systemPromptTemplate: 'test',
        systemPromptSource: 'project_default',
        referencesSkills: false,
      },
    ],
  };
}

type ProviderReply = { readonly body: string; readonly status: number };

type ProviderStub = {
  readonly authorization: () => string | null;
  readonly authorizations: () => ReadonlyArray<string | null>;
};

function installProviderStub(
  response: ProviderReply = { body: SSE_BODY, status: 200 },
  replyForRequest?: (
    authorization: string | null,
    requestNumber: number,
  ) => ProviderReply,
): ProviderStub {
  let authorization: string | null = null;
  const authorizations: Array<string | null> = [];

  const fetcher = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers =
        input instanceof Request ? input.headers : new Headers(init?.headers);

      authorization = headers.get('authorization');
      authorizations.push(authorization);

      const reply =
        replyForRequest?.(authorization, authorizations.length - 1) ?? response;

      return Promise.resolve(
        new Response(reply.body, {
          status: reply.status,
          headers: {
            'content-type':
              reply.status === 200 ? 'text/event-stream' : 'application/json',
          },
        }),
      );
    },
  );

  vi.stubGlobal('fetch', fetcher);

  return {
    authorization: () => authorization,
    authorizations: () => authorizations,
  };
}

function importProviderKey(configPath: string, key: string): string {
  return execFileSync(
    'npx',
    ['tsx', 'src/credential-store/operations/cli.ts', 'import', 'gw'],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        POSTGRES_URL: databaseUrl,
        STEAD_CONFIG_PATH: configPath,
      },
      input: `${key}\n`,
      encoding: 'utf8',
    },
  );
}

async function commandModule(configValue: SteadConfig): Promise<TestingModule> {
  return Test.createTestingModule({ imports: [CredentialCommandModule] })
    .overrideProvider(CREDENTIAL_REFERENCES)
    .useValue(new Map([['gw', 'api-key']]))
    .overrideProvider(InstanceConfigService)
    .useValue({ config: configValue, productUserAgent: 'stead/test' })
    .compile();
}

async function deleteImportedKey(
  repository: StoredCredentialRepository,
): Promise<void> {
  const row = await repository.findInstallationByName('gw');

  if (row !== undefined)
    await repository.deleteById({ id: row.id, expectedVersion: row.version });
}

describe('credential command and model request', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('An imported key serves a request; A stored value joins the set before its first use; A replaced value stays protected; An owner uses a provider with a Credential', async () => {
    const configValue = config('https://provider.invalid/v1');
    const moduleRef = await commandModule(configValue);
    const repository = moduleRef.get(StoredCredentialRepository);
    let imported = false;
    let directory: string | undefined;

    try {
      await moduleRef.init();
      expect(await repository.findInstallationByName('gw')).toBeUndefined();
      directory = mkdtempSync(path.join(tmpdir(), 'credential-import-'));
      const configPath = path.join(directory, 'stead.config.json');

      writeFileSync(
        configPath,
        JSON.stringify({
          credentialStore: { keys: [encryptionKey] },
          defaults: { selector: MODEL_ID, titleGenerationSelector: MODEL_ID },
          providers: [
            {
              id: 'gw',
              type: 'openai-completions',
              credential: 'gw',
              baseUrl: 'https://provider.invalid/v1',
              headers: {},
            },
          ],
          models: [
            {
              id: MODEL_ID,
              provider: 'gw',
              providerModelId: 'test-model',
              name: 'Gateway test model',
              contextWindowTokens: 4096,
              input: ['text'],
            },
          ],
        }),
      );

      const commandOutput = importProviderKey(configPath, providerKey);

      expect(commandOutput).not.toContain(providerKey);
      imported = true;

      const harness = await bootWorkerHarness({
        runsConcurrency: 1,
        credentialStore: { keys: [encryptionKey] },
        providers: configValue.providers,
        models: configValue.models,
      });

      try {
        const workerConfig = harness.moduleRef.get(InstanceConfigService);

        const realModels = new ModelsService(
          workerConfig,
          harness.moduleRef.get(CredentialResolver),
        );

        harness.models.createClient = (modelId) =>
          realModels.createClient(modelId);
        const provider = installProviderStub();
        const ownerId = await createUser(harness.db, 'credential-import-run');

        const seeded = await seedAndDispatchRun(
          { tenantDb: harness.tenantDb, queue: harness.queue },
          { userId: ownerId, modelId: MODEL_ID, text: 'hello' },
        );

        const run = await waitFor(
          () =>
            harness.tenantDb
              .runAs(ownerId, (tx) =>
                new RunsRepository(tx).findById(seeded.runId, ownerId),
              )
              .then((candidate) =>
                candidate?.status === 'completed' ? candidate : undefined,
              ),
          15_000,
          'credential-backed Run completion',
        );

        expect(run.status).toBe('completed');
        expect(provider.authorization()).toBe(`Bearer ${providerKey}`);

        const recoveryProvider = installProviderStub(
          undefined,
          (_authorization, requestNumber) => {
            if (requestNumber === 0) {
              const output = importProviderKey(configPath, replacementKey);

              expect(output).not.toContain(replacementKey);

              return {
                body: JSON.stringify({
                  error: { message: 'old key rejected' },
                }),
                status: 401,
              };
            }

            return { body: SSE_BODY, status: 200 };
          },
        );

        const recoverySeed = await seedAndDispatchRun(
          { tenantDb: harness.tenantDb, queue: harness.queue },
          { userId: ownerId, modelId: MODEL_ID, text: 'recover after import' },
        );

        const recoveredRun = await waitFor(
          () =>
            harness.tenantDb
              .runAs(ownerId, (tx) =>
                new RunsRepository(tx).findById(recoverySeed.runId, ownerId),
              )
              .then((candidate) =>
                candidate?.status === 'completed' ? candidate : undefined,
              ),
          15_000,
          'credential recovery after import',
        );

        expect(recoveredRun.status).toBe('completed');
        expect(recoveryProvider.authorizations()).toEqual([
          `Bearer ${providerKey}`,
          `Bearer ${replacementKey}`,
        ]);

        const failedProvider = installProviderStub({
          body: JSON.stringify({
            error: {
              message: `upstream echoed ${providerKey} and ${replacementKey}`,
            },
          }),
          status: 401,
        });

        const failedSeed = await seedAndDispatchRun(
          { tenantDb: harness.tenantDb, queue: harness.queue },
          { userId: ownerId, modelId: MODEL_ID, text: 'please fail' },
        );

        const failedRun = await waitFor(
          () =>
            harness.tenantDb
              .runAs(ownerId, (tx) =>
                new RunsRepository(tx).findById(failedSeed.runId, ownerId),
              )
              .then((candidate) =>
                candidate?.status === 'failed' ? candidate : undefined,
              ),
          15_000,
          'credential-backed Run failure',
        );

        const ownerOutput = await harness.tenantDb.runAs(
          ownerId,
          async (tx) => ({
            events: await new RunEventsRepository(tx).listByRunId(
              failedSeed.runId,
              ownerId,
            ),
            messages: await new MessagesRepository(tx).findByChatId(
              failedSeed.chatId,
              ownerId,
            ),
          }),
        );

        const serializedOwnerOutput = JSON.stringify({
          run: failedRun,
          ...ownerOutput,
        });

        expect(failedProvider.authorization()).toBe(`Bearer ${replacementKey}`);
        expect(serializedOwnerOutput).not.toContain(providerKey);
        expect(serializedOwnerOutput).not.toContain(replacementKey);
      } finally {
        await harness.close();
      }
    } finally {
      if (directory !== undefined) {
        rmSync(directory, { recursive: true, force: true });
      }

      if (imported) await deleteImportedKey(repository);
      await moduleRef.close();
    }
  });
});
