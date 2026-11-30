import type { CredentialResolverPort } from '../credential-store/credential-request';

export function staticCodexResolver(
  accessToken = 'access-token',
  accountId = 'account-id',
): CredentialResolverPort {
  return {
    resolve: () =>
      Promise.resolve({
        kind: 'openai-codex' as const,
        version: 1,
        accessToken,
        accountId,
      }),
    recover: () => Promise.resolve(null),
  };
}
