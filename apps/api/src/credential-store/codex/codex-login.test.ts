import { describe, expect, it, vi } from 'vitest';

import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import { CodexDeviceLoginDisabledError } from './codex-login-client';
import { CodexLoginService } from './codex-login';
import { parseCredentialKeys } from '../credential-keys';
import type { StoredCredentialRepository } from '../storage/stored-credential.repository';

describe('CodexLoginService unit behavior', () => {
  it('rejects login before network access when no encryption key exists', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(new Response('{}', { status: 404 })),
    );

    const repository: Pick<
      StoredCredentialRepository,
      'findInstallationByName' | 'insertInstallation' | 'replacePayload'
    > = {
      findInstallationByName: () => Promise.resolve(undefined),
      insertInstallation: () => Promise.reject(new Error('unexpected write')),
      replacePayload: () => Promise.resolve(undefined),
    };

    const service = new CodexLoginService(repository, parseCredentialKeys([]), {
      config: BUILT_IN_DEFAULTS,
    });

    await expect(
      service.login(
        'codex',
        { out: vi.fn(), lines: (async function* () {})() },
        {
          endpoint: { issuer: 'https://issuer.example', fetch },
          device: true,
        },
      ),
    ).rejects.toThrow('credentialStore.keys is necessary');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports disabled device login from the injected endpoint without opening a socket', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(new Response('{}', { status: 404 })),
    );

    const repository: Pick<
      StoredCredentialRepository,
      'findInstallationByName' | 'insertInstallation' | 'replacePayload'
    > = {
      findInstallationByName: () => Promise.resolve(undefined),
      insertInstallation: () => Promise.reject(new Error('unexpected write')),
      replacePayload: () => Promise.resolve(undefined),
    };

    const key = Buffer.alloc(32, 1).toString('base64');

    const service = new CodexLoginService(
      repository,
      parseCredentialKeys([key]),
      { config: { ...BUILT_IN_DEFAULTS, credentialStore: { keys: [key] } } },
    );

    const output: Array<string> = [];

    await expect(
      service.login(
        'codex',
        { out: (line) => output.push(line), lines: (async function* () {})() },
        {
          endpoint: { issuer: 'https://issuer.example', fetch },
          device: true,
        },
      ),
    ).rejects.toThrow(CodexDeviceLoginDisabledError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(output).toEqual([]);
  });
});
