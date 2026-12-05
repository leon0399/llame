import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { sealPayload } from './storage/credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import { StoredCredentialRepository } from './storage/stored-credential.repository';
import { fakeExpiringAccessToken } from '../testing/codex-test-tokens';

const root = resolve(__dirname, '../../../../');

type PeerProcess = ChildProcess & {
  stdout: Readable;
  stderr: Readable;
  leaseObserved: Promise<void>;
};

const peerScript = resolve(
  root,
  'apps/api/src/testing/credential-refresh-peer.ts',
);

const key = Buffer.alloc(32, 22).toString('base64');
const ring = parseCredentialKeys([key]);

const peerOutputSchema = z.object({
  kind: z.literal('openai-codex'),
  accessTokenSuffix: z.string(),
});

function accessToken(): string {
  return fakeExpiringAccessToken(0);
}

describe('CredentialResolver across processes', () => {
  let sql: ReturnType<typeof postgres>;
  let repository: StoredCredentialRepository;
  let issuer: ReturnType<typeof createServer>;
  let issuerUrl = '';
  let received = 0;
  let releaseIssuer = () => {};
  let notifyIssuerRequest: (() => void) | undefined;
  const inserted: Array<string> = [];
  const children: Array<PeerProcess> = [];

  async function seed(name: string) {
    inserted.push(name);
    const id = randomUUID();

    const binding = {
      id,
      ownerUserId: null,
      name,
      service: 'openai-codex',
      kind: 'oauth',
    } as const;

    const token = accessToken();

    const sealed = sealPayload(ring, binding, {
      accessToken: token,
      refreshToken: `refresh-${name}`,
      idToken: 'integration-id-token',
      accountId: `account-${name}`,
    });

    return repository.insertInstallation({
      ...binding,
      ...sealed,
      expiresAt: new Date(Date.now()),
      accountLabel: null,
    });
  }

  function startPeer(
    name: string,
    issuer: string,
    observeOccupiedLease = false,
  ): PeerProcess {
    const child = spawn(process.execPath, ['--import', 'tsx', peerScript], {
      cwd: resolve(root, 'apps/api'),
      env: {
        ...process.env,
        POSTGRES_URL: process.env.POSTGRES_URL,
        CREDENTIAL_NAME: name,
        CREDENTIAL_KEY: key,
        CREDENTIAL_ISSUER: issuer,
        CREDENTIAL_LEASE_MS: '2000',
        CREDENTIAL_RENEW_MS: '500',
        CREDENTIAL_WAIT_MS: '5000',
        CREDENTIAL_POLL_MS: '20',
        CREDENTIAL_ABANDONED_MS: '400',
        CREDENTIAL_LOG_OCCUPIED_LEASE: observeOccupiedLease ? '1' : '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const observed = Promise.withResolvers<void>();
    const stdout = child.stdout;
    const stderr = child.stderr;

    if (!stdout || !stderr) throw new Error('Peer streams are unavailable');

    let errorOutput = '';

    const peer = Object.assign(child, {
      stdout,
      stderr,
      leaseObserved: observed.promise,
    });

    stderr.setEncoding('utf8').on('data', (chunk: string) => {
      errorOutput += chunk;

      if (errorOutput.includes('credential refresh lease occupied'))
        observed.resolve();
    });

    children.push(peer);

    return peer;
  }

  function output(child: PeerProcess): Promise<string> {
    return new Promise((resolveOutput, reject) => {
      let value = '';
      let error = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        value += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        error += chunk;
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolveOutput(value.trim());
        else reject(new Error(`peer exited with ${code}: ${error}`));
      });
    });
  }

  async function startIssuer(holdResponse: boolean) {
    issuer = createServer((request, response) => {
      received += 1;
      notifyIssuerRequest?.();
      notifyIssuerRequest = undefined;
      request.resume();

      void (async () => {
        if (holdResponse) {
          const { promise, resolve } = Promise.withResolvers<void>();
          releaseIssuer = resolve;
          await promise;
        }

        if (!response.destroyed) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              access_token: fakeExpiringAccessToken(3600).replace(
                'signature',
                'new-sig',
              ),
              refresh_token: 'rotated-refresh',
            }),
          );
        }
      })();
    });

    await new Promise<void>((resolveListen) =>
      issuer.listen(0, '127.0.0.1', resolveListen),
    );

    const address = z
      .object({ port: z.number().int().positive() })
      .parse(issuer.address());

    issuerUrl = `http://127.0.0.1:${address.port}`;
  }

  async function waitForRefreshPhase(
    name: string,
    predicate: (phase: {
      version: number;
      refreshOwner: string | null;
      exchangeVersion: number | null;
      status: string;
    }) => boolean,
  ) {
    const deadline = Date.now() + 5000;

    while (Date.now() < deadline) {
      const current = await repository.findInstallationByName(name);

      if (
        current &&
        predicate({
          version: current.version,
          refreshOwner: current.refreshOwner,
          exchangeVersion: current.exchangeVersion,
          status: current.status,
        })
      )
        return current;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    throw new Error(`Credential ${name} did not reach the expected phase`);
  }

  async function stopPeerAfterSend(
    name: string,
    version: number,
    first: PeerProcess,
    requestSeen: Promise<void>,
  ) {
    const firstOutput = output(first).then(
      () => null,
      (error: unknown) => error,
    );

    await requestSeen;
    await waitForRefreshPhase(
      name,
      (phase) => phase.exchangeVersion === version,
    );
    first.kill('SIGKILL');
    await new Promise<void>((resolveClose) =>
      first.once('close', () => resolveClose()),
    );
    const second = startPeer(name, issuerUrl);

    const failure = output(second).then(
      () => null,
      (error: unknown) => error,
    );

    await waitForRefreshPhase(name, (phase) => phase.status === 'needs_login');
    releaseIssuer();

    return { firstFailure: await firstOutput, failure: await failure };
  }

  async function stopChildren() {
    for (const child of children.splice(0)) {
      if (child.exitCode !== null || child.signalCode !== null) continue;

      const { promise, resolve } = Promise.withResolvers<void>();
      child.once('exit', resolve);
      child.kill('SIGKILL');
      await promise;
    }
  }

  beforeAll(() => {
    const databaseUrl = z.string().min(1).parse(process.env.POSTGRES_URL);
    sql = postgres(databaseUrl, { max: 10 });
    repository = new StoredCredentialRepository(drizzle({ client: sql }));
  });

  afterEach(async () => {
    releaseIssuer();
    await stopChildren();

    if (issuer)
      await new Promise<void>((resolveClose) =>
        issuer.close(() => resolveClose()),
      );

    for (const name of inserted.splice(0)) {
      const row = await repository.findInstallationByName(name);

      if (row)
        await repository.deleteById({
          id: row.id,
          expectedVersion: row.version,
        });
    }
  });

  afterAll(async () => {
    await sql.end();
  });

  it('Two processes need a refresh at the same time', async () => {
    received = 0;
    releaseIssuer = () => {};

    const requestSeen = Promise.withResolvers<void>();
    notifyIssuerRequest = requestSeen.resolve;
    await startIssuer(true);
    const name = `two-process-${randomUUID()}`;
    const seeded = await seed(name);
    const first = startPeer(name, issuerUrl);
    const firstOutput = output(first);
    await requestSeen.promise;
    await waitForRefreshPhase(
      name,
      (phase) =>
        phase.refreshOwner !== null && phase.exchangeVersion === seeded.version,
    );
    const second = startPeer(name, issuerUrl, true);
    const secondOutput = output(second);
    await second.leaseObserved;
    releaseIssuer();
    const results = await Promise.all([firstOutput, secondOutput]);

    expect(received).toBe(1);
    expect(
      results.map((result) => peerOutputSchema.parse(JSON.parse(result))),
    ).toEqual([
      { kind: 'openai-codex', accessTokenSuffix: '.new-sig' },
      { kind: 'openai-codex', accessTokenSuffix: '.new-sig' },
    ]);
  });

  it('The process stops after the send', async () => {
    received = 0;
    releaseIssuer = () => {};

    const requestSeen = Promise.withResolvers<void>();
    notifyIssuerRequest = requestSeen.resolve;
    await startIssuer(true);
    const name = `stopped-peer-${randomUUID()}`;
    const seeded = await seed(name);
    const first = startPeer(name, issuerUrl);

    const { firstFailure, failure } = await stopPeerAfterSend(
      name,
      seeded.version,
      first,
      requestSeen.promise,
    );

    expect(failure).toBeInstanceOf(Error);

    if (failure instanceof Error)
      expect(failure.message).toMatch(/needs_login|not usable/);
    expect(firstFailure).toBeInstanceOf(Error);
    expect(received).toBe(1);
    expect((await repository.findInstallationByName(name))?.status).toBe(
      'needs_login',
    );
  });
});
