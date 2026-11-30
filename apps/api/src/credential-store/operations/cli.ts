import { createInterface } from 'node:readline';
import { config } from 'dotenv';
import { NestFactory } from '@nestjs/core';

import { CODEX_ISSUER } from '../codex-oauth';
import { CodexLoginService } from '../codex-login';
import { CredentialKeyCheckError } from '../credential-key-check';
import { CredentialOperations } from '../credential-operations';
import { runCredentialCommand } from './cli-commands';
import {
  CredentialCommandModule,
  CredentialMaintenanceModule,
} from './credential-operations.module';

config({ path: '.env.local' });

function consumeImportByte(
  byte: number,
  input: Uint8Array,
  size: number,
  terminal: boolean,
): number {
  if (terminal && byte === 3) throw new Error('import cancelled');

  if (terminal && (byte === 4 || byte === 10 || byte === 13)) return -1;

  if (terminal && (byte === 8 || byte === 127)) return Math.max(size - 1, 0);

  if (size === input.length) throw new Error('the key is too long');

  input[size] = byte;

  return size + 1;
}

type ImportProgress = {
  readonly size: number;
  readonly finished: boolean;
};

function consumeImportChunk(
  bytes: Uint8Array,
  input: Uint8Array,
  start: number,
  terminal: boolean,
): ImportProgress {
  let size = start;

  for (const byte of bytes) {
    const next = consumeImportByte(byte, input, size, terminal);

    if (next < 0) return { size, finished: true };

    size = next;
  }

  return { size, finished: false };
}

async function readAll(): Promise<string> {
  const input: Buffer = Buffer.alloc(65_536);
  let size = 0;
  const terminal = process.stdin.isTTY === true;

  if (terminal) process.stdin.setRawMode(true);

  try {
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const progress = consumeImportChunk(bytes, input, size, terminal);

      size = progress.size;

      if (progress.finished) break;
    }
  } finally {
    if (terminal) process.stdin.setRawMode(false);
  }

  return input.toString('utf8', 0, size);
}

function createLineInput() {
  const input = createInterface({ input: process.stdin });

  return { lines: input, close: () => input.close() };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  const applicationModule =
    argv[0] === 'status' || argv[0] === 'disconnect'
      ? CredentialMaintenanceModule
      : CredentialCommandModule;

  const app = await NestFactory.createApplicationContext(applicationModule, {
    logger: ['error', 'warn'],
  });

  const lines = argv[0] === 'login' ? createLineInput() : undefined;

  try {
    return await runCredentialCommand(argv, {
      operations: app.get(CredentialOperations),
      login: app.get(CodexLoginService),
      endpoint: { issuer: CODEX_ISSUER },
      readAll,
      lines: lines?.lines ?? (async function* () {})(),
      closeLines: () => lines?.close(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } finally {
    lines?.close();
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
