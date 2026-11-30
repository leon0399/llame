import { describe, expect, it, vi } from 'vitest';

import { Logger } from '@nestjs/common';
import type { CredentialKind, ResolvedCredential } from './credential-resolver';
import { ProviderFailure } from '../models/provider-failure/provider-failure';
import {
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-refresh-options';
import {
  createCredentialFetch,
  credentialFailure,
  deferredAuthenticationHeaders,
  deferredRenderedHeaders,
} from './credential-request';
import type { CredentialKind, ResolvedCredential } from './credential-resolver';
import { staticCodexResolver } from '../testing/codex-test-resolver';

describe('credential request', () => {
  it('maps unusable Codex credentials to auth failures', () => {
    const failure = credentialFailure(
      new CredentialUnusableError('provider-token', 'undecryptable'),
      'openai-codex',
    );

    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure).toMatchObject({
      code: 'auth',
      message: 'Credential `provider-token` needs a new login by the operator.',
    });
  });

  it('maps unavailable refresh to an unreachable failure', () => {
    expect(
      credentialFailure(
        new CredentialRefreshUnavailableError(),
        'openai-codex',
      ),
    ).toMatchObject({
      code: 'unreachable',
      message: 'Credential refresh is unavailable.',
    });
  });
  it('leaves credential store errors unchanged', () => {
    const error = new CredentialStoreError(new Error('database unavailable'));

    expect(credentialFailure(error, 'openai-codex')).toBeUndefined();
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

  it('sends current Codex access token and account id on each send', async () => {
    const values: Array<ResolvedCredential> = [
      {
        kind: 'openai-codex',
        version: 1,
        accessToken: 'access-token-one',
        accountId: 'account-one',
      },
      {
        kind: 'openai-codex',
        version: 2,
        accessToken: 'access-token-two',
        accountId: 'account-two',
      },
    ];

    const resolve = vi.fn(
      (_name: string, _kind: CredentialKind): Promise<ResolvedCredential> => {
        const value = values.shift();

        if (!value)
          return Promise.reject(new Error('Expected a Codex resolver value'));

        return Promise.resolve(value);
      },
    );

    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: { resolve, recover: vi.fn() },
      credential: { kind: 'codex', name: 'operator-codex' },
      authorize: () => {
        throw new Error('Codex authorization must come from the resolver');
      },
    });

    await requestFetch('https://provider.example.test');
    await requestFetch('https://provider.example.test');

    const first = new Headers(base.mock.calls[0]?.[1]?.headers);
    const second = new Headers(base.mock.calls[1]?.[1]?.headers);
    expect(first.get('authorization')).toBe('Bearer access-token-one');
    expect(first.get('chatgpt-account-id')).toBe('account-one');
    expect(second.get('authorization')).toBe('Bearer access-token-two');
    expect(second.get('chatgpt-account-id')).toBe('account-two');
    expect(resolve).toHaveBeenNthCalledWith(
      1,
      'operator-codex',
      'openai-codex',
    );
    expect(resolve).toHaveBeenNthCalledWith(
      2,
      'operator-codex',
      'openai-codex',
    );
  });

  it('renders a Codex provider credential header through the resolver', async () => {
    const codex = staticCodexResolver('codex-token', 'codex-account');

    const resolve = vi.fn(
      (name: string, kind: CredentialKind): Promise<ResolvedCredential> =>
        name === 'header-secret' && kind === 'api-key'
          ? Promise.resolve({
              kind: 'api-key',
              version: 1,
              key: 'header-value',
            })
          : codex.resolve(name, kind),
    );

    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: { resolve, recover: vi.fn() },
      credential: { kind: 'codex', name: 'codex-login' },
      authorize: () => undefined,
      deferredHeaders: [
        { name: 'x-provider-key', parts: [{ credential: 'header-secret' }] },
      ],
    });

    await requestFetch('https://provider.example.test');

    const headers = new Headers(base.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-provider-key')).toBe('header-value');
    expect(resolve).toHaveBeenNthCalledWith(1, 'codex-login', 'openai-codex');
    expect(resolve).toHaveBeenNthCalledWith(2, 'header-secret', 'api-key');
  });

  it('recovers with the last Codex access token sent', async () => {
    const recover = vi.fn().mockResolvedValue(null);

    const codexResolver = staticCodexResolver(
      'last-access-token',
      'account-id',
    );

    const requestFetch = createCredentialFetch({
      base: vi.fn<typeof fetch>().mockResolvedValue(new Response('ok')),
      resolver: { ...codexResolver, recover },
      credential: { kind: 'codex', name: 'operator-codex' },
      authorize: () => undefined,
    });

    await requestFetch('https://provider.example.test');

    expect(await requestFetch.recover()).toBe(false);
    expect(recover).toHaveBeenCalledWith(
      'operator-codex',
      'openai-codex',
      'last-access-token',
    );
  });

  it('fails a needs-login Codex Credential before sending', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: {
        resolve: vi.fn(() =>
          Promise.reject(
            new CredentialUnusableError('operator-codex', 'needs_login'),
          ),
        ),
        recover: vi.fn(),
      },
      credential: { kind: 'codex', name: 'operator-codex' },
      authorize: () => undefined,
    });

    await expect(
      requestFetch('https://provider.example.test'),
    ).rejects.toMatchObject({
      code: 'auth',
      message: 'Credential `operator-codex` needs a new login by the operator.',
    });
    expect(base).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Credential operator-codex needs renewal; run pnpm --filter api credential:login operator-codex',
    );
    warn.mockRestore();
  });

  it('logs the import command for an unusable api-key Credential', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: {
        resolve: vi.fn(() =>
          Promise.reject(new CredentialUnusableError('gateway', 'needs_login')),
        ),
        recover: vi.fn(),
      },
      credential: { kind: 'stored', name: 'gateway' },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
    });

    await expect(
      requestFetch('https://provider.example.test'),
    ).rejects.toMatchObject({ code: 'auth' });
    expect(base).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Credential gateway needs renewal; run pnpm --filter api credential:import gateway',
    );
    warn.mockRestore();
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
  it('renders literal headers and selects only authentication headers for each send', () => {
    const rendered = {
      headers: { 'x-trace': 'trace-token' },
      deferred: [
        {
          name: 'x-provider-token',
          parts: [{ literal: 'Token ' }, { credential: 'store-name' }],
        },
        { name: 'X-API-Key', parts: [{ literal: 'operator-token' }] },
        {
          name: 'Authorization',
          parts: [{ literal: 'Bearer operator-token' }],
        },
        { name: 'x-extra', parts: [{ literal: 'extra-value' }] },
      ],
    };

    expect(deferredRenderedHeaders(rendered)).toEqual([
      ...rendered.deferred,
      { name: 'x-trace', parts: [{ literal: 'trace-token' }] },
    ]);
    expect(deferredAuthenticationHeaders(rendered)).toEqual([
      rendered.deferred[0],
      rendered.deferred[1],
      rendered.deferred[2],
    ]);
  });

  it('merges request headers, overrides them from init, and deletes empty deferred headers', async () => {
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));

    const requestFetch = createCredentialFetch({
      base,
      resolver: null,
      credential: { kind: 'config', key: 'configured-token' },
      authorize: (headers, key) =>
        headers.set('authorization', `Bearer ${key}`),
      deferredHeaders: [{ name: 'x-empty', parts: [{ literal: '' }] }],
    });

    const request = new Request('https://provider.example.test', {
      headers: { 'x-request': 'from-request', 'x-override': 'from-request' },
    });

    await requestFetch(request, {
      headers: { 'x-override': 'from-init', 'x-empty': 'must-be-removed' },
    });

    const headers = new Headers(base.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-request')).toBe('from-request');
    expect(headers.get('x-override')).toBe('from-init');
    expect(headers.has('x-empty')).toBe(false);
    expect(headers.get('authorization')).toBe('Bearer configured-token');
  });
});
