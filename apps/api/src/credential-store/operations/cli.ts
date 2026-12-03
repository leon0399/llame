import { createInterface } from 'node:readline';
import { config } from 'dotenv';
import { NestFactory } from '@nestjs/core';

import { BUILT_IN_FEATURES } from '../../features';
import { installFeatures } from '../../features/registry';

import { CODEX_ISSUER } from '../codex/codex-oauth';
import { CodexLoginService } from '../codex/codex-login';
import { CredentialKeyCheckError } from '../keys/credential-key-check';
import { CredentialOperations } from './credential-operations';
import { runCredentialCommand } from './cli-commands';
import {
  CredentialCommandModule,
  CredentialMaintenanceModule,
} from './credential-operations.module';
import { readImportKey } from './read-import-key';

config({ path: '.env.local' });

const MAINTENANCE_COMMANDS = new Set(['status', 'disconnect']);

type LineInput = {
  readonly lines: AsyncIterable<string>;
  readonly close: () => void;
};

function lineInputFor(command: string | undefined): LineInput {
  if (command !== 'login') {
    return { lines: (async function* () {})(), close: () => undefined };
  }

  const input = createInterface({ input: process.stdin });

  return { lines: input, close: () => input.close() };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  const applicationModule = MAINTENANCE_COMMANDS.has(argv[0] ?? '')
    ? CredentialMaintenanceModule
    : CredentialCommandModule;

  installFeatures(BUILT_IN_FEATURES);

  const app = await NestFactory.createApplicationContext(applicationModule, {
    logger: ['error', 'warn'],
  });

  const lines = lineInputFor(argv[0]);

  try {
    return await runCredentialCommand(argv, {
      operations: app.get(CredentialOperations),
      login: app.get(CodexLoginService),
      endpoint: { issuer: CODEX_ISSUER },
      readAll: () => readImportKey(process.stdin),
      lines: lines.lines,
      closeLines: lines.close,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } finally {
    lines.close();
    await app.close().catch(() => undefined);
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(
      error instanceof CredentialKeyCheckError
        ? error.message
        : 'credential command failed',
    );
    process.exit(1);
  });
