import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ProviderFailure } from '../models/provider-failure/provider-failure';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config-defaults';
import { createCredentialFetch } from './credential-request';
import { sealPayload } from './credential-cipher';
import type { PayloadBinding } from './credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import { DEFAULT_CREDENTIAL_REFRESH_OPTIONS } from './credential-refresh-options';
import { CredentialResolver } from './credential-resolver';
import { StoredCredentialRepository } from './stored-credential.repository';

const keyMaterial = Buffer.alloc(32, 31).toString('base64');
const keys = parseCredentialKeys([keyMaterial]);
const databaseUrl = z.string().url();

type SqlClient = ReturnType<typeof postgres>;

describe('credential request integration', () => {
  let sql: SqlClient;
  let repository: StoredCredentialRepository;
  let resolver: CredentialResolver;
  const inserted: Array<{ id: string; version: number }> = [];

  beforeAll(() => {
    sql = postgres(databaseUrl.parse(process.env.POSTGRES_URL), { max: 4 });

    repository = new StoredCredentialRepository(drizzle({ client: sql }));

    const config: InstanceConfigReader = {
      config: {
        ...BUILT_IN_DEFAULTS,
        credentialStore: { keys: [keyMaterial] },
      },
    };

    resolver = new CredentialResolver(
      config,
      keys,
      repository,
      DEFAULT_CREDENTIAL_REFRESH_OPTIONS,
    );
  });

  afterAll(async () => {
    for (const row of inserted.splice(0)) {
      await repository.deleteById({
        id: row.id,
        expectedVersion: row.version,
      });
    }

    await sql.end();
  });

  async function seed(name: string, secret: string) {
    const id = randomUUID();

    const binding: PayloadBinding = {
      id,
      ownerUserId: null,
      name,
      service: 'static',
      kind: 'api_key',
    };

    const sealed = sealPayload(keys, binding, { key: secret });

    const row = await repository.insertInstallation({
      id,
      name,
      service: binding.service,
      kind: binding.kind,
      ...sealed,
      expiresAt: null,
      accountLabel: null,
    });

    inserted.push({ id, version: row.version });

    return { ...row, name };
  }

  async function replace(
    row: { id: string; name: string; version: number },
    secret: string,
  ) {
    const payload = sealPayload(
      keys,
      {
        id: row.id,
        ownerUserId: null,
        name: row.name,
        service: 'static',
        kind: 'api_key',
      },
      { key: secret },
    );

    await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      ...payload,
      expiresAt: null,
      accountLabel: null,
    });

    const tracked = inserted.find(({ id }) => id === row.id);

    if (tracked !== undefined) tracked.version += 1;
  }

  function request(name: string, base: typeof fetch) {
    return createCredentialFetch({
      base,
      resolver,
      credential: { kind: 'stored', name },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
    });
  }

  it('A replaced key applies to the next step', async () => {
    const row = await seed(`next-${randomUUID()}`, 'old-key');
    const sent: Array<string | null> = [];

    const fetcher = request(
      row.name,
      (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('authorization') ?? '');

        return Promise.resolve(new Response('ok'));
      },
    );

    await fetcher('https://provider.example.test');

    const nextPayload = sealPayload(
      keys,
      {
        id: row.id,
        ownerUserId: null,
        name: row.name,
        service: 'static',
        kind: 'api_key',
      },
      { key: 'new-key' },
    );

    await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      ...nextPayload,
      expiresAt: null,
      accountLabel: null,
    });

    const tracked = inserted.find(({ id }) => id === row.id);

    if (tracked !== undefined) tracked.version += 1;

    await fetcher('https://provider.example.test');

    expect(sent).toEqual(['Bearer old-key', 'Bearer new-key']);
  });

  it('A 401 recovery resends with a newly stored key without a retry', async () => {
    const row = await seed(`recover-${randomUUID()}`, 'key-a');
    const sent: Array<string | null> = [];

    const fetcher = request(
      row.name,
      (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('authorization') ?? '');

        return Promise.resolve(
          new Response('', { status: sent.length === 1 ? 401 : 200 }),
        );
      },
    );

    expect((await fetcher('https://provider.example.test')).status).toBe(401);

    await replace(row, 'key-b');

    expect(await fetcher.recover()).toBe(true);

    expect((await fetcher('https://provider.example.test')).status).toBe(200);

    expect(sent).toEqual(['Bearer key-a', 'Bearer key-b']);
  });

  it('A header Credential recovers after its stored value changes', async () => {
    const row = await seed(`header-recover-${randomUUID()}`, 'header-key-a');
    const sent: Array<string | null> = [];

    const fetcher = createCredentialFetch({
      base: (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('x-provider-key') ?? '');

        return Promise.resolve(new Response('unauthorized', { status: 401 }));
      },
      resolver,
      credential: { kind: 'config', key: null },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [
        { name: 'x-provider-key', parts: [{ credential: row.name }] },
      ],
    });

    await fetcher('https://provider.example.test');
    await replace(row, 'header-key-b');

    expect(await fetcher.recover()).toBe(true);

    await fetcher('https://provider.example.test');

    expect(sent).toEqual(['header-key-a', 'header-key-b']);
  });

  it('An entry with a Credential uses the stored key', async () => {
    const row = await seed(`provider-${randomUUID()}`, 'stored-key');

    const sent: Array<string | null> = [];

    const fetcher = request(
      row.name,
      (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('authorization') ?? '');

        return Promise.resolve(new Response('ok'));
      },
    );

    await fetcher('https://provider.example.test');

    expect(sent).toEqual(['Bearer stored-key']);
  });

  it('A chat wire sends a gateway credential header', async () => {
    const row = await seed(`gateway-${randomUUID()}`, 'gateway-key');

    const sent: Array<string | null> = [];

    const fetcher = createCredentialFetch({
      base: (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('X-Gateway-Key') ?? '');

        return Promise.resolve(new Response('ok'));
      },
      resolver,
      credential: { kind: 'config', key: null },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [
        {
          name: 'X-Gateway-Key',
          parts: [{ literal: 'Bearer ' }, { credential: row.name }],
        },
      ],
    });

    await fetcher('https://provider.example.test');

    expect(sent).toEqual(['Bearer gateway-key']);
  });
  it('A Credential placeholder applies a replacement to the next request', async () => {
    const row = await seed(`header-next-${randomUUID()}`, 'header-old-key');
    const sent: Array<string | null> = [];

    const fetcher = createCredentialFetch({
      base: (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('x-provider-key') ?? '');

        return Promise.resolve(new Response('ok'));
      },
      resolver,
      credential: { kind: 'config', key: null },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [
        { name: 'x-provider-key', parts: [{ credential: row.name }] },
      ],
    });

    await fetcher('https://provider.example.test');

    const nextPayload = sealPayload(
      keys,
      {
        id: row.id,
        ownerUserId: null,
        name: row.name,
        service: 'static',
        kind: 'api_key',
      },
      { key: 'header-new-key' },
    );

    await repository.replacePayload({
      id: row.id,
      expectedVersion: row.version,
      ...nextPayload,
      expiresAt: null,
      accountLabel: null,
    });

    const tracked = inserted.find(({ id }) => id === row.id);

    if (tracked !== undefined) tracked.version += 1;

    await fetcher('https://provider.example.test');

    expect(sent).toEqual(['header-old-key', 'header-new-key']);
  });

  it('A Credential placeholder without a stored key', async () => {
    const sent = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response('ok')),
    );

    const fetcher = createCredentialFetch({
      base: sent,
      resolver,
      credential: { kind: 'config', key: null },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [
        {
          name: 'x-provider-key',
          parts: [{ credential: `missing-${randomUUID()}` }],
        },
      ],
    });

    const result = await fetcher('https://provider.example.test').catch(
      (error: unknown) => error,
    );

    expect(result).toBeInstanceOf(ProviderFailure);
    expect(result).toMatchObject({ code: 'auth' });
    expect(sent).not.toHaveBeenCalled();
  });

  it('A changed ciphertext does not decrypt', async () => {
    const row = await seed(`tampered-${randomUUID()}`, 'secret-key');
    const changed = Buffer.from(row.payload);
    changed[0] = (changed[0] ?? 0) ^ 1;

    // Forced row-level security hides the row outside the system context.
    await sql.begin(async (tx) => {
      await tx`select set_config('app.credential_system', '1', true)`;
      await tx`update stored_credentials set payload = ${changed} where id = ${row.id}`;
    });

    const sent = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response('ok')),
    );

    const result = await request(
      row.name,
      sent,
    )('https://provider.example.test').catch((error: unknown) => error);

    expect(result).toBeInstanceOf(ProviderFailure);

    expect(result).toMatchObject({ code: 'auth' });
    expect(sent).not.toHaveBeenCalled();
  });

  it('An owner uses a provider with a Credential', async () => {
    const row = await seed(`owner-${randomUUID()}`, 'owner-secret-value');

    const sent: Array<string | null> = [];

    const fetcher = request(
      row.name,
      (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('authorization') ?? '');

        return Promise.resolve(
          new Response('provider rejected request', { status: 401 }),
        );
      },
    );

    const response = await fetcher('https://provider.example.test');
    const failureMessage = `Provider rejected request (${response.status}).`;
    const failureOutput = `${failureMessage} ${await response.text()}`;

    expect(sent).toEqual(['Bearer owner-secret-value']);
    expect(failureMessage).not.toContain('owner-secret-value');
    expect(failureOutput).not.toContain('owner-secret-value');
  });
});
