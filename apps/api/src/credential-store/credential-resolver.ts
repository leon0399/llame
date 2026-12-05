import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { storedCredentials } from '../db/schema';
import { protectStoredValue } from '../instance-config/configured-credentials';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import {
  CredentialDecryptError,
  openCodexLogin,
  openStaticKey,
} from './storage/credential-cipher';
import type { CodexLoginSecret } from './storage/credential-cipher';
import { CREDENTIAL_KEY_RING } from './keys/credential-key-ring';
import type { CredentialKeyRing } from './credential-keys';
import { CodexRefresher } from './codex/codex-refresher';
import {
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-refresh-options';
import {
  CREDENTIAL_REFRESH_OPTIONS,
  codexResult,
} from './credential-refresh-options';
import type { CredentialRefreshOptions } from './credential-refresh-options';
import { StoredCredentialRepository } from './storage/stored-credential.repository';

export type CredentialKind = 'api-key' | 'openai-codex';

export type ResolvedCredential =
  | { readonly kind: 'api-key'; readonly version: number; readonly key: string }
  | {
      readonly kind: 'openai-codex';
      readonly version: number;
      readonly accessToken: string;
      readonly accountId: string;
    };

type Row = typeof storedCredentials.$inferSelect;

function assertCredentialKind(
  name: string,
  kind: CredentialKind,
  row: Row,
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

type OpenedCredential =
  | { readonly kind: 'api-key'; readonly version: number; readonly key: string }
  | {
      readonly kind: 'openai-codex';
      readonly version: number;
      readonly expiresAt: Date;
      readonly secrets: CodexLoginSecret;
    };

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
      openCurrent: (name, row) => {
        const opened = this.open(name, 'openai-codex', row);

        if (opened.kind !== 'openai-codex')
          throw new CredentialUnusableError(name, 'wrong_kind');

        return {
          expiresAt: opened.expiresAt,
          secrets: opened.secrets,
          result: codexResult(opened.version, opened.secrets),
        };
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

    const value =
      opened.kind === 'api-key' ? opened.key : opened.secrets.accessToken;

    if (value !== rejectedValue) {
      return opened.kind === 'api-key'
        ? opened
        : codexResult(opened.version, opened.secrets);
    }

    if (opened.kind === 'api-key') return null;

    return this.refresher.refreshSingleFlight({
      name,
      row,
      secrets: opened.secrets,
      rejectedValue,
    });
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
    row: Row,
  ): Promise<ResolvedCredential> {
    const opened = this.open(name, kind, row);

    if (opened.kind === 'api-key') return opened;

    if (opened.expiresAt.getTime() > Date.now() + this.options.expiryMarginMs) {
      return codexResult(opened.version, opened.secrets);
    }

    return this.refresher.refreshSingleFlight({
      name,
      row,
      secrets: opened.secrets,
    });
  }

  private open(name: string, kind: CredentialKind, row: Row): OpenedCredential {
    assertCredentialKind(name, kind, row);

    if (row.status === 'needs_login')
      throw new CredentialUnusableError(name, 'needs_login');

    try {
      if (kind === 'api-key') {
        const key = openStaticKey(this.ring, row, row).key;
        protectStoredValue(this.instanceConfig.config, key);

        return { kind, version: row.version, key };
      }

      const secrets = openCodexLogin(this.ring, row, row);
      this.protectSecrets(secrets);

      return {
        kind,
        version: row.version,
        expiresAt: row.expiresAt ?? new Date(0),
        secrets,
      };
    } catch (error) {
      if (error instanceof CredentialDecryptError)
        throw new CredentialUnusableError(name, 'undecryptable');
      throw error;
    }
  }

  private protectSecrets(secrets: CodexLoginSecret): void {
    protectStoredValue(this.instanceConfig.config, secrets.accessToken);
    protectStoredValue(this.instanceConfig.config, secrets.refreshToken);

    protectStoredValue(this.instanceConfig.config, secrets.idToken);
    protectStoredValue(this.instanceConfig.config, secrets.accountId);
  }
}
