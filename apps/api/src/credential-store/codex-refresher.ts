import { Logger } from '@nestjs/common';

import { protectStoredValue } from '../instance-config/configured-credentials';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { storedCredentials } from '../db/schema';
import { PAYLOAD_FORMAT, sealPayload } from './credential-cipher';
import type { CodexLoginSecret } from './credential-cipher';
import type { CredentialKeyRing } from './credential-keys';
import { codexTokenClaims, refreshCodexToken } from './codex-oauth';
import type { CodexRefreshResult, CodexTokenClaims } from './codex-oauth';
import {
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
} from './credential-resolver';
import type {
  CredentialRefreshOptions,
  ResolvedCredential,
} from './credential-resolver';
import type { StoredCredentialRepository } from './stored-credential.repository';

type Row = typeof storedCredentials.$inferSelect;

type Dependencies = {
  readonly config: InstanceConfigReader;
  readonly repository: StoredCredentialRepository;
  readonly options: CredentialRefreshOptions;
  readonly ring: CredentialKeyRing;
  readonly owner: string;
  readonly resolveCurrent: (
    name: string,
    row: Row,
  ) => Promise<ResolvedCredential>;
  readonly openCurrent: (name: string, row: Row) => ResolvedCredential;
  readonly protectSecrets: (secrets: CodexLoginSecret) => void;
};

type Received = Extract<CodexRefreshResult, { outcome: 'refreshed' }>;

function payloadBinding(row: Row) {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    name: row.name,
    service: row.service,
    kind: row.kind,
  };
}

export class CodexRefresher {
  private readonly flights = new Map<string, Promise<ResolvedCredential>>();
  private readonly logger = new Logger(CodexRefresher.name);

  constructor(private readonly deps: Dependencies) {}

  refreshSingleFlight(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
  ): Promise<ResolvedCredential> {
    const existing = this.flights.get(name);

    if (existing) return existing;

    const flight = this.refresh(name, row, secrets);
    this.flights.set(name, flight);
    void flight
      .finally(() => {
        if (this.flights.get(name) === flight) this.flights.delete(name);
      })
      .catch(() => undefined);

    return flight;
  }

