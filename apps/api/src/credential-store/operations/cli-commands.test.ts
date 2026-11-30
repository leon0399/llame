import { describe, expect, it, vi } from 'vitest';

import { Readable } from 'node:stream';
import type { CodexLoginService } from '../codex-login';
import type { CredentialOperations } from '../credential-operations';
import type { CredentialCommandDependencies } from './cli-commands';
import { runCredentialCommand } from './cli-commands';
import { readImportKey } from './read-import-key';

function harness() {
  const out: Array<string> = [];
  const err: Array<string> = [];

  const operations = {
    assertReferenced: vi.fn(),
    importStaticKey: vi.fn(() => Promise.resolve({ version: 1 })),
    status: vi.fn<CredentialOperations['status']>(() => Promise.resolve([])),
    disconnect: vi.fn<CredentialOperations['disconnect']>(() =>
      Promise.resolve({ deleted: false, revocation: 'not_attempted' }),
    ),
    rotateKeys: vi.fn<CredentialOperations['rotateKeys']>(() =>
      Promise.resolve({ rotated: 2, skipped: [], remaining: 0 }),
    ),
  };

  const login = {
    login: vi.fn<CodexLoginService['login']>(() =>
      Promise.resolve({ version: 1, accountLabel: null }),
    ),
  };

  const deps: CredentialCommandDependencies = {
    operations,
    login,
    endpoint: { issuer: 'https://issuer.example' },
    readAll: () => Promise.resolve('secret'),
    lines: (async function* () {})(),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };

  return { deps, out, err, operations, login };
}

describe('runCredentialCommand', () => {
  it('dispatches login and reports the stored credential', async () => {
    const test = harness();
    const code = await runCredentialCommand(['login', 'codex'], test.deps);

    expect(code).toBe(0);
    expect(test.operations.assertReferenced).toHaveBeenCalledWith(
      'codex',
      'openai-codex',
    );
    expect(test.login.login.mock.calls[0]?.[0]).toBe('codex');
    expect(test.login.login.mock.calls[0]?.[2]).toEqual({
      endpoint: test.deps.endpoint,
      device: false,
    });
    expect(test.out).toEqual(['Credential codex stored.']);
  });

  it('prints usage and exits 2 for invalid command arguments', async () => {
    const test = harness();

    const code = await runCredentialCommand(
      ['import', 'name', 'extra'],
      test.deps,
    );

    expect(code).toBe(2);
    expect(test.err).toEqual([
      'Usage: credential <login <name> [--device]|import <name>|status [<name>]|disconnect <name>|rotate-keys>',
    ]);
    expect(test.operations.importStaticKey).not.toHaveBeenCalled();
  });

  it('surfaces oversized import input without calling the write operation', async () => {
    const test = harness();
    const input = Readable.from([Buffer.alloc(65_537, 65)]);

    const deps = { ...test.deps, readAll: () => readImportKey(input) };
    const code = await runCredentialCommand(['import', 'codex'], deps);

    expect(code).toBe(1);
    expect(test.operations.importStaticKey).not.toHaveBeenCalled();
    expect(test.err).toEqual(['credential command failed']);
  });
  it('formats status state, account, and expiry for output', async () => {
    const test = harness();
    test.operations.status.mockResolvedValue([
      {
        name: 'codex',
        kind: 'openai-codex',
        state: 'needs login',
        accountLabel: 'person@example.test',
        expiresAt: new Date('2026-01-02T03:04:05.000Z'),
      },
    ]);
    const code = await runCredentialCommand(['status', 'codex'], test.deps);

    expect(code).toBe(0);
    expect(test.out).toEqual([
      'codex  openai-codex  needs login  person@example.test  2026-01-02T03:04:05.000Z',
    ]);
  });

  it('returns a failure exit code and reports failed revocation', async () => {
    const test = harness();
    test.operations.disconnect.mockResolvedValue({
      deleted: true,
      revocation: 'failed',
    });
    const code = await runCredentialCommand(['disconnect', 'codex'], test.deps);

    expect(code).toBe(1);
    expect(test.out).toEqual([
      'Credential codex deleted.',
      'Revocation not confirmed.',
    ]);
  });

  it('reports rotate results and exits unsuccessfully when credentials remain', async () => {
    const test = harness();
    test.operations.rotateKeys.mockResolvedValue({
      rotated: 1,
      skipped: ['locked'],
      remaining: 2,
    });
    const code = await runCredentialCommand(['rotate-keys'], test.deps);

    expect(code).toBe(1);
    expect(test.out).toEqual([
      'Rotated 1; skipped 1; remaining 2.',
      'Skipped locked.',
    ]);
  });

  it('reports unknown errors without exposing their message', async () => {
    const test = harness();
    test.operations.rotateKeys.mockRejectedValue(new Error('private detail'));
    const code = await runCredentialCommand(['rotate-keys'], test.deps);

    expect(code).toBe(1);
    expect(test.err).toEqual(['credential command failed']);
  });
});
