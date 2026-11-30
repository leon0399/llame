import { describe, expect, it, vi } from 'vitest';

import { ProviderFailure } from '../models/provider-failure/provider-failure';
import {
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-refresh-options';
import { createCredentialFetch, credentialFailure } from './credential-request';

describe('credential request', () => {
  it('maps unusable credentials to auth failures', () => {
    const failure = credentialFailure(
      new CredentialUnusableError('provider-token', 'undecryptable'),
    );

    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure).toMatchObject({
      code: 'auth',
      message: 'Credential `provider-token` needs a new login by the operator.',
    });
  });

  it('maps unavailable refresh to an unreachable failure', () => {
    expect(
      credentialFailure(new CredentialRefreshUnavailableError()),
    ).toMatchObject({
      code: 'unreachable',
    });
  });

  it('leaves credential store errors unchanged', () => {
    const error = new CredentialStoreError(new Error('database unavailable'));

    expect(credentialFailure(error)).toBeUndefined();
  });

  it('does not recover a configured key', async () => {
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: null,
      credential: { kind: 'config', key: 'configured-token' },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
    });

    await requestFetch('https://provider.example.test', {
      headers: { 'x-request': 'one' },
    });

    expect(base.mock.calls[0]?.[1]?.headers).toBeInstanceOf(Headers);
    expect(await requestFetch.recover()).toBe(false);
  });

  it('removes SDK authentication for a keyless provider', async () => {
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: null,
      credential: { kind: 'config', key: null },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
    });

    await requestFetch('https://provider.example.test', {
      headers: {
        authorization: 'Bearer keyless-no-credential-configured',
        'x-api-key': 'keyless-no-credential-configured',
      },
    });

    const headers = new Headers(base.mock.calls[0]?.[1]?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-api-key')).toBe(false);
  });

  it('applies operator authentication headers after provider authorization', async () => {
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: null,
      credential: { kind: 'config', key: 'provider-token' },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [
        {
          name: 'Authorization',
          parts: [{ literal: 'Bearer operator-token' }],
        },
        { name: 'x-api-key', parts: [{ literal: 'operator-token' }] },
      ],
    });

    await requestFetch('https://provider.example.test');

    const headers = new Headers(base.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer operator-token');
    expect(headers.get('x-api-key')).toBe('operator-token');

    const keylessFetch = createCredentialFetch({
      base,
      resolver: null,
      credential: { kind: 'config', key: null },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [
        {
          name: 'Authorization',
          parts: [{ literal: 'Bearer operator-token' }],
        },
        { name: 'x-api-key', parts: [{ literal: 'operator-token' }] },
      ],
    });

    await keylessFetch('https://provider.example.test');

    const keylessHeaders = new Headers(base.mock.calls[1]?.[1]?.headers);
    expect(keylessHeaders.get('authorization')).toBe('Bearer operator-token');
    expect(keylessHeaders.get('x-api-key')).toBe('operator-token');
  });
});
