import { Logger } from '@nestjs/common';

import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';

import { parseCredentialKeys } from '../credential-store/credential-keys';
import { CredentialResolver } from '../credential-store/credential-resolver';
import { CredentialUnusableError } from '../credential-store/credential-refresh-options';
import type { CredentialRefreshOptions } from '../credential-store/credential-refresh-options';
import { StoredCredentialRepository } from '../credential-store/storage/stored-credential.repository';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import type { InstanceConfigReader } from '../instance-config/instance-config.service';
import { processEnvironment } from '../tools/env';

Logger.overrideLogger(false);

const peerInput = z.object({
  POSTGRES_URL: z.string().min(1),
  CREDENTIAL_NAME: z.string().min(1),
  CREDENTIAL_KEY: z.string().min(1),
  CREDENTIAL_ISSUER: z.string().url(),
  CREDENTIAL_LEASE_MS: z.coerce.number().int().positive(),
  CREDENTIAL_RENEW_MS: z.coerce.number().int().positive(),
  CREDENTIAL_WAIT_MS: z.coerce.number().int().positive(),
  CREDENTIAL_POLL_MS: z.coerce.number().int().positive(),
  CREDENTIAL_ABANDONED_MS: z.coerce.number().int().positive(),
  CREDENTIAL_LOG_OCCUPIED_LEASE: z.enum(['0', '1']).default('0'),
});

type PeerInput = z.infer<typeof peerInput>;

type SqlClient = ReturnType<typeof postgres>;

function parsePeerInput(): PeerInput {
  return peerInput.parse(processEnvironment());
}

class PeerRepository extends StoredCredentialRepository {
  constructor(
    database: ConstructorParameters<typeof StoredCredentialRepository>[0],
    private readonly logOccupiedLease: boolean,
  ) {
    super(database);
  }

  override async takeRefreshLease(
    input: Parameters<StoredCredentialRepository['takeRefreshLease']>[0],
  ) {
    const lease = await super.takeRefreshLease(input);

    if (this.logOccupiedLease && !lease)
      process.stderr.write('credential refresh lease occupied\n');

    return lease;
  }
}

function createResolver(input: PeerInput, sql: SqlClient): CredentialResolver {
  const repository = new PeerRepository(
    drizzle({ client: sql }),
    input.CREDENTIAL_LOG_OCCUPIED_LEASE === '1',
  );

  const ring = parseCredentialKeys([input.CREDENTIAL_KEY]);

  const config: InstanceConfigReader = {
    config: {
      ...BUILT_IN_DEFAULTS,
      credentialStore: { keys: [input.CREDENTIAL_KEY] },
    },
  };

  const options: CredentialRefreshOptions = {
    leaseMs: input.CREDENTIAL_LEASE_MS,
    renewMs: input.CREDENTIAL_RENEW_MS,
    exchangeTimeoutMs: 10_000,
    waitMs: input.CREDENTIAL_WAIT_MS,
    pollMs: input.CREDENTIAL_POLL_MS,
    writeRetryMs: 300,
    abandonedMs: input.CREDENTIAL_ABANDONED_MS,
    preSendRetries: 3,
    expiryMarginMs: 300_000,
    issuer: input.CREDENTIAL_ISSUER,
  };

  return new CredentialResolver(config, ring, repository, options);
}

async function main(): Promise<void> {
  let sql: SqlClient | undefined;

  try {
    const input = parsePeerInput();
    sql = postgres(input.POSTGRES_URL, { max: 2 });

    const result = await createResolver(input, sql).resolve(
      input.CREDENTIAL_NAME,
      'openai-codex',
    );

    const suffix =
      result.kind === 'openai-codex' ? result.accessToken.slice(-8) : '';

    process.stdout.write(
      `${JSON.stringify({ kind: result.kind, accessTokenSuffix: suffix })}\n`,
    );
  } catch (error) {
    const message =
      error instanceof CredentialUnusableError
        ? error.message
        : 'Credential peer failed';

    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  } finally {
    await sql?.end();
  }
}

// oxlint-disable-next-line unicorn/prefer-top-level-await -- CommonJS output cannot use top-level await
void main();
