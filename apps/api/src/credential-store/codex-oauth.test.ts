import { createServer, type IncomingMessage, type Server } from 'node:http';

import { isString } from '@workspace/runtime-safety';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CODEX_CLIENT_ID,
  CODEX_ISSUER,
  codexTokenClaims,
  CodexTokenError,
  refreshCodexToken,
} from './codex-oauth';
import { fakeCodexJwt } from '../testing/codex-test-tokens';

const servers: Array<Server> = [];

async function listen(server: Server): Promise<string> {
  servers.push(server);

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    server.off('error', reject);
    resolve();
  });
  await promise;

  const address = server.address();

  if (address === null || isString(address)) {
    throw new Error('The test server did not bind a TCP port.');
  }

  return `http://127.0.0.1:${address.port}`;
}

async function endpointFor(
  status: number,
  body: string,
  inspect?: (request: IncomingMessage, text: string) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      inspect?.(request, Buffer.concat(chunks).toString('utf8'));
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    });
  });

  return listen(server);
}

function rejectedFetch(code: string): typeof fetch {
  const cause = Object.assign(new Error(`connect ${code} 127.0.0.1:1`), {
    code,
  });

  return () => Promise.reject(new TypeError('fetch failed', { cause }));
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      const { promise, resolve } = Promise.withResolvers<void>();

      if (!server.listening) {
        resolve();
      } else {
        server.close(() => resolve());
      }

      return promise;
    }),
  );
});

describe('refreshCodexToken', () => {
  it('An answer without a new refresh token', async () => {
    const issuer = await endpointFor(
      200,
      JSON.stringify({ access_token: 'access' }),
    );

    await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
      outcome: 'refreshed',
      accessToken: 'access',
      refreshToken: null,
      idToken: null,
    });
  });

  it('An invalid grant is permanent', async () => {
    const issuer = await endpointFor(
      400,
      JSON.stringify({ error: 'invalid_grant' }),
    );

    await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
      outcome: 'permanent',
      reason: 'invalid_grant',
    });
  });

  for (const code of [
    'refresh_token_expired',
    'refresh_token_reused',
    'refresh_token_invalidated',
  ] as const) {
    it(`The ${code} code is permanent`, async () => {
      for (const status of [400, 401]) {
        const issuer = await endpointFor(
          status,
          JSON.stringify({ error: code }),
        );

        await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual(
          {
            outcome: 'permanent',
            reason: code,
          },
        );
      }
    });
  }

  it('A 401 without a code is unauthorized', async () => {
    const issuer = await endpointFor(401, JSON.stringify({ error: 'denied' }));

    await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
      outcome: 'permanent',
      reason: 'unauthorized',
    });
  });

  for (const status of [503, 429]) {
    it(`${status} is unknown`, async () => {
      const issuer = await endpointFor(
        status,
        JSON.stringify({ error: 'temporary' }),
      );

      await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
        outcome: 'unknown',
      });
    });
  }

  it('A successful non-JSON answer is unknown', async () => {
    const issuer = await endpointFor(200, 'not-json');

    await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
      outcome: 'unknown',
    });
  });
  it('A successful answer above the body limit is unknown', async () => {
    const issuer = await endpointFor(
      200,
      JSON.stringify({ access_token: 'a'.repeat(70_000) }),
    );

    await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
      outcome: 'unknown',
    });
  });

  it('A connection refused before a response is not sent', async () => {
    await expect(
      refreshCodexToken(
        { issuer: CODEX_ISSUER, fetch: rejectedFetch('ECONNREFUSED') },
        'refresh',
      ),
    ).resolves.toEqual({ outcome: 'not_sent' });
  });

  it('A reset connection before a response is unknown', async () => {
    await expect(
      refreshCodexToken(
        { issuer: CODEX_ISSUER, fetch: rejectedFetch('ECONNRESET') },
        'refresh',
      ),
    ).resolves.toEqual({ outcome: 'unknown' });
  });
  it('A TLS record failure is not classified as pre-send', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: { code: 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC' },
        }),
      );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('An outer non-matching code stops cause classification', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(
        Object.assign(new Error('reset'), {
          code: 'ECONNRESET',
          cause: { code: 'ECONNREFUSED' },
        }),
      );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('A socket destroyed after accepting the request is unknown', async () => {
    const server = createServer((request) => {
      request.on('data', () => undefined);
      request.on('end', () => request.socket.destroy());
    });

    const issuer = await listen(server);

    await expect(refreshCodexToken({ issuer }, 'refresh')).resolves.toEqual({
      outcome: 'unknown',
    });
  });

  it('A request timeout is unknown', async () => {
    const server = createServer((request) => {
      request.resume();
    });

    const issuer = await listen(server);

    await expect(
      refreshCodexToken({ issuer, timeoutMs: 50 }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('The refresh request uses the required body and headers', async () => {
    let observed: {
      readonly body: string;
      readonly contentType: string | undefined;
      readonly method: string | undefined;
      readonly url: string | undefined;
    } | null = null;

    const issuer = await endpointFor(
      200,
      JSON.stringify({
        access_token: 'access',
        refresh_token: 'next',
        id_token: 'identity',
      }),
      (request, body) => {
        observed = {
          body,
          contentType: request.headers['content-type'],
          method: request.method,
          url: request.url,
        };
      },
    );

    await refreshCodexToken({ issuer }, 'secret-refresh');

    expect(observed).toEqual({
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: CODEX_CLIENT_ID,
        refresh_token: 'secret-refresh',
      }),
      contentType: 'application/json',
      method: 'POST',
      url: '/oauth/token',
    });
  });
});

describe('codexTokenClaims', () => {
  it('Extracts expiry, account id, and email', () => {
    const expiresAt = new Date(1_900_000_000_000);

    const result = codexTokenClaims(
      fakeCodexJwt({ exp: expiresAt.getTime() / 1000 }),
      fakeCodexJwt({
        email: 'owner@example.test',
        'https://api.openai.com/auth': { chatgpt_account_id: 'account' },
      }),
    );

    expect(result).toEqual({
      expiresAt,
      accountId: 'account',
      accountLabel: 'owner@example.test',
    });
  });

  it('Throws without an expiry claim and does not include the token in the message', () => {
    const accessToken = fakeCodexJwt({});

    try {
      codexTokenClaims(accessToken, null);
      throw new Error('Expected claims parsing to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(CodexTokenError);

      if (error instanceof CodexTokenError) {
        expect(error.message).toBe('access token has no exp claim');
        expect(error.message).not.toContain(accessToken);
      }
    }
  });
});
