import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { sealPayload } from './credential-cipher';
import { parseCredentialKeys } from './credential-keys';
import { StoredCredentialRepository } from './stored-credential.repository';

const enabled = process.env.POSTGRES_URL !== undefined;
const suite = enabled ? describe : describe.skip;
const root = resolve(__dirname, '../../../../');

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
  const exp = Math.floor(Date.now() / 1000);

  return `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`;
}

suite('CredentialResolver across processes', () => {
  let sql: ReturnType<typeof postgres>;
  let repository: StoredCredentialRepository;
  let issuer: ReturnType<typeof createServer>;
  let issuerUrl = '';
  let received = 0;
  let releaseIssuer = () => {};
  const inserted: Array<string> = [];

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

  function startPeer(name: string, issuer: string) {
    return spawn(process.execPath, ['--import', 'tsx', peerScript], {
      cwd: resolve(root, 'apps/api'),
      env: {
        ...process.env,
        POSTGRES_URL: process.env.POSTGRES_URL,
        CREDENTIAL_NAME: name,
        CREDENTIAL_KEY: key,
        CREDENTIAL_ISSUER: issuer,
        CREDENTIAL_LEASE_MS: '300',
        CREDENTIAL_RENEW_MS: '100',
        CREDENTIAL_WAIT_MS: '1500',
        CREDENTIAL_POLL_MS: '20',
        CREDENTIAL_ABANDONED_MS: '400',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function output(child: ReturnType<typeof startPeer>): Promise<string> {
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

  async function startIssuer(delayMs: number) {
    issuer = createServer((request, response) => {
      received += 1;
      request.resume();

      const reply = () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        const token = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.new-sig`;
        response.end(
          JSON.stringify({
            access_token: token,
            refresh_token: 'rotated-refresh',
          }),
        );
      };

      if (delayMs > 0) {
        releaseIssuer = reply;
      } else {
        setTimeout(reply, 0);
      }
    });

    await new Promise<void>((resolveListen) =>
      issuer.listen(0, '127.0.0.1', resolveListen),
    );

    const address = z
      .object({ port: z.number().int().positive() })
      .parse(issuer.address());

    issuerUrl = `http://127.0.0.1:${address.port}`;
  }

  beforeAll(() => {
    const databaseUrl = z.string().min(1).parse(process.env.POSTGRES_URL);
    sql = postgres(databaseUrl, { max: 10 });
    repository = new StoredCredentialRepository(drizzle({ client: sql }));
  });

  afterEach(async () => {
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
    await startIssuer(0);
    const name = `two-process-${randomUUID()}`;
    await seed(name);
    const first = startPeer(name, issuerUrl);
    const second = startPeer(name, issuerUrl);

    const results = await Promise.all([output(first), output(second)]);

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

    await startIssuer(1000);
    const name = `stopped-peer-${randomUUID()}`;
    await seed(name);
    const first = startPeer(name, issuerUrl);

    const firstOutput = output(first).then(
      () => null,
      (error: unknown) => error,
    );

    const began = Date.now();

    while (received === 0 && Date.now() - began < 5000)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));

    expect(received).toBe(1);
    first.kill('SIGKILL');
    await new Promise<void>((resolveClose) =>
      first.once('close', () => resolveClose()),
    );

    const second = startPeer(name, issuerUrl);

    const result = output(second).then(
      () => null,
      (error: unknown) => error,
    );

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
    releaseIssuer();

    const failure = await result;
    expect(failure).toBeInstanceOf(Error);

    if (failure instanceof Error)
      expect(failure.message).toMatch(/needs_login|not usable/);
    expect(await firstOutput).toBeInstanceOf(Error);
    expect(received).toBe(1);
    expect((await repository.findInstallationByName(name))?.status).toBe(
      'needs_login',
    );
  });
});
