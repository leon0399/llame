import { describe, expect, it, vi } from 'vitest';

import type { SshClient, SshClientFactory } from './ssh-client';
import { SshTransport } from './ssh-transport.service';

describe('ssh transport lifecycle', () => {
  /** A transport that never connects, so the lifecycle is all it shows. */
  function fakeClient() {
    const dispose = vi.fn();

    const client: SshClient = {
      resolve: () =>
        Promise.resolve({
          outcome: 'failed',
          reason: 'config',
          diagnostic: 'test transport',
        }),
      run: () =>
        Promise.resolve({
          outcome: 'failed',
          reason: 'client_missing',
          diagnostic: 'test transport',
        }),
      sshConfigText: () => undefined,
      dispose,
    };

    return { client, dispose };
  }

  it('disposes the generated configuration when the module is destroyed', () => {
    const { client, dispose } = fakeClient();
    const create = vi.fn<SshClientFactory>(() => client);

    const transport = new SshTransport(
      { config: { ssh: { knownHostsFile: '/etc/stead/known_hosts' } } },
      create,
    );

    expect(create).toHaveBeenCalledWith({
      ssh: { knownHostsFile: '/etc/stead/known_hosts' },
    });
    transport.onModuleDestroy();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('builds the real transport by default', () => {
    const transport = new SshTransport({
      config: { ssh: { knownHostsFile: '/etc/stead/known_hosts' } },
    });

    // The real transport writes nothing until a call resolves or runs, so
    // destroying it here removes nothing and must not throw.
    expect(() => transport.onModuleDestroy()).not.toThrow();
  });

  it('builds no transport, and destroys cleanly, without the ssh section', () => {
    const create = vi.fn<SshClientFactory>();
    const transport = new SshTransport({ config: {} }, create);

    expect(create).not.toHaveBeenCalled();
    expect(() => transport.onModuleDestroy()).not.toThrow();
  });
});
