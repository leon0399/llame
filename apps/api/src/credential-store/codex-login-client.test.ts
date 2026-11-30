import { createServer, type IncomingMessage, type Server } from 'node:http';

import { isString } from '@workspace/runtime-safety';

import { afterEach, describe, expect, it } from 'vitest';

import { CODEX_CLIENT_ID, type CodexOAuthEndpoint } from './codex-oauth';
import {
  CODEX_CALLBACK_PATH,
  CODEX_DEVICE_REDIRECT_PATH,
  CODEX_LOOPBACK_PORTS,
  codexAuthorizeUrl,
  CodexDeviceLoginDisabledError,
  CodexLoginError,
  exchangeCodexCode,
  pollCodexDeviceCode,
  requestCodexDeviceCode,
  revokeCodexRefreshToken,
} from './codex-login-client';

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

type PollingServer = {
  readonly server: Server;
  readonly calls: () => number;
};

function pollingServer(): PollingServer {
  let count = 0;

  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      expect(request.url).toBe('/api/accounts/deviceauth/token');
      expect(JSON.parse(Buffer.concat(chunks).toString('utf8'))).toEqual({
        device_auth_id: 'device-id',
        user_code: 'USER-CODE',
      });
      count += 1;
      const status = count < 3 ? (count === 1 ? 403 : 404) : 200;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(
        status === 200
          ? JSON.stringify({
              authorization_code: 'auth-code',
              code_verifier: 'verifier',
              code_challenge: 'ignored',
            })
          : '{}',
      );
    });
  });

  return { server, calls: () => count };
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

