import { Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';

import { protectStoredValue } from '../../instance-config/configured-credentials';
import type { SteadConfig } from '../../instance-config/stead-config';
import { storedCredentials } from '../../db/schema';
import { sealPayload } from '../storage/credential-cipher';
import type { CodexLoginSecret } from '../storage/credential-cipher';
import type { CredentialKeyRing } from '../credential-keys';
import { codexTokenClaims, refreshCodexToken } from './codex-oauth';
import type { CodexRefreshResult, CodexTokenClaims } from './codex-oauth';
import {
  CredentialRefreshUnavailableError,
  CredentialStoreError,
  CredentialUnusableError,
  codexResult,
} from '../credential-refresh-options';
import type { CredentialRefreshOptions } from '../credential-refresh-options';
import type { ResolvedCredential } from '../credential-resolver';
import type { StoredCredentialRepository } from '../storage/stored-credential.repository';

type Row = typeof storedCredentials.$inferSelect;

type OpenedCurrent = {
  readonly expiresAt: Date;
  readonly secrets: CodexLoginSecret;
  readonly result: ResolvedCredential;
};

type Dependencies = {
  readonly config: { readonly config: SteadConfig };
  readonly repository: StoredCredentialRepository;
  readonly options: CredentialRefreshOptions;
  readonly ring: CredentialKeyRing;
  readonly owner: string;
  readonly openCurrent: (name: string, row: Row) => OpenedCurrent;
  readonly protectSecrets: (secrets: CodexLoginSecret) => void;
};

type Received = Extract<CodexRefreshResult, { readonly outcome: 'refreshed' }>;

type NotSent = Extract<CodexRefreshResult, { readonly outcome: 'not_sent' }>;

type ExchangeResult = RefreshOutcome | NotSent | null;

type RefreshSingleFlightInput = {
  readonly name: string;
  readonly row: Row;
  readonly secrets: CodexLoginSecret;
  readonly rejectedValue?: string;
  readonly versionHops?: number;
};

type RefreshOutcome = {
  readonly credential: ResolvedCredential;
  readonly exchanged: boolean;
};

function isNotSent(result: ExchangeResult): result is NotSent {
  return (
    result !== null && 'outcome' in result && result.outcome === 'not_sent'
  );
}

export class CodexRefresher {
  private readonly flights = new Map<string, Promise<RefreshOutcome>>();
  private readonly logger = new Logger(CodexRefresher.name);

  constructor(private readonly deps: Dependencies) {}

  refreshSingleFlight(
    input: RefreshSingleFlightInput,
  ): Promise<ResolvedCredential> {
    return this.refreshFlight(input).then((outcome) => {
      // Only a stored fallback is stale; an exchange may legitimately reuse the token.
      if (
        !outcome.exchanged &&
        input.rejectedValue !== undefined &&
        outcome.credential.kind === 'openai-codex' &&
        outcome.credential.accessToken === input.rejectedValue
      )
        throw new CredentialRefreshUnavailableError();

      return outcome.credential;
    });
  }

  private refreshFlight({
    name,
    row,
    secrets,
    versionHops = 0,
  }: RefreshSingleFlightInput): Promise<RefreshOutcome> {
    const key = `${row.id}:${row.version}`;
    const existing = this.flights.get(key);

    if (existing) return existing;

    const flight = this.refresh(name, row, secrets, versionHops);
    this.flights.set(key, flight);
    void flight
      .finally(() => {
        if (this.flights.get(key) === flight) this.flights.delete(key);
      })
      .catch(() => undefined);

    return flight;
  }

  private async refresh(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
    versionHops = 0,
  ): Promise<RefreshOutcome> {
    const startedAt = Date.now();
    let current: Row;

    while (Date.now() - startedAt < this.deps.options.waitMs) {
      if (await this.takeLease(row)) {
        const refreshed = await this.exchange(name, row, secrets);

        if (isNotSent(refreshed))
          return this.fallbackAfterWait(name, row, versionHops);

        if (refreshed) return refreshed;
      }

      current = await this.findById(name, row.id);
      const newer = await this.newerRow(name, row, current, versionHops);

      if (newer) return newer;

      if (await this.markAbandoned(row, current))
        throw new CredentialUnusableError(name, 'needs_login');
      await delay(this.deps.options.pollMs);
    }

    return this.fallbackAfterWait(name, row, versionHops);
  }

  private async fallbackAfterWait(
    name: string,
    row: Row,
    versionHops: number,
  ): Promise<RefreshOutcome> {
    const current = await this.findById(name, row.id);
    const newer = await this.newerRow(name, row, current, versionHops);

    if (newer) return newer;

    if (current.expiresAt && current.expiresAt.getTime() > Date.now())
      return {
        credential: this.deps.openCurrent(name, current).result,
        exchanged: false,
      };
    throw new CredentialRefreshUnavailableError();
  }

  private async findById(name: string, id: string): Promise<Row> {
    const current = await this.store(() => this.deps.repository.findById(id));

    if (!current) throw new CredentialUnusableError(name, 'not_stored');

    return current;
  }

  private async newerRow(
    name: string,
    oldRow: Row,
    current: Row,
    versionHops: number,
  ): Promise<RefreshOutcome | null> {
    if (current.version <= oldRow.version) return null;

    if (versionHops >= 3) throw new CredentialRefreshUnavailableError();
    const opened = this.deps.openCurrent(name, current);

    if (
      opened.expiresAt.getTime() >
      Date.now() + this.deps.options.expiryMarginMs
    )
      return { credential: opened.result, exchanged: false };

    return this.refreshFlight({
      name,
      row: current,
      secrets: opened.secrets,
      versionHops: versionHops + 1,
    });
  }

  private takeLease(row: Row): Promise<boolean> {
    return this.store(
      async () =>
        !!(await this.deps.repository.takeRefreshLease({
          ...this.lease(row),
          leaseMs: this.deps.options.leaseMs,
        })),
    );
  }

  private markAbandoned(row: Row, current: Row): Promise<boolean> {
    if (current.exchangeVersion !== row.version) return Promise.resolve(false);

    return this.store(
      async () =>
        (await this.deps.repository.markAbandonedExchangeNeedsLogin({
          id: row.id,
          version: row.version,
          abandonedMs: this.deps.options.abandonedMs,
        })) !== undefined,
    );
  }

  private async exchange(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
  ): Promise<ExchangeResult> {
    const renew = setInterval(() => {
      void this.renew(row).catch(() => undefined);
    }, this.deps.options.renewMs);

    try {
      return await this.exchangeWithRetries(name, row, secrets);
    } finally {
      clearInterval(renew);
    }
  }

  private renew(row: Row): Promise<void> {
    return this.store(async () => {
      await this.deps.repository.renewRefreshLease({
        ...this.lease(row),
        leaseMs: this.deps.options.leaseMs,
      });
    });
  }

  private async exchangeWithRetries(
    name: string,
    row: Row,
    secrets: CodexLoginSecret,
  ): Promise<ExchangeResult> {
    for (
      let attempt = 0;
      attempt < 1 + this.deps.options.preSendRetries;
      attempt += 1
    ) {
      if (!(await this.markStarted(row))) return this.readCurrent(name, row);
      const outcome = await this.requestRefresh(secrets.refreshToken);

      if (outcome.outcome === 'not_sent') {
        this.logger.log(`Credential ${name} refresh ${outcome.outcome}`);
        await this.clearStarted(row);
        continue;
      }

      this.logger.log(
        `Credential ${name} refresh ${outcome.outcome}${outcome.outcome === 'permanent' ? ` (${outcome.reason})` : ''}`,
      );

      if (outcome.outcome === 'refreshed')
        return this.saveReplacement(name, row, secrets, outcome);

      return this.markNeedsLogin(name, row);
    }

    await this.release(row);

    return { outcome: 'not_sent' };
  }

  private requestRefresh(refreshToken: string): Promise<CodexRefreshResult> {
    return refreshCodexToken(
      {
        issuer: this.deps.options.issuer,
        timeoutMs: this.deps.options.exchangeTimeoutMs,
        fetch: this.deps.options.fetch ?? fetch,
      },
      refreshToken,
    );
  }

  private markStarted(row: Row): Promise<boolean> {
    return this.store(() =>
      this.deps.repository.markExchangeStarted(this.lease(row)),
    );
  }

  private clearStarted(row: Row): Promise<void> {
    return this.store(async () => {
      await this.deps.repository.clearExchangeStart(this.lease(row));
    });
  }

  private release(row: Row): Promise<void> {
    return this.store(async () => {
      await this.deps.repository.releaseRefreshLease(this.lease(row));
    });
  }

  private async readCurrent(
    name: string,
    row: Row,
  ): Promise<RefreshOutcome | null> {
    return this.newerRow(name, row, await this.findById(name, row.id), 0);
  }

  private async markNeedsLogin(
    name: string,
    row: Row,
  ): Promise<RefreshOutcome | null> {
    const changed = await this.store(() =>
      this.deps.repository.markNeedsLogin({
        id: row.id,
        expectedVersion: row.version,
      }),
    );

    if (changed) throw new CredentialUnusableError(name, 'needs_login');

    return this.newerRow(name, row, await this.findById(name, row.id), 0);
  }

  private async saveReplacement(
    name: string,
    row: Row,
    stored: CodexLoginSecret,
    outcome: Received,
  ): Promise<RefreshOutcome | null> {
    const replacement = this.protectReceived(stored, outcome);

    if (!replacement) return this.markNeedsLogin(name, row);
    this.logger.log(`Credential ${name} refresh refreshed`);

    if (!this.deps.ring.primary) return this.markNeedsLogin(name, row);

    const sealed = sealPayload(this.deps.ring, row, replacement.secret);
    const deadline = Date.now() + this.deps.options.writeRetryMs;

    while (true) {
      try {
        const saved = await this.deps.repository.replacePayload({
          id: row.id,
          expectedVersion: row.version,
          ...sealed,
          expiresAt: replacement.claims.expiresAt,
          accountLabel: replacement.claims.accountLabel,
        });

        if (!saved) return this.readCurrent(name, row);

        return {
          credential: codexResult(saved.version, replacement.secret),
          exchanged: true,
        };
      } catch {
        if (Date.now() >= deadline) return this.failWrite(name, row);
        await delay(Math.min(100, Math.max(1, deadline - Date.now())));
      }
    }
  }

  private async failWrite(name: string, row: Row): Promise<RefreshOutcome> {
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

    protectStoredValue(this.deps.config.config, secret.accountId);

    return { claims, secret };
  }

  private lease(row: Row) {
    return { id: row.id, version: row.version, owner: this.deps.owner };
  }

  private async store<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw new CredentialStoreError(error);
    }
  }
}
