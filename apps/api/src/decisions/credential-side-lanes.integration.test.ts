import { createOpenAI } from '@ai-sdk/openai';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import { CredentialResolver } from '../credential-store/credential-resolver';
import { DEFAULT_CREDENTIAL_REFRESH_OPTIONS } from '../credential-store/credential-refresh-options';
import { sealPayload } from '../credential-store/storage/credential-cipher';
import { parseCredentialKeys } from '../credential-store/credential-keys';
import { StoredCredentialRepository } from '../credential-store/storage/stored-credential.repository';
import { DecisionsService } from './decisions.service';
import { createDecisionClient } from './client/decision-client';
import { createRerankClient } from './rerank/rerank-client';
import { createOpenAIEmbeddingBackend } from '../search/embedding/openai-embedding-backend';
import { z } from 'zod';

const SECRET = 'side-lane-test-secret-value';
const keyBytes = Buffer.alloc(32, 37).toString('base64');
const ring = parseCredentialKeys([keyBytes]);
const NAME = `side-lane-${randomUUID()}`;
const LATER_NAME = `side-lane-later-${randomUUID()}`;
const UNUSABLE_NAME = `side-lane-unusable-${randomUUID()}`;

describe('stored side-lane credentials', () => {
  let sql: ReturnType<typeof postgres>;
  let repository: StoredCredentialRepository;
  let resolver: CredentialResolver;
  const storedIds: Array<string> = [];

  async function storeKey(name = NAME): Promise<void> {
    const existing = await repository.listInstallation();

    if (existing.some((row) => row.name === name)) return;

    const id = randomUUID();

    const binding = {
      id,
      ownerUserId: null,
      name,
      service: 'static' as const,
      kind: 'api_key' as const,
    };

    const sealed = sealPayload(ring, binding, { key: SECRET });

    const stored = await repository.insertInstallation({
      id,
      name,
      service: binding.service,
      kind: binding.kind,
      ...sealed,
      expiresAt: null,
      accountLabel: null,
    });

    storedIds.push(stored.id);
  }

  beforeAll(() => {
    const databaseUrl = z.string().url().parse(process.env.POSTGRES_URL);
    sql = postgres(databaseUrl, { max: 4 });
    const database = drizzle({ client: sql });
    repository = new StoredCredentialRepository(database);
    resolver = new CredentialResolver(
      {
        config: { ...BUILT_IN_DEFAULTS, credentialStore: { keys: [keyBytes] } },
      },
      ring,
      repository,
      DEFAULT_CREDENTIAL_REFRESH_OPTIONS,
    );
  });

  afterAll(async () => {
    const rows = await repository.listInstallation();

    for (const row of rows) {
      if (storedIds.includes(row.id))
        await repository.deleteById({
          id: row.id,
          expectedVersion: row.version,
        });
    }

    await sql?.end();
  });

  it('An unusable decision Credential returns unavailable without an HTTP request', async () => {
    let requests = 0;

    const client = createDecisionClient(
      {
        id: 'judge',
        type: 'system-one',
        key: null,
        credential: NAME,
        baseUrl: 'https://judge.example/v1',
        headers: {},
      },
      { id: 'model' },

      {
        fetch: () => {
          requests += 1;

          return Promise.resolve(new Response());
        },
      },
      resolver,
    );

    const outcome = await client.decide({
      state: {},
      questions: {
        p0: {
          type: 'noul',
          instructions: 'question',
          criteria: { true: 'yes', false: 'no' },
        },
      },
    });

    expect(outcome).toMatchObject({
      status: 'unavailable',
      reason: 'credential',
    });
    expect(requests).toBe(0);
  });

  it('A decision provider with a stored key', async () => {
    await storeKey();
    const headers: Array<Headers> = [];

    const client = createDecisionClient(
      {
        id: 'judge',
        type: 'openrouter',
        key: null,
        credential: NAME,
        baseUrl: 'https://judge.example/v1',
        headers: {
          'X-Trace': [{ literal: 'run-' }, { session: true }],
        },
      },
      { id: 'model' },
      {
        fetch: (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          headers.push(new Headers(init?.headers));

          return Promise.resolve(
            new Response(
              JSON.stringify({
                model: 'served-model',
                answers: { p0: { type: 'noul', noul: 0.9 } },
                usage: { input_tokens: 1, output_tokens: 1 },
              }),
            ),
          );
        },
      },
      resolver,
    );

    await client.decide({
      state: {},
      questions: {
        p0: {
          type: 'noul',
          instructions: 'question',
          criteria: { true: 'yes', false: 'no' },
        },
      },
    });
    expect(headers[0]?.get('authorization')).toBe(`Bearer ${SECRET}`);
    expect(headers[0]?.get('x-trace')).toBeNull();
  });

  it('A rerank provider with a stored key at the default endpoint', async () => {
    const seen: Array<Headers> = [];
    const urls: Array<string> = [];

    const client = createRerankClient(
      {
        id: 'rerank',
        type: 'openrouter',
        key: null,
        credential: NAME,
        baseUrl: null,
        headers: {
          'X-Trace': [{ literal: 'run-' }, { session: true }],
        },
      },
      'rerank-v3',
      {
        fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          urls.push(
            input instanceof Request
              ? input.url
              : input instanceof URL
                ? input.href
                : input,
          );

          const headers = new Headers(
            input instanceof Request ? input.headers : undefined,
          );

          new Headers(init?.headers).forEach((value, name) =>
            headers.set(name, value),
          );
          seen.push(headers);

          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'rerank-1',
                model: 'rerank-v3',
                results: [{ index: 0, relevance_score: 0.8 }],
                meta: { billed_units: { search_units: 1 } },
              }),
            ),
          );
        },
      },
      resolver,
    );

    await client.rerank({ query: 'q', documents: ['d'] });
    expect(seen[0]?.get('authorization')).toBe(`Bearer ${SECRET}`);
    expect(seen[0]?.get('x-trace')).toBeNull();
    expect(urls[0]).toBe('https://openrouter.ai/api/v1/rerank');
  });

  it('A stored rank header is protected before its first rank call', async () => {
    await storeKey();

    const config = {
      ...BUILT_IN_DEFAULTS,
      providers: [
        {
          id: 'rank',
          type: 'openrouter' as const,
          key: 'config-key',
          credential: null,
          baseUrl: null,
          headers: { Authorization: [{ credential: NAME }] },
        },
      ],
      rerankModels: [
        {
          id: 'rank-model',
          provider: 'rank',
          providerModelId: 'cohere/rerank-5-fast',
        },
      ],
    };

    const decisions = new DecisionsService({ config }, resolver);

    await decisions.ready();
    expect(decisions.protectText('rank-model', `result ${SECRET}`)).toBe(
      'result [REDACTED]',
    );
  });

  it('A stored rank provider Credential is protected before its first rank call', async () => {
    await storeKey();

    const config = {
      ...BUILT_IN_DEFAULTS,
      providers: [
        {
          id: 'rank',
          type: 'openrouter' as const,
          key: 'config-key',
          credential: NAME,
          baseUrl: null,
          headers: {},
        },
      ],
      rerankModels: [
        {
          id: 'rank-model',
          provider: 'rank',
          providerModelId: 'cohere/rerank-5-fast',
        },
      ],
    };

    const decisions = new DecisionsService({ config }, resolver);

    await decisions.ready();
    expect(decisions.protectText('rank-model', `result ${SECRET}`)).toBe(
      'result [REDACTED]',
    );
  });

  it('An unusable unselected rank Credential does not fail a request', async () => {
    const config = {
      ...BUILT_IN_DEFAULTS,
      providers: [
        {
          id: 'rank',
          type: 'openrouter' as const,
          key: null,
          credential: UNUSABLE_NAME,
          baseUrl: null,
          headers: {},
        },
      ],
      decisionModels: [
        {
          id: 'rank-model',
          provider: 'rank',
          providerModelId: 'model',
          limits: {
            perQuestionContextTokens: 8192,
            perRequestContextTokens: 32_768,
            maxQuestionsPerRequest: null,
            maxConcurrentRequests: 32,
          },
        },
      ],
    };

    const decisions = new DecisionsService({ config }, resolver);

    const result = await decisions.judgeCandidates({
      model: 'not-selected',
      runId: 'run',
      chatId: 'chat',
      tool: 'grep',
      query: 'query',
      cards: [],
      cardBound: 100,
      rubric: 'rubric',
    });

    expect(result).toMatchObject({
      status: 'unavailable',
      reason: 'unknown_model',
    });
  });

  it('A rerank request renders a Credential header', async () => {
    const seen: Array<Headers> = [];

    const client = createRerankClient(
      {
        id: 'rerank',
        type: 'cohere-rerank',
        key: null,
        credential: NAME,
        baseUrl: 'https://rerank.example/v1',
        headers: { 'x-credential': [{ credential: NAME }] },
      },
      'rerank-v3',
      {
        fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const headers = new Headers(
            input instanceof Request ? input.headers : undefined,
          );

          new Headers(init?.headers).forEach((value, name) =>
            headers.set(name, value),
          );
          seen.push(headers);

          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'rerank-1',
                model: 'rerank-v3',
                results: [{ index: 0, relevance_score: 0.8 }],
                meta: { billed_units: { search_units: 1 } },
              }),
            ),
          );
        },
      },
      resolver,
    );

    await client.rerank({ query: 'q', documents: ['d'] });
    expect(seen[0]?.get('x-credential')).toBe(SECRET);
  });

  it('An embedding request uses a stored key', async () => {
    await storeKey();

    const seen: Array<Headers> = [];

    const backend = createOpenAIEmbeddingBackend(
      {
        providerModelId: 'text-embedding-3-small',
        dimensions: 3,
        baseUrl: 'https://embed.example/v1',
        headers: {
          'X-Trace': [{ literal: 'run-' }, { session: true }],
        },
        credential: { kind: 'stored', name: NAME },
      },
      {
        createOpenAI: (settings) => createOpenAI(settings),
        resolver,
        fetch: (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          seen.push(new Headers(init?.headers));

          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  { object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] },
                ],
                model: 'embed',
              }),
            ),
          );
        },
      },
    );

    await backend.embedQuery('q');
    expect(seen[0]?.get('authorization')).toBe(`Bearer ${SECRET}`);
    expect(seen[0]?.get('x-trace')).toBeNull();
  });
  it('An embedding 401 with a stored header key is transient', async () => {
    await storeKey();

    const backend = createOpenAIEmbeddingBackend(
      {
        providerModelId: 'text-embedding-3-small',
        dimensions: 3,
        baseUrl: 'https://embed.example/v1',
        headers: { Authorization: [{ credential: NAME }] },
        credential: { kind: 'config', key: 'config-key' },
      },
      {
        createOpenAI: (settings) => createOpenAI(settings),
        resolver,
        fetch: () => Promise.resolve(new Response('', { status: 401 })),
      },
    );

    await expect(backend.embedQuery('q')).rejects.toMatchObject({
      terminal: false,
    });
  });

  it('An embedding 401 with a stored key is transient', async () => {
    await storeKey();

    const backend = createOpenAIEmbeddingBackend(
      {
        providerModelId: 'text-embedding-3-small',
        dimensions: 3,
        baseUrl: 'https://embed.example/v1',
        credential: { kind: 'stored', name: NAME },
      },
      {
        createOpenAI: (settings) => createOpenAI(settings),
        resolver,
        fetch: () => Promise.resolve(new Response('', { status: 401 })),
      },
    );

    await expect(backend.embedQuery('q')).rejects.toMatchObject({
      terminal: false,
    });
  });

  it('An embedding Credential imported later', async () => {
    const seen: Array<Headers> = [];

    const backend = createOpenAIEmbeddingBackend(
      {
        providerModelId: 'text-embedding-3-small',
        dimensions: 3,
        baseUrl: 'https://embed.example/v1',
        credential: { kind: 'stored', name: LATER_NAME },
      },
      {
        createOpenAI: (settings) => createOpenAI(settings),
        resolver,
        fetch: (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          seen.push(new Headers(init?.headers));

          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  { object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] },
                ],
                model: 'embed',
              }),
            ),
          );
        },
      },
    );

    await expect(backend.embedQuery('q')).rejects.toMatchObject({
      terminal: false,
    });
    await storeKey(LATER_NAME);
    await expect(backend.embedQuery('q')).resolves.toEqual([0.1, 0.2, 0.3]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get('authorization')).toBe(`Bearer ${SECRET}`);
  });
});