describe('Codex OAuth login flows', () => {
  it('Builds the authorize URL with exact parameters and originator=llame', () => {
    const url = new URL(
      codexAuthorizeUrl({
        issuer: 'https://issuer.example',
        redirectUri: `http://127.0.0.1:1455${CODEX_CALLBACK_PATH}`,
        state: 'state value',
        codeChallenge: 'challenge',
      }),
    );

    expect(url.searchParams.toString()).toBe(
      new URLSearchParams([
        ['response_type', 'code'],
        ['client_id', CODEX_CLIENT_ID],
        ['redirect_uri', `http://127.0.0.1:1455${CODEX_CALLBACK_PATH}`],
        [
          'scope',
          'openid profile email offline_access api.connectors.read api.connectors.invoke',
        ],
        ['code_challenge', 'challenge'],
        ['code_challenge_method', 'S256'],
        ['id_token_add_organizations', 'true'],
        ['codex_cli_simplified_flow', 'true'],
        ['state', 'state value'],
        ['originator', 'llame'],
      ]).toString(),
    );
    expect(CODEX_LOOPBACK_PORTS).toEqual([1455, 1457]);
    expect(CODEX_DEVICE_REDIRECT_PATH).toBe('/deviceauth/callback');
  });

  it('Exchanges an authorization code and sends the form fields', async () => {
    const issuer = await endpointFor(
      200,
      JSON.stringify({
        access_token: 'access',
        refresh_token: 'refresh',
        id_token: 'identity',
      }),
      (request, text) => {
        expect(request.url).toBe('/oauth/token');
        expect(request.headers['content-type']).toContain(
          'application/x-www-form-urlencoded',
        );
        expect(new URLSearchParams(text)).toEqual(
          new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: CODEX_CLIENT_ID,
            code: 'authorization-code',
            redirect_uri: 'http://127.0.0.1:1455/auth/callback',
            code_verifier: 'secret-verifier',
          }),
        );
      },
    );

    await expect(
      exchangeCodexCode(
        { issuer },
        {
          code: 'authorization-code',
          redirectUri: 'http://127.0.0.1:1455/auth/callback',
          codeVerifier: 'secret-verifier',
        },
      ),
    ).resolves.toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
      idToken: 'identity',
    });
  });

  it('A failed exchange logs no login material', async () => {
    const issuer = await endpointFor(400, '{}');
    const code = 'private-authorization-code';
    const verifier = 'private-verifier';

    try {
      await exchangeCodexCode(
        { issuer },
        {
          code,
          redirectUri: 'http://127.0.0.1/callback',
          codeVerifier: verifier,
        },
      );
      throw new Error('Expected code exchange to fail.');
    } catch (error) {
      expect(error).toBeInstanceOf(CodexLoginError);

      if (error instanceof CodexLoginError) {
        expect(error.message).not.toContain(code);
        expect(error.message).not.toContain(verifier);
      }
    }
  });

  it('Rejects an incomplete token answer', async () => {
    const issuer = await endpointFor(
      200,
      JSON.stringify({ access_token: 'access', id_token: 'id' }),
    );

    await expect(
      exchangeCodexCode(
        { issuer },
        {
          code: 'code',
          redirectUri: 'http://127.0.0.1/callback',
          codeVerifier: 'verifier',
        },
      ),
    ).rejects.toThrow(CodexLoginError);
  });

  it('Requests a device code with the usercode alias and string interval', async () => {
    const issuer = await endpointFor(
      200,
      JSON.stringify({
        device_auth_id: 'device-id',
        usercode: 'USER-CODE',
        interval: '7',
      }),
      (request, text) => {
        expect(request.url).toBe('/api/accounts/deviceauth/usercode');
        expect(JSON.parse(text)).toEqual({ client_id: CODEX_CLIENT_ID });
      },
    );

    await expect(requestCodexDeviceCode({ issuer })).resolves.toEqual({
      deviceAuthId: 'device-id',
      userCode: 'USER-CODE',
      intervalMs: 7000,
      verificationUrl: `${issuer}/codex/device`,
    });
  });

  it('Device login is not enabled', async () => {
    const issuer = await endpointFor(404, '{}');

    try {
      await requestCodexDeviceCode({ issuer });
      throw new Error('Expected device login to be disabled.');
    } catch (error) {
      expect(error).toBeInstanceOf(CodexDeviceLoginDisabledError);

      if (error instanceof CodexDeviceLoginDisabledError) {
        expect(error.message).toBe(
          'device login is not enabled for this account',
        );
      }
    }
  });

  it('A device login completes', async () => {
    const polling = pollingServer();
    const issuer = await listen(polling.server);

    const sleeps: Array<number> = [];
    let clock = 100;

    const device = {
      deviceAuthId: 'device-id',
      userCode: 'USER-CODE',
      intervalMs: 2000,
      verificationUrl: `${issuer}/codex/device`,
    };

    await expect(
      pollCodexDeviceCode({ issuer }, device, {
        deadline: 10_000,
        now: () => clock,
        sleep: (ms) => {
          sleeps.push(ms);
          clock += ms;

          return Promise.resolve();
        },
      }),
    ).resolves.toEqual({
      authorizationCode: 'auth-code',
      codeVerifier: 'verifier',
    });
    expect(sleeps).toEqual([2000, 2000]);
    expect(polling.calls()).toBe(3);
  });

  it('Rejects a device code past its deadline', async () => {
    const endpoint: CodexOAuthEndpoint = {
      issuer: 'https://issuer.example',
      fetch: () => Promise.reject(new Error('unexpected network request')),
    };

    await expect(
      pollCodexDeviceCode(
        endpoint,
        {
          deviceAuthId: 'id',
          userCode: 'code',
          intervalMs: 1000,
          verificationUrl: 'https://issuer.example/codex/device',
        },
        { deadline: 10, now: () => 11 },
      ),
    ).rejects.toThrow(CodexLoginError);
  });

  it('Revokes a refresh token with the required request shape', async () => {
    const issuer = await endpointFor(200, '{}', (request, text) => {
      expect(request.url).toBe('/oauth/revoke');
      expect(request.headers['content-type']).toContain('application/json');
      expect(JSON.parse(text)).toEqual({
        token: 'refresh-token',
        token_type_hint: 'refresh_token',
        client_id: CODEX_CLIENT_ID,
      });
    });

    await expect(
      revokeCodexRefreshToken({ issuer }, 'refresh-token'),
    ).resolves.toBe(true);
  });

  it('Returns false when revocation fails or fetch rejects', async () => {
    const issuer = await endpointFor(500, '{}');

    const rejected: CodexOAuthEndpoint = {
      issuer: 'https://issuer.example',
      fetch: () => Promise.reject(new Error('network failure')),
    };

    await expect(
      revokeCodexRefreshToken({ issuer }, 'refresh-token'),
    ).resolves.toBe(false);
    await expect(
      revokeCodexRefreshToken(rejected, 'refresh-token'),
    ).resolves.toBe(false);
  });
});
