import { describe, expect, it } from 'vitest';

import {
  codexResult,
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-refresh-options';

describe('credential refresh errors', () => {
  it('describes an unusable credential with its name and reason', () => {
    const error = new CredentialUnusableError('production', 'needs_login');

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('CredentialUnusableError');
    expect(error.message).toBe(
      'Credential production is not usable (needs_login)',
    );
    expect(error.credentialName).toBe('production');
    expect(error.reason).toBe('needs_login');
  });

  it('preserves the cause of a store failure', () => {
    const cause = new Error('database unavailable');
    const error = new CredentialStoreError(cause);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('CredentialStoreError');
    expect(error.message).toBe('Credential store operation failed');
    expect(error.cause).toBe(cause);
  });

  it('names an unavailable refresh distinctly', () => {
    const error = new CredentialRefreshUnavailableError();

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('CredentialRefreshUnavailableError');
    expect(error.message).toBe('Credential refresh is unavailable');
  });
});

describe('codexResult', () => {
  it('returns only the resolved token identity and version', () => {
    expect(
      codexResult(7, { accessToken: 'access-token', accountId: 'account-id' }),
    ).toEqual({
      kind: 'openai-codex',
      version: 7,
      accessToken: 'access-token',
      accountId: 'account-id',
    });
  });
});
