import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { vi } from 'vitest';

import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../../instance-config/llame-config-defaults';
import type { LlameConfig } from '../../instance-config/llame-config';
import { ModelsService } from '../../models/models.service';
import { CredentialResolver } from '../credential-resolver';
import { StoredCredentialRepository } from '../stored-credential.repository';
import { CodexLoginService } from '../codex-login';
import { CODEX_ISSUER } from '../codex-oauth';
import {
  CREDENTIAL_REFERENCES,
  CredentialOperations,
} from '../credential-operations';
import { CredentialCommandModule } from './credential-operations.module';
import { runCredentialCommand } from './cli-commands';

const hasDb = Boolean(process.env.POSTGRES_URL);
const describeWithDb = hasDb ? describe : describe.skip;
const encryptionKey = Buffer.alloc(32, 17).toString('base64');
const providerKey = 'gw-key-9f8e7d6c5b4a3210';
const MODEL_ID = 'gw-model';

const SSE_BODY = [
  'data: {"id":"chunk-1","object":"chat.completion.chunk","created":0,"model":"test-model","choices":[{"index":0,"delta":{"content":"served"},"finish_reason":null}]}',
  'data: {"id":"chunk-2","object":"chat.completion.chunk","created":0,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: [DONE]',
  '',
].join('\n\n');

function config(baseUrl: string): LlameConfig {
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

async function importKey(
  moduleRef: TestingModule,
  out: Array<string>,
  err: Array<string>,
): Promise<number> {
  return runCredentialCommand(['import', 'gw'], {
    operations: moduleRef.get(CredentialOperations),
    login: moduleRef.get(CodexLoginService),
    endpoint: { issuer: CODEX_ISSUER },
    readAll: () => Promise.resolve(`${providerKey}\n`),
    lines: (async function* () {})(),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
}

type ProviderStub = {
  readonly authorization: () => string | null;
};

function installProviderStub(): ProviderStub {
  let authorization: string | null = null;

  const fetcher = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers =
        input instanceof Request ? input.headers : new Headers(init?.headers);

      authorization = headers.get('authorization');

      return Promise.resolve(
        new Response(SSE_BODY, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
    },
  );

  vi.stubGlobal('fetch', fetcher);

  return { authorization: () => authorization };
}

function createModelsService(
  configValue: LlameConfig,
  moduleRef: TestingModule,
): ModelsService {
  return new ModelsService(
    { config: configValue, productUserAgent: 'llame/test' },
    moduleRef.get(CredentialResolver),
  );
}

async function commandModule(configValue: LlameConfig): Promise<TestingModule> {
  return Test.createTestingModule({ imports: [CredentialCommandModule] })
    .overrideProvider(CREDENTIAL_REFERENCES)
    .useValue(new Map([['gw', 'api-key']]))
    .overrideProvider(InstanceConfigService)
    .useValue({ config: configValue, productUserAgent: 'llame/test' })
    .compile();
}

async function requestModel(
  configValue: LlameConfig,
  moduleRef: TestingModule,
): Promise<{ readonly result: string; readonly authorization: string | null }> {
  const provider = installProviderStub();

  const client = createModelsService(configValue, moduleRef).createClient(
    MODEL_ID,
  );

  const result = await client.streamText({
    messages: [{ role: 'user', content: 'hello' }],
    chat: { id: 'chat-id', lane: 'main' },
  }).text;

  return { result, authorization: provider.authorization() };
}

async function deleteImportedKey(
  repository: StoredCredentialRepository,
): Promise<void> {
  const row = await repository.findInstallationByName('gw');

  if (row !== undefined)
    await repository.deleteById({ id: row.id, expectedVersion: row.version });
}

describeWithDb('credential command and model request', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('An imported key serves a request', async () => {
    const configValue = config('https://provider.invalid/v1');
    const moduleRef = await commandModule(configValue);
    const repository = moduleRef.get(StoredCredentialRepository);
    const out: Array<string> = [];
    const err: Array<string> = [];
    let imported = false;

    try {
      await moduleRef.init();
      expect(await repository.findInstallationByName('gw')).toBeUndefined();
      expect(await importKey(moduleRef, out, err)).toBe(0);
      imported = true;
      const response = await requestModel(configValue, moduleRef);

      expect(response.result).toBe('served');
      expect(response.authorization).toBe(`Bearer ${providerKey}`);
      expect([...out, ...err].join('\n')).not.toContain(providerKey);
    } finally {
      if (imported) await deleteImportedKey(repository);
      await moduleRef.close();
    }
  });
});
