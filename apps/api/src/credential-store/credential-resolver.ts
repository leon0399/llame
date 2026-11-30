import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { storedCredentials } from '../db/schema';
import { protectStoredValue } from '../instance-config/configured-credentials';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { CODEX_ISSUER } from './codex-oauth';
import {
  CredentialDecryptError,
  openCodexLogin,
  openStaticKey,
} from './credential-cipher';
import type { CodexLoginSecret } from './credential-cipher';
import { CREDENTIAL_KEY_RING } from './credential-key-ring';
import type { CredentialKeyRing } from './credential-keys';
import { CodexRefresher } from './codex-refresher';
import { StoredCredentialRepository } from './stored-credential.repository';

function assertCredentialKind(
  name: string,
  kind: CredentialKind,
  row: NonNullable<Row>,
): void {
  const matches =
    (kind === 'api-key' &&
      row.service === 'static' &&
      row.kind === 'api_key') ||
    (kind === 'openai-codex' &&
      row.service === 'openai-codex' &&
      row.kind === 'oauth');

  if (!matches) throw new CredentialUnusableError(name, 'wrong_kind');
}

function credentialBinding(row: NonNullable<Row>) {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    name: row.name,
    service: row.service,
    kind: row.kind,
  };
}

type Row = typeof storedCredentials.$inferSelect | undefined;

type OpenedCredential =
  | { readonly kind: 'api-key'; readonly version: number; readonly key: string }
  | {
      readonly kind: 'openai-codex';
      readonly version: number;
      readonly expiresAt: Date;
      readonly accessToken: string;
      readonly refreshToken: string;
      readonly idToken: string;
      readonly accountId: string;
    };

function codexSecrets(
  opened: Extract<OpenedCredential, { kind: 'openai-codex' }>,
): CodexLoginSecret {
  return {
    accessToken: opened.accessToken,
    refreshToken: opened.refreshToken,
    idToken: opened.idToken,
    accountId: opened.accountId,
  };
}

export type CredentialKind = 'api-key' | 'openai-codex';

export type ResolvedCredential =
  | { readonly kind: 'api-key'; readonly version: number; readonly key: string }
  | {
      readonly kind: 'openai-codex';
      readonly version: number;
      readonly accessToken: string;
      readonly accountId: string;
    };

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

@Injectable()
export class CredentialResolver {
  private readonly owner = `${hostname()}:${process.pid}:${randomUUID()}`;
  private readonly refresher: CodexRefresher;

  constructor(
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigReader,
    @Inject(CREDENTIAL_KEY_RING)
    private readonly ring: CredentialKeyRing,
    @Inject(StoredCredentialRepository)
    private readonly repository: StoredCredentialRepository,
    @Inject(CREDENTIAL_REFRESH_OPTIONS)
    private readonly options: CredentialRefreshOptions,
  ) {
    this.refresher = new CodexRefresher({
      config: instanceConfig,
      repository,
      options,
      ring: this.ring,
      owner: this.owner,
      resolveCurrent: (name, row) => this.resolveRow(name, 'openai-codex', row),
      openCurrent: (name, row) => {
        const opened = this.open(name, 'openai-codex', row);

        if (opened.kind !== 'openai-codex')
          throw new Error('Expected a Codex Credential');

        return this.codexResult(opened);
      },
      protectSecrets: (secrets) => this.protectSecrets(secrets),
    });
  }

  async resolve(
    name: string,
    kind: CredentialKind,
  ): Promise<ResolvedCredential> {
    const row = await this.findByName(name);

    return this.resolveRow(name, kind, row);
  }

  async recover(
    name: string,
    kind: CredentialKind,
    rejectedValue: string,
  ): Promise<ResolvedCredential | null> {
    const row = await this.findByName(name);
    const opened = this.open(name, kind, row);
    const value = opened.kind === 'api-key' ? opened.key : opened.accessToken;

    if (value !== rejectedValue) return opened;

    if (opened.kind === 'api-key') return null;

    return this.refresher.refreshSingleFlight(name, row, codexSecrets(opened));
  }

  private async findByName(name: string) {
    try {
      const row = await this.repository.findInstallationByName(name);

      if (!row) throw new CredentialUnusableError(name, 'not_stored');

      return row;
    } catch (error) {
      if (error instanceof CredentialUnusableError) throw error;
      throw new CredentialStoreError(error);
    }
  }

  private async resolveRow(
    name: string,
    kind: CredentialKind,
    row: NonNullable<Row>,
  ): Promise<ResolvedCredential> {
    const opened = this.open(name, kind, row);

    if (opened.kind === 'api-key') return opened;

    if (opened.expiresAt.getTime() > Date.now() + this.options.expiryMarginMs) {
      return this.codexResult(opened);
    }

    return this.refresher.refreshSingleFlight(name, row, codexSecrets(opened));
  }

  private open(
    name: string,
    kind: CredentialKind,
    row: NonNullable<Row>,
  ): OpenedCredential {
    assertCredentialKind(name, kind, row);

    if (row.status === 'needs_login')
      throw new CredentialUnusableError(name, 'needs_login');

    const binding = credentialBinding(row);

    const sealed = {
      payloadFormat: row.payloadFormat,
      keyId: row.keyId,
      payload: row.payload,
    };

    try {
      if (kind === 'api-key') {
        const key = openStaticKey(this.ring, binding, sealed).key;
        protectStoredValue(this.instanceConfig.config, key);

        return { kind, version: row.version, key };
      }

      const secrets = openCodexLogin(this.ring, binding, sealed);
      this.protectSecrets(secrets);

      return {
        kind,
        version: row.version,
        expiresAt: row.expiresAt ?? new Date(0),
        ...secrets,
      };
    } catch (error) {
      if (error instanceof CredentialDecryptError) {
        throw new CredentialUnusableError(name, 'undecryptable');
      }

      throw error;
    }
  }

  private protectSecrets(secrets: CodexLoginSecret): void {
    protectStoredValue(this.instanceConfig.config, secrets.accessToken);
    protectStoredValue(this.instanceConfig.config, secrets.refreshToken);

    protectStoredValue(this.instanceConfig.config, secrets.idToken);
    protectStoredValue(this.instanceConfig.config, secrets.accountId);
  }

  private codexResult(opened: {
    readonly version: number;
    readonly accessToken: string;
    readonly accountId: string;
  }): ResolvedCredential {
    return {
      kind: 'openai-codex',
      version: opened.version,
      accessToken: opened.accessToken,
      accountId: opened.accountId,
    };
  }
}
