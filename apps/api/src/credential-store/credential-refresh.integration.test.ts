import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:net';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import postgres from 'postgres';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { drizzle } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import type {
  StoredCredentialKind,
  StoredCredentialService,
} from '../db/schema';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { sealPayload } from './storage/credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import { CredentialRefreshUnavailableError } from './credential-refresh-options';
import type { CredentialRefreshOptions } from './credential-refresh-options';
import { CredentialResolver } from './credential-resolver';
import { StoredCredentialRepository } from './storage/stored-credential.repository';
import { configuredCredentials } from '../instance-config/configured-credentials';

import { fakeCodexJwt } from '../testing/codex-test-tokens';

const key = Buffer.alloc(32, 21).toString('base64');
const ring = parseCredentialKeys([key]);

const shortOptions = {
  leaseMs: 300,
  renewMs: 100,
  exchangeTimeoutMs: 1200,
  waitMs: 2500,
  pollMs: 20,
  writeRetryMs: 300,
  abandonedMs: 2000,
  preSendRetries: 3,
  expiryMarginMs: 300_000,
};

type Answer = { status: number; body: string; hold?: boolean };

describe('CredentialResolver refresh', () => {
  let sql: ReturnType<typeof postgres>;
  let database: PostgresJsDatabase;
  let repository: StoredCredentialRepository;
  let issuer: Server;
  let issuerUrl = '';
  let requests = 0;
  let notifyRequest: (() => void) | undefined;
  let releaseResponse: (() => void) | undefined;
  let observedConfig: InstanceConfigReader = { config: BUILT_IN_DEFAULTS };

  const refreshedAccessToken = fakeCodexJwt({
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  const refreshedRefreshToken = 'rotated-refresh-9zQ7!aK3mV8xP2wL6';
  const refreshedAccountId = 'rotated-account-6xV!2mQ8pZ4aL9';

  const refreshedIdToken = fakeCodexJwt({
    email: 'credential-owner-6xV!2mQ8pZ4aL9@example.test',
    'https://api.openai.com/auth': {
      chatgpt_account_id: refreshedAccountId,
    },
  });

  let answer: Answer = {
    status: 200,
    body: JSON.stringify({
      access_token: refreshedAccessToken,
      refresh_token: refreshedRefreshToken,
      id_token: refreshedIdToken,
    }),
  };

  const names: Array<string> = [];

  async function startIssuer(): Promise<void> {
    issuer = createServer((request, response) => {
      requests += 1;
      notifyRequest?.();
      notifyRequest = undefined;
      const current = answer;

      void (async () => {
        if (current.hold)
          await new Promise<void>((resolve) => {
            releaseResponse = resolve;
          });
        response.writeHead(current.status, {
          'content-type': 'application/json',
        });
        response.end(current.body);
      })();
    });
    await new Promise<void>((resolve) =>
      issuer.listen(0, '127.0.0.1', resolve),
    );

    const address = z
      .object({ port: z.number().int().positive() })
      .parse(issuer.address());

    issuerUrl = `http://127.0.0.1:${address.port}`;
  }

  function makeResolver(
    repositoryInstance = repository,
    overrides: Partial<CredentialRefreshOptions> = {},
  ): CredentialResolver {
    const config: InstanceConfigReader = {
      config: { ...BUILT_IN_DEFAULTS, credentialStore: { keys: [key] } },
    };

    observedConfig = config;

    return new CredentialResolver(config, ring, repositoryInstance, {
      ...shortOptions,
      issuer: issuerUrl,
      ...overrides,
    });
  }

  async function seed(
    name: string,
    expSeconds: number,
    service: StoredCredentialService = 'openai-codex',
    kind: StoredCredentialKind = 'oauth',
  ) {
    names.push(name);
    const id = randomUUID();

    const accessToken = fakeCodexJwt({
      exp: Math.floor(Date.now() / 1000) + expSeconds,
    });

    const storedAccessToken = service === 'static' ? null : accessToken;
    const binding = { id, ownerUserId: null, name, service, kind } as const;

    const refreshToken = `refresh-${name}-${randomUUID()}-Qa9!`;
    const idToken = `id-${name}-${randomUUID()}-Zm3!`;
    const accountId = `account-${name}-${randomUUID()}-Xv7!`;

    const secret =
      service === 'static'
        ? { key: 'integration-static-secret' }
        : { accessToken, refreshToken, idToken, accountId };

    const sealed = sealPayload(ring, binding, secret);

    const inserted = await repository.insertInstallation({
      ...binding,
      ...sealed,
      expiresAt:
        service === 'static'
          ? null
          : new Date((Math.floor(Date.now() / 1000) + expSeconds) * 1000),
      accountLabel: null,
    });

    return {
      ...inserted,
      accessToken: storedAccessToken,
      fixtureSecrets:
        service === 'static'
          ? null
          : { accessToken, refreshToken, idToken, accountId },
    };
  }

  async function row(name: string) {
    const current = await repository.findInstallationByName(name);

    if (!current) throw new Error('integration Credential row missing');

    return current;
  }

  async function waitForRefreshPhase(
    name: string,
    predicate: (phase: {
      version: number;
      refreshOwner: string | null;
      exchangeVersion: number | null;
      refreshLeaseUntil: Date | null;
      status: string;
    }) => boolean,
  ) {
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      const current = await row(name);

      if (
        predicate({
          version: current.version,
          refreshOwner: current.refreshOwner,
          exchangeVersion: current.exchangeVersion,
          refreshLeaseUntil: current.refreshLeaseUntil,
          status: current.status,
        })
      )
        return current;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    throw new Error(`Credential ${name} did not reach the expected phase`);
  }

  async function replace(name: string, accessToken: string) {
    const current = await row(name);

    const binding = {
      id: current.id,
      ownerUserId: current.ownerUserId,
      name: current.name,
      service: current.service,
      kind: current.kind,
    };

    const sealed = sealPayload(ring, binding, {
      accessToken,
      refreshToken: `login-refresh-${name}`,
      idToken: 'login-id-token',
      accountId: `login-account-${name}`,
    });

    return repository.replacePayload({
      id: current.id,
      expectedVersion: current.version,
      ...sealed,
      expiresAt: new Date(Date.now() + 3_600_000),
      accountLabel: null,
    });
  }

  beforeAll(() => {
    const databaseUrl = z.string().min(1).parse(process.env.POSTGRES_URL);
    sql = postgres(databaseUrl, { max: 8 });
    database = drizzle({ client: sql });
    repository = new StoredCredentialRepository(database);
  });

  beforeEach(async () => {
    requests = 0;
    releaseResponse = undefined;
    answer = {
      status: 200,
      body: JSON.stringify({
        access_token: refreshedAccessToken,
        refresh_token: refreshedRefreshToken,
        id_token: refreshedIdToken,
      }),
    };
    await startIssuer();
  });

  afterEach(async () => {
    releaseResponse?.();
    await new Promise<void>((resolve) => issuer.close(() => resolve()));

    for (const name of names.splice(0)) {
      const current = await repository.findInstallationByName(name);

      if (current)
        await repository.deleteById({
          id: current.id,
          expectedVersion: current.version,
        });
    }
  });

  afterAll(async () => {
    await sql.end();
  });

  it('A within-margin Credential survives refused refresh attempts', async () => {
    const seeded = await seed('refused-valid', 60);
    let attempts = 0;

    const fetcher: typeof fetch = () => {
      attempts += 1;

      return Promise.reject(
        new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
      );
    };

    const resolved = await makeResolver(repository, { fetch: fetcher }).resolve(
      'refused-valid',
      'openai-codex',
    );

    expect(attempts).toBe(4);

    if (resolved.kind !== 'openai-codex')
      throw new Error('Expected a Codex Credential result');
    expect(resolved.accessToken).toBe(seeded.accessToken);
    expect(requests).toBe(0);
  });

  it('An expired Credential is unavailable after refused refresh attempts', async () => {
    await seed('refused-expired', 0);
    let attempts = 0;

    const fetcher: typeof fetch = () => {
      attempts += 1;

      return Promise.reject(
        new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
      );
    };

    await expect(
      makeResolver(repository, { fetch: fetcher }).resolve(
        'refused-expired',
        'openai-codex',
      ),
    ).rejects.toBeInstanceOf(CredentialRefreshUnavailableError);
    expect(attempts).toBe(4);
    expect(requests).toBe(0);
  });

  it('An idle Credential is not refreshed', async () => {
    await seed('idle', 3600);
    await makeResolver().resolve('idle', 'openai-codex');
    expect(requests).toBe(0);
  });
  it('A newer version that still expires does not hang', async () => {
    const seeded = await seed('rotation-expiring', 0);
    await repository.takeRefreshLease({
      id: seeded.id,
      version: seeded.version,
      owner: 'rotation-owner',
      leaseMs: 10_000,
    });

    const resolver = makeResolver();
    const pending = resolver.resolve('rotation-expiring', 'openai-codex');
    await waitForRefreshPhase(
      'rotation-expiring',
      (phase) =>
        phase.refreshOwner === 'rotation-owner' &&
        phase.exchangeVersion === null,
    );

    const current = await row('rotation-expiring');

    const rotated = await repository.replacePayload({
      id: current.id,
      expectedVersion: current.version,
      keyId: current.keyId,
      payloadFormat: current.payloadFormat,
      payload: current.payload,
      expiresAt: current.expiresAt,
      accountLabel: current.accountLabel,
    });

    expect(rotated).toBeDefined();

    const settled = await Promise.race([
      pending,
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), shortOptions.waitMs),
      ),
    ]);

    expect(settled).not.toBeNull();
    expect(settled).toMatchObject({ accessToken: refreshedAccessToken });
    expect((await row('rotation-expiring')).version).toBe(
      (rotated?.version ?? 0) + 1,
    );
    expect(requests).toBe(1);

    const second = await Promise.race([
      resolver.resolve('rotation-expiring', 'openai-codex'),
      new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), shortOptions.waitMs),
      ),
    ]);

    expect(second).toMatchObject({ accessToken: refreshedAccessToken });
    expect(requests).toBe(1);
  });

  it('Protects stored and refreshed Codex values before returning', async () => {
    const seeded = await seed('protected-values', 3600);
    const initial = seeded.fixtureSecrets;

    if (initial === null) throw new Error('Codex fixture secrets missing');
    const resolver = makeResolver();
    const resolved = await resolver.resolve('protected-values', 'openai-codex');
    const beforeRefresh = configuredCredentials(observedConfig.config);

    expect(beforeRefresh).toEqual(
      expect.arrayContaining([
        initial.accessToken,
        initial.refreshToken,
        initial.idToken,
        initial.accountId,
      ]),
    );

    const recovered = await resolver.recover(
      'protected-values',
      'openai-codex',
      resolved.kind === 'openai-codex' ? resolved.accessToken : '',
    );

    expect(recovered).toMatchObject({ accessToken: refreshedAccessToken });

    const afterRefresh = configuredCredentials(observedConfig.config);
    expect(afterRefresh).toEqual(
      expect.arrayContaining([
        initial.accessToken,
        initial.refreshToken,
        initial.idToken,
        initial.accountId,
        refreshedAccessToken,
        refreshedRefreshToken,
        refreshedIdToken,
        refreshedAccountId,
      ]),
    );
  });

  it('A reused refresh token needs login', async () => {
    answer = {
      status: 400,
      body: JSON.stringify({ error: 'refresh_token_reused' }),
    };
    await seed('reused', 0);
    const resolver = makeResolver();
    await expect(
      resolver.resolve('reused', 'openai-codex'),
    ).rejects.toMatchObject({ reason: 'needs_login' });
    expect((await row('reused')).status).toBe('needs_login');
    await expect(
      resolver.resolve('reused', 'openai-codex'),
    ).rejects.toMatchObject({ reason: 'needs_login' });
    expect(requests).toBe(1);
  });

  it('A login replaces the Credential during a refresh', async () => {
    answer.hold = true;
    await seed('login-race', 0);

    const requestSeen = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const pending = makeResolver().resolve('login-race', 'openai-codex');
    await requestSeen;
    await waitForRefreshPhase(
      'login-race',
      (phase) => phase.exchangeVersion === phase.version,
    );
    await replace('login-race', 'new-login-token');
    releaseResponse?.();
    const result = await pending;
    expect(result).toMatchObject({ accessToken: 'new-login-token' });
    expect((await row('login-race')).status).toBe('active');
  });

  it('An unknown outcome does not mark a new login', async () => {
    answer = { status: 503, body: '{}', hold: true };
    await seed('unknown-race', 0);

    const requestSeen = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const pending = makeResolver().resolve('unknown-race', 'openai-codex');
    await requestSeen;
    await waitForRefreshPhase(
      'unknown-race',
      (phase) => phase.exchangeVersion === phase.version,
    );
    await replace('unknown-race', 'winning-login-token');
    releaseResponse?.();
    await expect(pending).resolves.toMatchObject({
      accessToken: 'winning-login-token',
    });
    expect((await row('unknown-race')).status).toBe('active');
  });

  it('A login after the last not-sent attempt returns the new token', async () => {
    const seeded = await seed('not-sent-login', 0);
    const attempted = Promise.withResolvers<void>();
    const releaseAttempt = Promise.withResolvers<void>();

    const fetcher: typeof fetch = async () => {
      attempted.resolve();
      await releaseAttempt.promise;
      throw new TypeError('fetch failed', {
        cause: { code: 'ECONNREFUSED' },
      });
    };

    const pending = makeResolver(repository, {
      fetch: fetcher,
      preSendRetries: 0,
    }).resolve('not-sent-login', 'openai-codex');

    await attempted.promise;
    await waitForRefreshPhase(
      'not-sent-login',
      (phase) => phase.exchangeVersion === seeded.version,
    );
    await replace('not-sent-login', 'new-login-token');
    releaseAttempt.resolve();
    await expect(pending).resolves.toMatchObject({
      accessToken: 'new-login-token',
    });
  });

  it('A needs-login change after not-sent fails', async () => {
    const seeded = await seed('not-sent-needs-login', 0);
    const attempted = Promise.withResolvers<void>();
    const releaseAttempt = Promise.withResolvers<void>();

    const fetcher: typeof fetch = async () => {
      attempted.resolve();
      await releaseAttempt.promise;
      throw new TypeError('fetch failed', {
        cause: { code: 'ECONNREFUSED' },
      });
    };

    const pending = makeResolver(repository, {
      fetch: fetcher,
      preSendRetries: 0,
    }).resolve('not-sent-needs-login', 'openai-codex');

    await attempted.promise;
    await waitForRefreshPhase(
      'not-sent-needs-login',
      (phase) => phase.exchangeVersion === seeded.version,
    );
    await repository.markNeedsLogin({
      id: seeded.id,
      expectedVersion: seeded.version,
    });
    releaseAttempt.resolve();
    await expect(pending).rejects.toMatchObject({ reason: 'needs_login' });
  });

  it('A cancelled request does not force a login', async () => {
    answer.hold = true;
    await seed('cancelled', 0);

    const requestSeen = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const work = makeResolver().resolve('cancelled', 'openai-codex');
    await requestSeen;
    const controller = new AbortController();

    const caller = Promise.race([
      work,
      new Promise<null>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(null), {
          once: true,
        });
        setTimeout(() => controller.abort(), 30);
      }),
    ]);

    await expect(caller).resolves.toBeNull();
    releaseResponse?.();
    await expect(work).resolves.toMatchObject({ kind: 'openai-codex' });
    expect((await row('cancelled')).status).toBe('active');
  });

  it('A first-token deadline during a refresh', async () => {
    answer.hold = true;
    await seed('deadline', 0);

    const requestSeen = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const work = makeResolver().resolve('deadline', 'openai-codex');
    await requestSeen;
    await expect(
      Promise.race([
        work,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 30)),
      ]),
    ).resolves.toBeNull();
    releaseResponse?.();
    await expect(work).resolves.toMatchObject({ kind: 'openai-codex' });
    expect((await row('deadline')).status).toBe('active');
  });

  it('A refused connection retries', async () => {
    await seed('refused', 0);
    let attempts = 0;

    const fetcher: typeof fetch = (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      attempts += 1;

      if (attempts <= 3)
        return Promise.reject(
          new TypeError('connect', { cause: { code: 'ECONNREFUSED' } }),
        );

      return fetch(input, init);
    };

    await expect(
      makeResolver(repository, { fetch: fetcher }).resolve(
        'refused',
        'openai-codex',
      ),
    ).resolves.toMatchObject({ kind: 'openai-codex' });
    expect(requests).toBe(1);
    expect(attempts).toBe(4);
  });
  it('Stops after four refused attempts and releases the lease', async () => {
    await seed('refused-limit', 0);
    let attempts = 0;

    const fetcher: typeof fetch = () => {
      attempts += 1;

      return Promise.reject(
        new TypeError('connect', { cause: { code: 'ECONNREFUSED' } }),
      );
    };

    await expect(
      makeResolver(repository, { fetch: fetcher }).resolve(
        'refused-limit',
        'openai-codex',
      ),
    ).rejects.toBeInstanceOf(CredentialRefreshUnavailableError);
    const current = await row('refused-limit');
    expect(attempts).toBe(4);
    expect(current.refreshOwner).toBeNull();
    expect(current.exchangeVersion).toBeNull();
  });

  it('A server error after the send needs login', async () => {
    answer = { status: 503, body: '{}' };
    await seed('server-error', 0);
    await expect(
      makeResolver().resolve('server-error', 'openai-codex'),
    ).rejects.toMatchObject({ reason: 'needs_login' });
    expect((await row('server-error')).status).toBe('needs_login');
    expect(requests).toBe(1);
  });

  it('A busy write recovers', async () => {
    await seed('busy-write', 0);

    class BusyRepository extends StoredCredentialRepository {
      failures = 2;
      override async replacePayload(
        input: Parameters<StoredCredentialRepository['replacePayload']>[0],
      ) {
        if (this.failures > 0) {
          this.failures -= 1;
          throw new Error('database busy');
        }

        return super.replacePayload(input);
      }
    }

    const busy = new BusyRepository(database);
    await expect(
      makeResolver(busy).resolve('busy-write', 'openai-codex'),
    ).resolves.toMatchObject({ kind: 'openai-codex' });
    expect((await row('busy-write')).status).toBe('active');
  });

  it('A write that fails for 60 seconds needs login', async () => {
    await seed('failed-write', 0);

    class FailedRepository extends StoredCredentialRepository {
      override replacePayload(): Promise<undefined> {
        throw new Error('database busy');
      }
    }

    const failed = new FailedRepository(database);
    await expect(
      makeResolver(failed, { writeRetryMs: 60 }).resolve(
        'failed-write',
        'openai-codex',
      ),
    ).rejects.toMatchObject({ reason: 'needs_login' });
    expect((await row('failed-write')).status).toBe('needs_login');
  });

  it('A lease expires during a slow exchange', async () => {
    answer.hold = true;
    await seed('slow-lease', 0);

    const leaseOptions = {
      leaseMs: 80,
      renewMs: 1000,
      exchangeTimeoutMs: 1200,
      writeRetryMs: 300,
      abandonedMs: 2000,
      waitMs: 2500,
    };

    const requestSeen = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const first = makeResolver(repository, leaseOptions);
    const second = makeResolver(repository, leaseOptions);
    const firstWork = first.resolve('slow-lease', 'openai-codex');
    await requestSeen;
    await waitForRefreshPhase(
      'slow-lease',
      (phase) =>
        phase.exchangeVersion === phase.version &&
        phase.refreshLeaseUntil !== null &&
        phase.refreshLeaseUntil.getTime() <= Date.now(),
    );
    const secondWork = second.resolve('slow-lease', 'openai-codex');
    releaseResponse?.();
    await Promise.all([firstWork, secondWork]);
    expect((await row('slow-lease')).status).toBe('active');
    expect(requests).toBe(1);
  });

  it('A waiter finds no new token', async () => {
    const current = await seed('expired-waiter', 0);
    await repository.takeRefreshLease({
      id: current.id,
      version: current.version,
      owner: 'foreign-owner',
      leaseMs: 10_000,
    });
    const resolver = makeResolver(repository, { waitMs: 100, pollMs: 10 });
    await expect(
      resolver.resolve('expired-waiter', 'openai-codex'),
    ).rejects.toBeInstanceOf(CredentialRefreshUnavailableError);
    expect(requests).toBe(0);
  });
  it('A deleted row fails immediately during a refresh wait', async () => {
    const current = await seed('deleted-waiter', 0);
    await repository.takeRefreshLease({
      id: current.id,
      version: current.version,
      owner: 'foreign-owner',
      leaseMs: 10_000,
    });
    const pending = makeResolver().resolve('deleted-waiter', 'openai-codex');
    await waitForRefreshPhase(
      'deleted-waiter',
      (phase) =>
        phase.refreshOwner === 'foreign-owner' &&
        phase.exchangeVersion === null,
    );
    await repository.deleteById({
      id: current.id,
      expectedVersion: current.version,
    });
    await expect(pending).rejects.toMatchObject({
      reason: 'not_stored',
      credentialName: 'deleted-waiter',
    });
    expect(requests).toBe(0);
  });

  it('A waiter uses a token that is still valid', async () => {
    const current = await seed('valid-waiter', 120);

    if (!current.accessToken)
      throw new Error('Codex fixture token was not created');
    await repository.takeRefreshLease({
      id: current.id,
      version: current.version,
      owner: 'foreign-owner',
      leaseMs: 10_000,
    });

    const result = await makeResolver(repository, {
      waitMs: 80,
      pollMs: 10,
    }).resolve('valid-waiter', 'openai-codex');

    expect(result).toMatchObject({ accessToken: current.accessToken });
    expect(requests).toBe(0);
  });

  it('A recovery for a newer version does not join an older refresh', async () => {
    answer.hold = true;
    await seed('refresh-version-flight', 0);

    const requestSeen = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const resolver = makeResolver();

    const olderRefresh = resolver.resolve(
      'refresh-version-flight',
      'openai-codex',
    );

    await requestSeen;
    await waitForRefreshPhase(
      'refresh-version-flight',
      (phase) => phase.exchangeVersion === phase.version,
    );
    await replace('refresh-version-flight', 'new-version-token');
    answer.hold = false;

    const newerRequest = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });

    const recovery = resolver.recover(
      'refresh-version-flight',
      'openai-codex',
      'new-version-token',
    );

    await newerRequest;
    await expect(recovery).resolves.toMatchObject({
      accessToken: refreshedAccessToken,
    });
    releaseResponse?.();
    await expect(olderRefresh).resolves.toMatchObject({
      accessToken: refreshedAccessToken,
    });
    expect(requests).toBe(2);
  });

  it('A recovery never returns the rejected token after not-sent', async () => {
    await seed('recover-not-sent', 3600);

    const fetcher: typeof fetch = () =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: { code: 'ECONNREFUSED' },
        }),
      );

    const resolver = makeResolver(repository, {
      fetch: fetcher,
      preSendRetries: 0,
    });

    const rejected = await resolver.resolve('recover-not-sent', 'openai-codex');

    if (rejected.kind !== 'openai-codex')
      throw new Error('Codex fixture credential expected');
    await expect(
      Promise.all([
        resolver.recover(
          'recover-not-sent',
          'openai-codex',
          rejected.accessToken,
        ),
        resolver.recover(
          'recover-not-sent',
          'openai-codex',
          rejected.accessToken,
        ),
      ]),
    ).rejects.toBeInstanceOf(CredentialRefreshUnavailableError);
  });

  it('A successful exchange may return the rejected token', async () => {
    const seeded = await seed('recover-same-exchange', 3600);

    if (!seeded.accessToken)
      throw new Error('Codex fixture token was not created');

    answer.body = JSON.stringify({
      access_token: seeded.accessToken,
      refresh_token: refreshedRefreshToken,
      id_token: refreshedIdToken,
    });

    const recovered = await makeResolver().recover(
      'recover-same-exchange',
      'openai-codex',
      seeded.accessToken,
    );

    expect(recovered).toMatchObject({ accessToken: seeded.accessToken });
    expect((await row('recover-same-exchange')).version).toBe(
      seeded.version + 1,
    );
    expect(requests).toBe(1);
  });

  it('A recovery waiter never returns its rejected stored token', async () => {
    const seeded = await seed('recover-waiter', 3600);

    if (!seeded.accessToken)
      throw new Error('Codex fixture token was not created');
    await repository.takeRefreshLease({
      id: seeded.id,
      version: seeded.version,
      owner: 'foreign-owner',
      leaseMs: 10_000,
    });
    await expect(
      makeResolver(repository, { waitMs: 40, pollMs: 10 }).recover(
        'recover-waiter',
        'openai-codex',
        seeded.accessToken,
      ),
    ).rejects.toBeInstanceOf(CredentialRefreshUnavailableError);
  });

  it('A peer already refreshed', async () => {
    await seed('peer-refresh', 0);
    await replace('peer-refresh', 'peer-new-token');

    const recovered = await makeResolver().recover(
      'peer-refresh',
      'openai-codex',
      'rejected-token',
    );

    expect(recovered).toMatchObject({ accessToken: 'peer-new-token' });
    expect(Object.keys(recovered ?? {}).sort()).toEqual([
      'accessToken',
      'accountId',
      'kind',
      'version',
    ]);
    expect(requests).toBe(0);
  });

  it('A refresh after the rejection', async () => {
    await seed('recover-refresh', 3600);
    const current = await row('recover-refresh');

    const opened = await makeResolver().resolve(
      'recover-refresh',
      'openai-codex',
    );

    await expect(
      makeResolver().recover(
        'recover-refresh',
        'openai-codex',
        opened.kind === 'openai-codex' ? opened.accessToken : '',
      ),
    ).resolves.toMatchObject({ kind: 'openai-codex' });
    expect(requests).toBe(1);
    expect(current.version).toBe(1);
  });

  it('A static key with no newer value fails at once', async () => {
    await seed('static-recover', 0, 'static', 'api_key');
    await expect(
      makeResolver().recover(
        'static-recover',
        'api-key',
        'integration-static-secret',
      ),
    ).resolves.toBeNull();
    expect(requests).toBe(0);
  });
});
