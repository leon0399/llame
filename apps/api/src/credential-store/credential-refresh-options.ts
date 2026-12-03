import { CODEX_ISSUER } from './codex/codex-oauth';
import type { ResolvedCredential } from './credential-resolver';

export class CredentialUnusableError extends Error {
  constructor(
    readonly credentialName: string,
    readonly reason:
      | 'not_stored'
      | 'needs_login'
      | 'wrong_kind'
      | 'undecryptable',
  ) {
    super(`Credential ${credentialName} is not usable (${reason})`);
    this.name = 'CredentialUnusableError';
  }
}

export class CredentialStoreError extends Error {
  constructor(cause: unknown) {
    super('Credential store operation failed', { cause });
    this.name = 'CredentialStoreError';
  }
}

export class CredentialRefreshUnavailableError extends Error {
  constructor() {
    super('Credential refresh is unavailable');
    this.name = 'CredentialRefreshUnavailableError';
  }
}

export type CredentialRefreshOptions = {
  readonly leaseMs: number;
  readonly renewMs: number;
  readonly exchangeTimeoutMs: number;
  readonly waitMs: number;
  readonly pollMs: number;
  readonly writeRetryMs: number;
  readonly abandonedMs: number;
  readonly preSendRetries: number;
  readonly expiryMarginMs: number;
  readonly issuer: string;
  readonly fetch?: typeof fetch;
};

export const DEFAULT_CREDENTIAL_REFRESH_OPTIONS: CredentialRefreshOptions = {
  leaseMs: 60_000,
  renewMs: 20_000,
  exchangeTimeoutMs: 45_000,
  waitMs: 60_000,
  pollMs: 500,
  writeRetryMs: 60_000,
  abandonedMs: 105_000,
  preSendRetries: 3,
  expiryMarginMs: 300_000,
  issuer: CODEX_ISSUER,
};

export const CREDENTIAL_REFRESH_OPTIONS = Symbol('CREDENTIAL_REFRESH_OPTIONS');

export function codexResult(
  version: number,
  secret: { readonly accessToken: string; readonly accountId: string },
): ResolvedCredential {
  return {
    kind: 'openai-codex',
    version,
    accessToken: secret.accessToken,
    accountId: secret.accountId,
  };
}
