import { Inject, Injectable } from '@nestjs/common';
import { storedCredentials } from '../../db/schema';
import { protectStoredValue } from '../../instance-config/configured-credentials';
import type { InstanceConfigReader } from '../../instance-config/instance-config.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';

import {
  CredentialDecryptError,
  openCodexLogin,
  openStaticKey,
  sealPayload,
} from '../storage/credential-cipher';
import { revokeCodexRefreshToken } from '../codex/codex-login-client';
import type { CodexOAuthEndpoint } from '../codex/codex-oauth';
import { CREDENTIAL_KEY_RING } from '../keys/credential-key-ring';
import type { CredentialKeyRing } from '../credential-keys';
import { DEFAULT_CREDENTIAL_REFRESH_OPTIONS } from '../credential-refresh-options';
import type { CredentialKind } from '../credential-resolver';
import { StoredCredentialRepository } from '../storage/stored-credential.repository';
import { writeStoredCredential } from './write-stored-credential';

type Row = typeof storedCredentials.$inferSelect;

export const CREDENTIAL_REFERENCES = Symbol('CREDENTIAL_REFERENCES');

export type CredentialState =
  | 'not stored'
  | 'active'
  | 'needs login'
  | 'key missing';

export type CredentialStatusLine = {
  readonly name: string;
  readonly kind: CredentialKind;
  readonly state: CredentialState;
  readonly accountLabel: string | null;
  readonly expiresAt: Date | null;
};

export type RevocationResult =
  | 'confirmed'
  | 'failed'
  | 'not_attempted'
  | 'not_supported';

export class CredentialCommandError extends Error {}

function storedKind(row: Row): CredentialKind {
  return row.kind === 'oauth' ? 'openai-codex' : 'api-key';
}

function cleanKey(key: string): string {
  return key.replace(/\r?\n$/, '');
}

function assertSingleLine(key: string): void {
  if (key.trim().length === 0 || /[\r\n\0]/.test(key))
    throw new CredentialCommandError('the key must be one nonblank line');
}

@Injectable()
export class CredentialOperations {
  constructor(
    @Inject(StoredCredentialRepository)
    private readonly repository: Pick<
      StoredCredentialRepository,
      | 'findInstallationByName'
      | 'listInstallation'
      | 'deleteById'
      | 'keyIdsInUse'
      | 'markAbandonedExchangeNeedsLogin'
      | 'reencrypt'
      | 'findById'
      | 'insertInstallation'
      | 'replacePayload'
    >,
    @Inject(CREDENTIAL_KEY_RING)
    private readonly ring: CredentialKeyRing,
    @Inject(CREDENTIAL_REFERENCES)
    private readonly references: ReadonlyMap<string, CredentialKind>,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigReader,
  ) {}

  assertReferenced(name: string, kind: CredentialKind | null): CredentialKind {
    const actual = this.references.get(name);

    if (actual === undefined)
      throw new CredentialCommandError(`config does not reference ${name}`);

    if (kind !== null && actual !== kind)
      throw new CredentialCommandError(`${name} is a ${actual} Credential`);

    return actual;
  }

  async importStaticKey(
    name: string,
    key: string,
  ): Promise<{ readonly version: number }> {
    this.assertReferenced(name, 'api-key');

    if (this.ring.primary === null)
      throw new CredentialCommandError('credentialStore.keys is necessary');

    const value = cleanKey(key);
    assertSingleLine(value);
    protectStoredValue(this.instanceConfig.config, value);

    return this.saveStaticKey(name, value);
  }

  async status(name?: string): Promise<ReadonlyArray<CredentialStatusLine>> {
    if (name !== undefined) {
      const kind = this.assertReferenced(name, null);
      const row = await this.repository.findInstallationByName(name);

      return [this.statusLine(name, kind, row)];
    }

    const rows = await this.repository.listInstallation();
    const rowsByName = new Map(rows.map((row) => [row.name, row]));

    return [...this.references].map(([reference, kind]) =>
      this.statusLine(reference, kind, rowsByName.get(reference)),
    );
  }

  async disconnect(
    name: string,
    endpoint: CodexOAuthEndpoint,
  ): Promise<{
    readonly deleted: boolean;
    readonly revocation: RevocationResult;
  }> {
    this.assertReferenced(name, null);
    const row = await this.repository.findInstallationByName(name);

    if (row === undefined)
      return { deleted: false, revocation: 'not_attempted' };

    if (!this.ring.byId.has(row.keyId) || row.kind === 'api_key') {
      const deleted = await this.repository.deleteById({
        id: row.id,
        expectedVersion: row.version,
      });

      if (!deleted)
        throw new CredentialCommandError(
          'the Credential changed; run disconnect again',
        );

      return {
        deleted: true,
        revocation: this.ring.byId.has(row.keyId)
          ? 'not_supported'
          : 'not_attempted',
      };
    }

    return this.disconnectCodex(row, endpoint);
  }

