import { parseRecoveryCommand } from './cli-commands';

const id = crypto.randomUUID();

it.each([
  {
    argv: [
      'resolve-removal',
      '--operation-id',
      id,
      '--confirm-machine-quiescent',
    ],
    kind: 'removal',
  },
  {
    argv: ['resolve-path-use', '--confirm-machine-quiescent', '--use-id', id],
    kind: 'use',
  },
])(
  'requires explicit quiescence attestation for $kind recovery',
  ({ argv, kind }) => {
    expect(parseRecoveryCommand(argv)).toEqual({
      kind,
      id,
      confirmedQuiescent: true,
    });
  },
);

it.each(
  [
    [],
    ['resolve-removal', '--operation-id', id],
    ['resolve-path-use', '--use-id', id],
    ['resolve-removal', '--use-id', id, '--confirm-machine-quiescent'],
    [
      'resolve-removal',
      '--operation-id',
      'invalid',
      '--confirm-machine-quiescent',
    ],
    [
      'resolve-removal',
      '--operation-id',
      id,
      '--confirm-machine-quiescent',
      '--operation-id',
      id,
    ],
    [
      'resolve-removal',
      '--operation-id',
      id,
      '--confirm-machine-quiescent=false',
    ],
  ].map((argv) => ({ argv })),
)('rejects malformed or unattested arguments $argv', ({ argv }) => {
  expect(parseRecoveryCommand(argv)).toBeUndefined();
});
