import { Logger } from '@nestjs/common';

import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';

import { CredentialResolver, CredentialUnusableError } from '../credential-store/credential-resolver';
import type { CredentialRefreshOptions } from '../credential-store/credential-resolver';
import { StoredCredentialRepository } from '../credential-store/stored-credential.repository';
import { BUILT_IN_DEFAULTS } from '../instance-config/llame-config';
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
});

let sql: ReturnType<typeof postgres> | undefined;

try {
  const input = peerInput.parse(processEnvironment());
  sql = postgres(input.POSTGRES_URL, { max: 2 });
  const repository = new StoredCredentialRepository(drizzle({ client: sql }));

  const config: InstanceConfigReader = {
    config: { ...BUILT_IN_DEFAULTS, credentialStore: { keys: [input.CREDENTIAL_KEY] } },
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

  const result = await new CredentialResolver(config, repository, options).resolve(input.CREDENTIAL_NAME, 'openai-codex');
  const suffix = result.kind === 'openai-codex' ? result.accessToken.slice(-8) : '';
  process.stdout.write(`${JSON.stringify({ kind: result.kind, accessTokenSuffix: suffix })}\n`);
} catch (error) {
  const message = error instanceof CredentialUnusableError ? error.message : 'Credential peer failed';
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
} finally {
  await sql?.end();
}