  async rotateKeys(): Promise<{
    readonly rotated: number;
    readonly skipped: ReadonlyArray<string>;
    readonly remaining: number;
  }> {
    if (this.ring.primary === null)
      throw new CredentialCommandError('credentialStore.keys is necessary');

    const primary = this.ring.primary;
    const skipped: Array<string> = [];
    let rotated = 0;

    for (const row of await this.repository.listInstallation()) {
      const outcome = await this.rotateRow(row);

      if (outcome === 'rotated') rotated += 1;

      if (outcome === 'skipped') skipped.push(row.name ?? '(unnamed)');
    }

    const remaining = (await this.repository.keyIdsInUse()).filter(
      (row) => row.keyId !== primary.id,
    ).length;

    return { rotated, skipped, remaining };
  }

  private statusLine(
    name: string,
    kind: CredentialKind,
    row: Row | undefined,
  ): CredentialStatusLine {
    if (row === undefined)
      return {
        name,
        kind,
        state: 'not stored',
        accountLabel: null,
        expiresAt: null,
      };

    const state: CredentialState = !this.ring.byId.has(row.keyId)
      ? 'key missing'
      : row.status === 'needs_login'
        ? 'needs login'
        : 'active';

    return {
      name,
      kind,
      state,
      accountLabel: row.accountLabel,
      expiresAt: row.expiresAt,
    };
  }

  private async saveStaticKey(
    name: string,
    key: string,
  ): Promise<{ readonly version: number }> {
    const row = await writeStoredCredential({
      repository: this.repository,
      name,
      service: 'static',
      kind: 'api_key',
      seal: (id) => ({
        ...sealPayload(
          this.ring,
          { id, ownerUserId: null, name, service: 'static', kind: 'api_key' },
          { key },
        ),
        expiresAt: null,
        accountLabel: null,
      }),
      onKindMismatch: (current) =>
        new CredentialCommandError(
          `${name} holds a ${storedKind(current)} Credential; disconnect it first`,
        ),
    });

    if (row !== undefined) return { version: row.version };

    throw new CredentialCommandError(
      'the Credential changed; run import again',
    );
  }

  private async disconnectCodex(
    row: Row,
    endpoint: CodexOAuthEndpoint,
  ): Promise<{
    readonly deleted: boolean;
    readonly revocation: RevocationResult;
  }> {
    const login = openCodexLogin(this.ring, row, row);
    protectStoredValue(this.instanceConfig.config, login.refreshToken);

    const deleted = await this.repository.deleteById({
      id: row.id,
      expectedVersion: row.version,
    });

    if (!deleted)
      throw new CredentialCommandError(
        'the Credential changed; run disconnect again',
      );
    const revoked = await revokeCodexRefreshToken(endpoint, login.refreshToken);

    return { deleted: true, revocation: revoked ? 'confirmed' : 'failed' };
  }

  private async rotateRow(
    initial: Row,
  ): Promise<'rotated' | 'skipped' | 'primary'> {
    const primary = this.ring.primary;

    if (primary === null) return 'skipped';
    let row: Row | undefined = initial;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (row === undefined || row.keyId === primary.id) return 'primary';

      if (row.exchangeVersion !== null) {
        await this.repository.markAbandonedExchangeNeedsLogin({
          id: row.id,
          version: row.version,
          abandonedMs: DEFAULT_CREDENTIAL_REFRESH_OPTIONS.abandonedMs,
        });

        return 'skipped';
      }

      if (!this.ring.byId.has(row.keyId)) return 'skipped';

      const reencrypted = await this.reencryptRow(row);

      if (reencrypted === 'skipped') return 'skipped';

      if (reencrypted) return 'rotated';

      row = await this.repository.findById(row.id);
    }

    return 'skipped';
  }

  private async reencryptRow(row: Row): Promise<boolean | 'skipped'> {
    try {
      const secret =
        storedKind(row) === 'api-key'
          ? openStaticKey(this.ring, row, row)
          : openCodexLogin(this.ring, row, row);

      return (
        (await this.repository.reencrypt({
          id: row.id,
          expectedVersion: row.version,
          ...sealPayload(this.ring, row, secret),
        })) !== undefined
      );
    } catch (error) {
      if (error instanceof CredentialDecryptError) return 'skipped';

      throw error;
    }
  }
}