  private async refresh(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
  ): Promise<ResolvedCredential> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < this.deps.options.waitMs) {
      if (await this.takeLease(row)) {
        const refreshed = await this.exchange(name, row, secrets);

        if (refreshed) return refreshed;
      }

      const current = await this.findById(row.id);
      const newer = await this.newerRow(name, row, current);

      if (newer) return newer;

      if (current && (await this.markAbandoned(row, current))) {
        throw new CredentialUnusableError(name, 'needs_login');
      }

      await this.sleep(this.deps.options.pollMs);
    }

    const current = await this.findById(row.id);
    const newer = await this.newerRow(name, row, current);

    if (newer) return newer;

    if (current?.expiresAt && current.expiresAt.getTime() > Date.now()) {
      return this.deps.openCurrent(name, current);
    }

    throw new CredentialRefreshUnavailableError();
  }

  private async findById(id: string) {
    try {
      return await this.deps.repository.findById(id);
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async newerRow(
    name: string,
    oldRow: Row,
    current: Row | undefined,
  ): Promise<ResolvedCredential | null> {
    if (!current || current.version <= oldRow.version) return null;

    return this.deps.resolveCurrent(name, current);
  }

  private async takeLease(row: Row): Promise<boolean> {
    try {
      return !!(await this.deps.repository.takeRefreshLease({
        id: row.id,
        version: row.version,
        owner: this.deps.owner,
        leaseMs: this.deps.options.leaseMs,
      }));
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async markAbandoned(row: Row, current: Row): Promise<boolean> {
    if (
      current.exchangeVersion !== row.version ||
      !current.refreshLeaseUntil ||
      current.refreshLeaseUntil.getTime() > Date.now() ||
      !current.exchangeStartedAt ||
      Date.now() - current.exchangeStartedAt.getTime() <=
        this.deps.options.abandonedMs
    )
      return false;

    try {
      return (
        (await this.deps.repository.markAbandonedExchangeNeedsLogin({
          id: row.id,
          version: row.version,
          abandonedMs: this.deps.options.abandonedMs,
        })) !== undefined
      );
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async exchange(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
  ): Promise<ResolvedCredential | null> {
    const renew = setInterval(() => {
      void this.renew(row).catch(() => undefined);
    }, this.deps.options.renewMs);

    try {
      return await this.exchangeWithRetries(name, row, secrets);
    } finally {
      clearInterval(renew);
    }
  }

  private async renew(row: Row): Promise<void> {
    try {
      await this.deps.repository.renewRefreshLease({
        id: row.id,
        version: row.version,
        owner: this.deps.owner,
        leaseMs: this.deps.options.leaseMs,
      });
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async exchangeWithRetries(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
  ): Promise<ResolvedCredential | null> {
    for (
      let attempt = 0;
      attempt < this.deps.options.preSendRetries;
      attempt += 1
    ) {
      if (!(await this.markStarted(row))) return this.readCurrent(name, row);
      const outcome = await this.requestRefresh(secrets.refreshToken);

      if (outcome.outcome === 'not_sent') {
        this.logger.log(`Credential ${name} refresh ${outcome.outcome}`);
        await this.clearStarted(row);
        continue;
      }

      if (outcome.outcome === 'refreshed')
        return this.saveReplacement(name, row, secrets, outcome);
      this.logger.log(`Credential ${name} refresh ${outcome.outcome}`);

      return this.markNeedsLogin(name, row);
    }

    await this.release(row);
    throw new CredentialRefreshUnavailableError();
  }

  private async requestRefresh(
    refreshToken: string,
  ): Promise<CodexRefreshResult> {
    try {
      const endpoint = {
        issuer: this.deps.options.issuer,
        timeoutMs: this.deps.options.exchangeTimeoutMs,
      };

      const fetcher = this.deps.options.fetch;

      if (fetcher === undefined)
        return await refreshCodexToken(endpoint, refreshToken);

      return await refreshCodexToken(
        { ...endpoint, fetch: fetcher },
        refreshToken,
      );
    } catch {
      return { outcome: 'unknown' };
    }
  }

  private async markStarted(row: Row): Promise<boolean> {
    try {
      return await this.deps.repository.markExchangeStarted({
        id: row.id,
        version: row.version,
        owner: this.deps.owner,
      });
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async clearStarted(row: Row): Promise<void> {
    try {
      await this.deps.repository.clearExchangeStart({
        id: row.id,
        version: row.version,
        owner: this.deps.owner,
      });
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async release(row: Row): Promise<void> {
    try {
      await this.deps.repository.releaseRefreshLease({
        id: row.id,
        version: row.version,
        owner: this.deps.owner,
      });
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }

  private async readCurrent(
    name: string,
    row: Row,
  ): Promise<ResolvedCredential | null> {
    return this.newerRow(name, row, await this.findById(row.id));
  }

  private async markNeedsLogin(
    name: string,
    row: Row,
  ): Promise<ResolvedCredential | null> {
    try {
      const changed = await this.deps.repository.markNeedsLogin({
        id: row.id,
        expectedVersion: row.version,
      });

      if (changed) throw new CredentialUnusableError(name, 'needs_login');

      return this.newerRow(name, row, await this.findById(row.id));
    } catch (error) {
      if (
        error instanceof CredentialUnusableError ||
        error instanceof CredentialStoreError
      )
        throw error;
      throw new CredentialStoreError(error);
    }
  }

  private async saveReplacement(
    name: string,
    row: Row,
    stored: CodexLoginSecret,
    outcome: Received,
  ): Promise<ResolvedCredential | null> {
    const replacement = this.protectReceived(stored, outcome);

    if (!replacement) return this.markNeedsLogin(name, row);
    this.logger.log(`Credential ${name} refresh refreshed`);
    const primary = this.deps.ring.primary;

    if (!primary) return this.markNeedsLogin(name, row);

    const sealed = sealPayload(
      this.deps.ring,
      payloadBinding(row),
      replacement.secret,
    );

    const deadline = Date.now() + this.deps.options.writeRetryMs;

    while (true) {
      try {
        const saved = await this.deps.repository.replacePayload({
          id: row.id,
          expectedVersion: row.version,
          keyId: primary.id,
          payloadFormat: PAYLOAD_FORMAT,
          payload: sealed.payload,
          expiresAt: replacement.claims.expiresAt,
          accountLabel: replacement.claims.accountLabel,
        });

        if (!saved) return this.readCurrent(name, row);

        return this.codexResult(saved.version, replacement.secret);
      } catch {
        if (Date.now() >= deadline) return this.failWrite(name, row);

        await this.sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    }
  }

  private async failWrite(name: string, row: Row): Promise<ResolvedCredential> {
    const newer = await this.markNeedsLogin(name, row);

    if (newer) return newer;

    throw new CredentialUnusableError(name, 'needs_login');
  }

  private protectReceived(stored: CodexLoginSecret, outcome: Received) {
    protectStoredValue(this.deps.config.config, outcome.accessToken);

    if (outcome.refreshToken !== null)
      protectStoredValue(this.deps.config.config, outcome.refreshToken);

    if (outcome.idToken !== null)
      protectStoredValue(this.deps.config.config, outcome.idToken);

    let claims: CodexTokenClaims;

    try {
      claims = codexTokenClaims(
        outcome.accessToken,
        outcome.idToken ?? stored.idToken,
      );
    } catch {
      return null;
    }

    const secret: CodexLoginSecret = {
      accessToken: outcome.accessToken,
      refreshToken: outcome.refreshToken ?? stored.refreshToken,
      idToken: outcome.idToken ?? stored.idToken,
      accountId: claims.accountId ?? stored.accountId,
    };

    this.deps.protectSecrets(secret);

    return { claims, secret };
  }

  private codexResult(
    version: number,
    secret: CodexLoginSecret,
  ): ResolvedCredential {
    return {
      kind: 'openai-codex',
      version,
      accessToken: secret.accessToken,
      accountId: secret.accountId,
    };
  }

  private async sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    await promise;
  }
}
