import { config } from 'dotenv';
import { userInfo } from 'node:os';
import { NestFactory } from '@nestjs/core';

import { RECOVERY_USAGE, parseRecoveryCommand } from './cli-commands';
import {
  OperatorRecoveryError,
  OperatorRecoveryService,
} from './recovery.service';
import { OperationsModule } from './operations.module';

const command = (() => {
  const parsed = parseRecoveryCommand(process.argv.slice(2));

  if (parsed === undefined) {
    console.error(RECOVERY_USAGE);
    process.exit(1);
    throw new Error('unreachable');
  }

  return parsed;
})();

config({ path: '.env.local' });

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(OperationsModule);

  try {
    await app
      .get(OperatorRecoveryService)
      .recover(command, userInfo().username);
    console.log('Operator recovery completed.');
  } finally {
    await app.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  if (error instanceof OperatorRecoveryError) {
    console.error(error.message);
  } else {
    console.error('Operator recovery failed.');
  }

  process.exit(1);
});
