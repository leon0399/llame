import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import { storedCredentials } from '../db/schema';
import { protectStoredValue } from '../instance-config/configured-credentials';
import { pgErrorCode } from '../db/pg-error';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { InstanceConfigService } from '../instance-config/instance-config.service';

import {
  openCodexLogin,
  openStaticKey,
  sealPayload,
} from './credential-cipher';
import type { PayloadBinding, SealedPayload } from './credential-cipher';
import { revokeCodexRefreshToken } from './codex-login-client';
import type { CodexOAuthEndpoint } from './codex-oauth';
import { CREDENTIAL_KEY_RING } from './credential-key-ring';
import type { CredentialKeyRing } from './credential-keys';
import type { CredentialKind } from './credential-resolver';
import { StoredCredentialRepository } from './stored-credential.repository';

type Row = typeof storedCredentials.$inferSelect;

type RowMaybe = Row | undefined;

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

function binding(row: Row) {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    name: row.name ?? '',
    service: row.service,
    kind: row.kind,
  };
}

function sealed(row: Row) {
  return {
    keyId: row.keyId,
    payloadFormat: row.payloadFormat,
    payload: row.payload,
  };
}

function storedKind(row: Row): CredentialKind {
  return row.service === 'openai-codex' ? 'openai-codex' : 'api-key';
}

function cleanKey(key: string): string {
  if (key.endsWith('\r\n')) return key.slice(0, -2);

  if (key.endsWith('\n')) return key.slice(0, -1);

  return key;
}

function assertSingleLine(key: string): void {
  if (key.trim().length === 0 || /[\r\n\0]/.test(key))
    throw new CredentialCommandError('the key must be one nonblank line');
}

@Injectable()
export class CredentialOperations {
  constructor(
    @Inject(StoredCredentialRepository)
    private readonly repository: StoredCredentialRepository,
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

    return [...this.references].map(([reference, kind]) => {
      const row = rows.find((candidate) => candidate.name === reference);

      return this.statusLine(reference, kind, row);
    });
  }

  async disconnect(
    name: string,
    endpoint: CodexOAuthEndpoint,
  ): Promise<{
    readonly deleted: boolean;
    readonly revocation: RevocationResult;
  }> {
    const kind = this.assertReferenced(name, null);
    const row = await this.repository.findInstallationByName(name);

    if (row === undefined)
      return { deleted: false, revocation: 'not_attempted' };

    if (!this.ring.byId.has(row.keyId)) {
      const deleted = await this.repository.deleteById({
        id: row.id,
        expectedVersion: row.version,
      });

      return { deleted, revocation: 'not_attempted' };
    }

    if (kind === 'api-key') {
      const deleted = await this.repository.deleteById({
        id: row.id,
        expectedVersion: row.version,
      });

      return { deleted, revocation: 'not_supported' };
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
    const skipped: Array<string> = [];
    let rotated = 0;

    for (const row of await this.repository.listInstallation()) {
      const outcome = await this.rotateRow(row);

      if (outcome === 'rotated') rotated += 1;

      if (outcome === 'skipped' && row.name !== null) skipped.push(row.name);
    }

    const remaining = (await this.repository.listInstallation()).filter(
      (row) => row.keyId !== this.ring.primary?.id,
    ).length;

    return { rotated, skipped, remaining };
  }

  private statusLine(
    name: string,
    kind: CredentialKind,
    row: RowMaybe,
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
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await this.repository.findInstallationByName(name);
      const id = current?.id ?? randomUUID();

      const bindingValue: PayloadBinding = {
        id,
        ownerUserId: null,
        name,
        service: 'static',
        kind: 'api_key',
      };

      const payload = sealPayload(this.ring, bindingValue, { key });

      if (current === undefined) {
        const inserted = await this.insertStaticKey(bindingValue, payload);

        if (inserted !== undefined) return { version: inserted.version };
        continue;
      }

      const replaced = await this.repository.replacePayload({
        id: current.id,
        expectedVersion: current.version,
        ...payload,
        expiresAt: null,
        accountLabel: null,
      });

      if (replaced !== undefined) return { version: replaced.version };
    }

    throw new CredentialCommandError(
      'the Credential changed; run import again',
    );
  }

  private async insertStaticKey(
    bindingValue: PayloadBinding,
    payload: SealedPayload,
  ): Promise<Row | undefined> {
    try {
      return await this.repository.insertInstallation({
        id: bindingValue.id,
        name: bindingValue.name ?? '',
        service: 'static',
        kind: 'api_key',
        ...payload,
        expiresAt: null,
        accountLabel: null,
      });
    } catch (error) {
      if (pgErrorCode(error) !== '23505') throw error;

      return undefined;
    }
  }

  private async disconnectCodex(
    row: Row,
    endpoint: CodexOAuthEndpoint,
  ): Promise<{
    readonly deleted: boolean;
    readonly revocation: RevocationResult;
  }> {
    const login = openCodexLogin(this.ring, binding(row), sealed(row));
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
    let row: RowMaybe = initial;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (row === undefined || row.keyId === primary.id) return 'primary';

      if (row.refreshOwner !== null || row.exchangeVersion !== null)
        return 'skipped';
      const key = this.ring.byId.get(row.keyId);

      if (key === undefined) return 'skipped';
      const rowBinding = binding(row);
      const oldRing: CredentialKeyRing = { primary: key, byId: this.ring.byId };

      const secret =
        storedKind(row) === 'api-key'
          ? openStaticKey(oldRing, rowBinding, sealed(row))
          : openCodexLogin(oldRing, rowBinding, sealed(row));

      const result = await this.repository.reencrypt({
        id: row.id,
        expectedVersion: row.version,
        ...sealPayload(this.ring, rowBinding, secret),
      });

      if (result !== undefined) return 'rotated';
      row = await this.repository.findInstallationByName(row.name ?? '');
    }

    return 'skipped';
  }
}
