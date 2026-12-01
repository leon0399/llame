export type RecoveryCommand =
  | {
      readonly kind: 'removal';
      readonly id: string;
      readonly confirmedQuiescent: true;
    }
  | {
      readonly kind: 'use';
      readonly id: string;
      readonly confirmedQuiescent: true;
    };

export const RECOVERY_USAGE =
  'Usage: repositories:resolve-removal --operation-id <uuid> --confirm-machine-quiescent | repositories:resolve-path-use --use-id <uuid> --confirm-machine-quiescent';

export function parseRecoveryCommand(
  argv: ReadonlyArray<string>,
): RecoveryCommand | undefined {
  const [command, ...args] = argv;

  const kind =
    command === 'resolve-removal'
      ? 'removal'
      : command === 'resolve-path-use'
        ? 'use'
        : undefined;

  if (
    kind === undefined ||
    args.length !== 3 ||
    !args.includes('--confirm-machine-quiescent')
  )
    return undefined;

  const index = args.indexOf(
    kind === 'removal' ? '--operation-id' : '--use-id',
  );

  const id = z.uuid().safeParse(index === -1 ? undefined : args[index + 1]);

  if (!id.success) return undefined;

  return { kind, id: id.data, confirmedQuiescent: true };
}

import { z } from 'zod';
