import { z } from 'zod';
import { describe, expect, it } from 'vitest';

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

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof Request) return input.url;

  if (input instanceof URL) return input.href;

  return input;
}

type RequestInspector = (url: string, init: RequestInit) => void;

function endpointFor(
  status: number,
  body: string,
  inspect?: RequestInspector,
): CodexOAuthEndpoint {
  return {
    issuer: 'https://issuer.example',
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      inspect?.(requestUrl(input), init ?? {});

      return Promise.resolve(
        new Response(body, {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    },
  };
}

function requestBody(init: RequestInit): string {
  const body = z
    .union([z.string(), z.instanceof(URLSearchParams)])
    .parse(init.body);

  if (body instanceof URLSearchParams) return body.toString();

  return body;
}

function requestHeaders(init: RequestInit): Headers {
  return new Headers(init.headers);
}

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

    expect(url.searchParams.get('client_id')).toBe(
      'app_EMoamEEZ73f0CkXaXp7hrann',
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
    const endpoint = endpointFor(
      200,
      JSON.stringify({
        access_token: 'access',
        refresh_token: 'refresh',
        id_token: 'identity',
      }),
      (url, init) => {
        expect(new URL(url).pathname).toBe('/oauth/token');
        expect(requestHeaders(init).get('content-type')).toContain(
          'application/x-www-form-urlencoded',
        );
        expect(new URLSearchParams(requestBody(init))).toEqual(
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
      exchangeCodexCode(endpoint, {
        code: 'authorization-code',
        redirectUri: 'http://127.0.0.1:1455/auth/callback',
        codeVerifier: 'secret-verifier',
      }),
    ).resolves.toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
      idToken: 'identity',
    });
  });

  it('A failed exchange logs no login material', async () => {
    const endpoint = endpointFor(400, '{}');
    const code = 'private-authorization-code';
    const verifier = 'private-verifier';

    try {
      await exchangeCodexCode(endpoint, {
        code,
        redirectUri: 'http://127.0.0.1/callback',
        codeVerifier: verifier,
      });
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
    const endpoint = endpointFor(
      200,
      JSON.stringify({ access_token: 'access', id_token: 'id' }),
    );

    await expect(
      exchangeCodexCode(endpoint, {
        code: 'code',
        redirectUri: 'http://127.0.0.1/callback',
        codeVerifier: 'verifier',
      }),
    ).rejects.toThrow(CodexLoginError);
  });

  it('Requests a device code with the usercode alias and string interval', async () => {
    const endpoint = endpointFor(
      200,
      JSON.stringify({
        device_auth_id: 'device-id',
        usercode: 'USER-CODE',
        interval: '7',
      }),
      (url, init) => {
        expect(new URL(url).pathname).toBe('/api/accounts/deviceauth/usercode');
        expect(JSON.parse(requestBody(init))).toEqual({
          client_id: CODEX_CLIENT_ID,
        });
      },
    );

    await expect(requestCodexDeviceCode(endpoint)).resolves.toEqual({
      deviceAuthId: 'device-id',
      userCode: 'USER-CODE',
      intervalMs: 7000,
      verificationUrl: `${endpoint.issuer}/codex/device`,
    });
  });

  it('Device login is not enabled', async () => {
    const endpoint = endpointFor(404, '{}');

    try {
      await requestCodexDeviceCode(endpoint);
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
    let calls = 0;

    const endpoint: CodexOAuthEndpoint = {
      issuer: 'https://issuer.example',
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        expect(new URL(requestUrl(input)).pathname).toBe(
          '/api/accounts/deviceauth/token',
        );
        expect(JSON.parse(requestBody(init ?? {}))).toEqual({
          device_auth_id: 'device-id',
          user_code: 'USER-CODE',
        });

        const status = calls < 2 ? 403 : 200;

        const body =
          calls === 2
            ? JSON.stringify({
                authorization_code: 'auth-code',
                code_verifier: 'verifier',
              })
            : '{}';

        calls++;

        return Promise.resolve(new Response(body, { status }));
      },
    };

    const sleeps: Array<number> = [];
    let clock = 100;

    const device = {
      deviceAuthId: 'device-id',
      userCode: 'USER-CODE',
      intervalMs: 2000,
      verificationUrl: `${endpoint.issuer}/codex/device`,
    };

    await expect(
      pollCodexDeviceCode(endpoint, device, {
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
    expect(calls).toBe(3);
  });

  it('Caps the device polling sleep at its remaining deadline', async () => {
    const sleeps: Array<number> = [];
    let clock = 100;

    const endpoint: CodexOAuthEndpoint = {
      issuer: 'https://issuer.example',
      fetch: () => Promise.resolve(new Response('{}', { status: 403 })),
    };

    await expect(
      pollCodexDeviceCode(
        endpoint,
        {
          deviceAuthId: 'id',
          userCode: 'code',
          intervalMs: 3_600_000,
          verificationUrl: 'https://issuer.example/codex/device',
        },
        {
          deadline: 1000,
          now: () => clock,
          sleep: (ms) => {
            sleeps.push(ms);
            clock += ms;

            return Promise.resolve();
          },
        },
      ),
    ).rejects.toThrow('the device code expired');
    expect(sleeps).toEqual([900]);
  });

  it('Rejects a device code past its deadline without polling', async () => {
    const fetches: Array<string> = [];

    const endpoint: CodexOAuthEndpoint = {
      issuer: 'https://issuer.example',
      fetch: (input: RequestInfo | URL) => {
        fetches.push(requestUrl(input));

        return Promise.reject(new Error('unexpected network request'));
      },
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
    ).rejects.toThrow('the device code expired');
    expect(fetches).toHaveLength(0);
  });

  it('Revokes a refresh token with the required request shape', async () => {
    const endpoint = endpointFor(200, '{}', (url, init) => {
      expect(new URL(url).pathname).toBe('/oauth/revoke');
      expect(requestHeaders(init).get('content-type')).toContain(
        'application/json',
      );
      expect(JSON.parse(requestBody(init))).toEqual({
        token: 'refresh-token',
        token_type_hint: 'refresh_token',
        client_id: CODEX_CLIENT_ID,
      });
    });

    await expect(
      revokeCodexRefreshToken(endpoint, 'refresh-token'),
    ).resolves.toBe(true);
  });

  it('Returns false when revocation fails or fetch rejects', async () => {
    const endpoint = endpointFor(500, '{}');

    const rejected: CodexOAuthEndpoint = {
      issuer: 'https://issuer.example',
      fetch: () => Promise.reject(new Error('network failure')),
    };

    await expect(
      revokeCodexRefreshToken(endpoint, 'refresh-token'),
    ).resolves.toBe(false);
    await expect(
      revokeCodexRefreshToken(rejected, 'refresh-token'),
    ).resolves.toBe(false);
  });
});
