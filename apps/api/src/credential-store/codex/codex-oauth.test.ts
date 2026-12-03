import { describe, expect, it } from 'vitest';

import {
  CODEX_CLIENT_ID,
  CODEX_ISSUER,
  codexTokenClaims,
  CodexTokenError,
  refreshCodexToken,
} from './codex-oauth';
import { fakeCodexJwt } from '../../testing/codex-test-tokens';

function responseFetch(
  status: number,
  body: string,
  inspect?: (request: Request) => void,
): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    inspect?.(new Request(input, init));

    return Promise.resolve(
      new Response(body, {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
}

function rejectedFetch(code: string): typeof fetch {
  return () =>
    Promise.reject(new TypeError('fetch failed', { cause: { code } }));
}

function requireRequest(requests: Array<Request>): Request {
  const request = requests[0];

  if (request === undefined) throw new Error('Refresh request was not sent');

  return request;
}

describe('refreshCodexToken', () => {
  it('An answer without a new refresh token', async () => {
    const fetcher = responseFetch(
      200,
      JSON.stringify({ access_token: 'access' }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({
      outcome: 'refreshed',
      accessToken: 'access',
      refreshToken: null,
      idToken: null,
    });
  });

  it('An empty new refresh token is an invalid answer', async () => {
    const fetcher = responseFetch(
      200,
      JSON.stringify({ access_token: 'access', refresh_token: '' }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('An invalid grant is permanent', async () => {
    const fetcher = responseFetch(
      400,
      JSON.stringify({ error: 'invalid_grant' }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'permanent', reason: 'invalid_grant' });
  });

  for (const code of [
    'refresh_token_expired',
    'refresh_token_reused',
    'refresh_token_invalidated',
  ] as const) {
    it(`The ${code} code is permanent`, async () => {
      for (const status of [400, 401]) {
        const fetcher = responseFetch(status, JSON.stringify({ error: code }));

        await expect(
          refreshCodexToken(
            { issuer: CODEX_ISSUER, fetch: fetcher },
            'refresh',
          ),
        ).resolves.toEqual({ outcome: 'permanent', reason: code });
      }
    });
  }

  it('A 401 without a code is unauthorized', async () => {
    const fetcher = responseFetch(401, JSON.stringify({ error: 'denied' }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'permanent', reason: 'unauthorized' });
  });

  for (const status of [503, 429]) {
    it(`${status} is unknown`, async () => {
      const fetcher = responseFetch(
        status,
        JSON.stringify({ error: 'temporary' }),
      );

      await expect(
        refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
      ).resolves.toEqual({ outcome: 'unknown' });
    });
  }

  it('A successful non-JSON answer is unknown', async () => {
    const fetcher = responseFetch(200, 'not-json');

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('A successful answer above the body limit is unknown', async () => {
    const fetcher = responseFetch(
      200,
      JSON.stringify({ access_token: 'a'.repeat(70_000) }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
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
        Object.assign(new TypeError('fetch failed'), {
          code: 'ECONNRESET',
          cause: { code: 'ECONNREFUSED' },
        }),
      );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('A socket destroyed after accepting the request is unknown', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(
        new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
      );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('A request timeout is unknown', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(
        new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }),
      );

    await expect(
      refreshCodexToken(
        { issuer: CODEX_ISSUER, timeoutMs: 50, fetch: fetcher },
        'refresh',
      ),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('The refresh request uses the required body and headers', async () => {
    const observed: Array<Request> = [];

    const fetcher = responseFetch(
      200,
      JSON.stringify({
        access_token: 'access',
        refresh_token: 'next',
        id_token: 'identity',
      }),
      (request) => {
        observed.push(request);
      },
    );

    await refreshCodexToken(
      { issuer: CODEX_ISSUER, fetch: fetcher },
      'secret-refresh',
    );

    const request = requireRequest(observed);

    expect(request.url).toBe(`${CODEX_ISSUER}/oauth/token`);
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/json');
    expect(await request.text()).toBe(
      JSON.stringify({
        grant_type: 'refresh_token',
        client_id: CODEX_CLIENT_ID,
        refresh_token: 'secret-refresh',
      }),
    );
  });
  it('does not make invalid_grant permanent for other response statuses', async () => {
    const fetcher = responseFetch(
      503,
      JSON.stringify({ error: 'invalid_grant' }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('requires both the status and code for an invalid grant', async () => {
    const fetcher = responseFetch(400, JSON.stringify({ error: 'temporary' }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('accepts a certificate error code with multiple suffix characters', async () => {
    const fetcher = rejectedFetch('CERT_XY');

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'not_sent' });
  });

  it('accepts a non-empty ID token in a successful response', async () => {
    const fetcher = responseFetch(
      200,
      JSON.stringify({ access_token: 'access', id_token: 'identity-token' }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({
      outcome: 'refreshed',
      accessToken: 'access',
      refreshToken: null,
      idToken: 'identity-token',
    });
  });

  it('uses the nested code when an error object contains one', async () => {
    const fetcher = responseFetch(
      400,
      JSON.stringify({ error: { code: 'invalid_grant' } }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'permanent', reason: 'invalid_grant' });
  });

  it('classifies a nested all-pre-send error as not sent', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: {
            errors: [
              { code: 'ENOTFOUND' },
              { cause: { code: 'ECONNREFUSED' } },
            ],
          },
        }),
      );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'not_sent' });
  });

  it('does not classify a mixed AggregateError as pre-send', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: {
            errors: [{ code: 'ENOTFOUND' }, { code: 'ECONNRESET' }],
          },
        }),
      );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('counts aggregate children toward the pre-send cause depth limit', async () => {
    type Cause = {
      readonly cause?: Cause;
      readonly code?: string;
      readonly errors?: ReadonlyArray<Cause>;
    };

    let cause: Cause = { errors: [{ code: 'ENOTFOUND' }] };

    for (let index = 0; index < 3; index += 1) cause = { cause };

    const fetcher: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed', { cause }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('stops classifying pre-send causes at the maximum nesting depth', async () => {
    type Cause = { readonly code?: string; readonly cause?: Cause };

    let cause: Cause = { code: 'ECONNREFUSED' };

    for (let index = 0; index < 4; index += 1) cause = { cause };

    const fetcher: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed', { cause }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('rejects a matching code with an appended suffix', async () => {
    const fetcher = rejectedFetch('ENOTFOUND-extra');

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('ignores a malformed error response body', async () => {
    const fetcher = responseFetch(400, '{');

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('ignores an error response with a code that is not a string', async () => {
    const fetcher = responseFetch(
      400,
      JSON.stringify({ error: { code: 42 }, code: 42 }),
    );

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('rejects malformed JWT payloads and non-finite expiry values', () => {
    expect(() => codexTokenClaims('a.b.c', null)).toThrow(CodexTokenError);

    const payload = Buffer.from(
      JSON.stringify({ exp: 1_900_000_000 }),
    ).toString('base64url');

    expect(() => codexTokenClaims(`header.${payload}`, null)).toThrow(
      CodexTokenError,
    );
    expect(() =>
      codexTokenClaims(fakeCodexJwt({ exp: Number.MAX_VALUE }), null),
    ).toThrowError(new CodexTokenError('access token has no exp claim'));
  });

  it('treats a response without a body as an unknown error answer', async () => {
    const fetcher: typeof fetch = () =>
      Promise.resolve(new Response(null, { status: 400 }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('reads every chunk of a response below the body limit', async () => {
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"access_token":'));
        controller.enqueue(encoder.encode('"access"}'));
        controller.close();
      },
    });

    const fetcher: typeof fetch = () =>
      Promise.resolve(new Response(body, { status: 200 }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({
      outcome: 'refreshed',
      accessToken: 'access',
      refreshToken: null,
      idToken: null,
    });
  });

  it('classifies invalid causes as unknown', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed', { cause: null }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('does not classify an empty aggregate cause as pre-send', async () => {
    const fetcher: typeof fetch = () =>
      Promise.reject(new TypeError('fetch failed', { cause: { errors: [] } }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('returns unknown when reading an error response body fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('read failed'));
      },
    });

    const fetcher: typeof fetch = () =>
      Promise.resolve(new Response(body, { status: 400 }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
  });

  it('cancels reading once the response body reaches the limit', async () => {
    let cancellations = 0;

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(65_536));
      },
      cancel() {
        cancellations += 1;
      },
    });

    const fetcher: typeof fetch = () =>
      Promise.resolve(new Response(body, { status: 200 }));

    await expect(
      refreshCodexToken({ issuer: CODEX_ISSUER, fetch: fetcher }, 'refresh'),
    ).resolves.toEqual({ outcome: 'unknown' });
    expect(cancellations).toBe(1);
  });

  it('ignores malformed ID token claims', () => {
    expect(
      codexTokenClaims(fakeCodexJwt({ exp: 1_900_000_000 }), 'a.b.c'),
    ).toEqual({
      expiresAt: new Date(1_900_000_000_000),
      accountId: null,
      accountLabel: null,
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
