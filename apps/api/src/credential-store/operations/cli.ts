import { createInterface } from 'node:readline';
import { config } from 'dotenv';
import { NestFactory } from '@nestjs/core';

import { CODEX_ISSUER } from '../codex-oauth';
import { CodexLoginService } from '../codex-login';
import { CredentialOperations } from '../credential-operations';
import { runCredentialCommand } from './cli-commands';
import {
  CredentialCommandModule,
  CredentialMaintenanceModule,
} from './credential-operations.module';

config({ path: '.env.local' });

async function readAll(): Promise<string> {
  const chunks: Array<Buffer> = [];

  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString('utf8');
}
async function* readLines(): AsyncIterable<string> {
  const input = createInterface({ input: process.stdin });

  try {
    for await (const line of input) yield line;
  } finally {
    input.close();
  }
}


async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const module =
    argv[0] === 'status' || argv[0] === 'disconnect'
      ? CredentialMaintenanceModule
      : CredentialCommandModule;
  const app = await NestFactory.createApplicationContext(module, {
    logger: ['error', 'warn'],
  });

  try {

    return await runCredentialCommand(argv, {
      operations: app.get(CredentialOperations),
      login: app.get(CodexLoginService),
      endpoint: { issuer: CODEX_ISSUER },
      readAll,
      lines: readLines(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } finally {
    await app.close().catch(() => undefined);
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    console.error('credential command failed');
    process.exitCode = 1;
  });
