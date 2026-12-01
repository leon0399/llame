import { describe, expect, it } from 'vitest';

import type { OpenAICodexProviderConfig, ProviderConfig } from './llame-config';
import { collectCredentialReferences } from './credential-references';

const codexCredentialProvider: OpenAICodexProviderConfig & {
  readonly credential: string;
} = {
  id: 'codex',
  type: 'openai-codex',
  key: 'access-token',
  accountId: 'account-id',
  credential: 'shared-login',
  headers: {},
};

const providerWithCredentialHeader: ProviderConfig = {
  id: 'gateway',
  type: 'openai-responses',
  key: null,
  credential: null,
  baseUrl: null,
  headers: { Authorization: [{ credential: 'shared-login' }] },
};

describe('collectCredentialReferences', () => {
  it('A header and a Codex provider share a name', () => {
    expect(() =>
      collectCredentialReferences([
        codexCredentialProvider,
        providerWithCredentialHeader,
      ]),
    ).toThrow('providers[codex].credential and providers[gateway].headers');
  });

  it('Maps a Codex provider credential to the openai-codex kind', () => {
    expect(collectCredentialReferences([codexCredentialProvider])).toEqual(
      new Map([['shared-login', 'openai-codex']]),
    );
  });
});
