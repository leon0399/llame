import { CodexLoginService } from '../codex/codex-login';
import { CodexTokenError } from '../codex/codex-oauth';
import { CodexLoginError } from '../codex/codex-login-client';
import {
  CredentialCommandError,
  CredentialOperations,
} from './credential-operations';
import type { CredentialStatusLine } from './credential-operations';
import type { CodexOAuthEndpoint } from '../codex/codex-oauth';

export type CredentialCommandDependencies = {
  readonly operations: Pick<
    CredentialOperations,
    | 'assertReferenced'
    | 'importStaticKey'
    | 'status'
    | 'disconnect'
    | 'rotateKeys'
  >;
  readonly login: Pick<CodexLoginService, 'login'>;
  readonly endpoint: CodexOAuthEndpoint;
  readonly readAll: () => Promise<string>;
  readonly lines: AsyncIterable<string>;
  readonly closeLines?: () => void;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
};

const USAGE =
  'Usage: credential <login <name> [--device]|import <name>|status [<name>]|disconnect <name>|rotate-keys>';

function formatStatus(line: CredentialStatusLine): string {
  const account = line.accountLabel ?? '-';
  const expires = line.expiresAt?.toISOString() ?? '-';

  return `${line.name}  ${line.kind}  ${line.state}  ${account}  ${expires}`;
}

function usage(err: (line: string) => void): number {
  err(USAGE);

  return 2;
}

function knownError(error: unknown): error is Error {
  return (
    error instanceof CredentialCommandError ||
    error instanceof CodexLoginError ||
    error instanceof CodexTokenError
  );
}

async function runLogin(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  if (argv.length < 2 || argv.length > 3) return usage(deps.err);
  const device = argv[2] === '--device';

  if (argv.length === 3 && !device) return usage(deps.err);
  const name = argv[1];

  if (name === undefined) return usage(deps.err);

  deps.operations.assertReferenced(name, 'openai-codex');

  const loginIo = {
    out: deps.out,
    lines: deps.lines,
    closeLines: () => deps.closeLines?.(),
  };

  await deps.login.login(name, loginIo, { endpoint: deps.endpoint, device });
  deps.out(`Credential ${name} stored.`);

  return 0;
}

async function runImport(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  if (argv.length !== 2) return usage(deps.err);
  const name = argv[1];

  if (name === undefined) return usage(deps.err);

  deps.operations.assertReferenced(name, 'api-key');
  await deps.operations.importStaticKey(name, await deps.readAll());
  deps.out(`Credential ${name} imported.`);

  return 0;
}

async function runStatus(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  if (argv.length > 2) return usage(deps.err);
  const lines = await deps.operations.status(argv[1]);

  for (const line of lines) deps.out(formatStatus(line));

  return 0;
}

async function runDisconnect(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  if (argv.length !== 2) return usage(deps.err);
  const name = argv[1];

  if (name === undefined) return usage(deps.err);
  const result = await deps.operations.disconnect(name, deps.endpoint);

  deps.out(`Credential ${name} ${result.deleted ? 'deleted.' : 'not stored.'}`);

  if (result.revocation === 'confirmed') deps.out('Revocation confirmed.');

  if (result.revocation === 'failed') deps.out('Revocation not confirmed.');

  if (result.deleted && result.revocation === 'not_attempted')
    deps.out(
      'Revocation was not attempted: the key that encrypted it is not configured.',
    );

  return result.revocation === 'failed' ? 1 : 0;
}

async function runRotate(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  if (argv.length !== 1) return usage(deps.err);
  const result = await deps.operations.rotateKeys();

  deps.out(
    `Rotated ${result.rotated}; skipped ${result.skipped.length}; remaining ${result.remaining}.`,
  );

  for (const name of result.skipped) deps.out(`Skipped ${name}.`);

  return result.skipped.length > 0 || result.remaining > 0 ? 1 : 0;
}

async function dispatch(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  switch (argv[0]) {
    case 'login':
      return runLogin(argv, deps);
    case 'import':
      return runImport(argv, deps);
    case 'status':
      return runStatus(argv, deps);
    case 'disconnect':
      return runDisconnect(argv, deps);
    case 'rotate-keys':
      return runRotate(argv, deps);
    default:
      return usage(deps.err);
  }
}

export async function runCredentialCommand(
  argv: ReadonlyArray<string>,
  deps: CredentialCommandDependencies,
): Promise<number> {
  try {
    return await dispatch(argv, deps);
  } catch (error: unknown) {
    if (knownError(error)) deps.err(error.message);
    else deps.err('credential command failed');

    return 1;
  }
}
