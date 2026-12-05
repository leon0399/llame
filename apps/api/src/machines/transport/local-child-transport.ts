/**
 * The local Machine's link: the daemon's Unix socket (host-as-machine design
 * D4). The host serves its own Machine through the same wire, session,
 * identity bind, and failure vocabulary every other Machine uses.
 *
 * The daemon receives only OS identity and its own configuration directory.
 * API, worker, and Sentry credentials never cross into its tools.
 */
import { connectSocket, daemonBinary } from '@workspace/machine-protocol';
import { execFileSync } from 'node:child_process';
import { connect as connectNetSocket, type Socket } from 'node:net';

import { processEnvironment } from '../../tools/env';

import {
  machineSocketPath,
  type MachineLinkEnd,
  type MachineTransport,
  type MachineTransportFactory,
} from './machine-transport';
import {
  MachineIdentityMismatchError,
  MachineUnavailableError,
} from '../machine-session-errors';

/**
 * The child env's identity and OS variables, copied only when the worker has
 * them: an unset variable stays unset rather than becoming an empty string.
 */
const COPIED_ENVIRONMENT_NAMES = [
  'PATH',
  'HOME',
  'TMPDIR',
  'USER',
  'LOGNAME',
] as const;

/**
 * Where the daemon keeps its own state. `STEAD_MACHINE_CONFIG_DIR` is the
 * daemon's documented override; `XDG_CONFIG_HOME` is its documented default.
 */
const MACHINE_CONFIGURATION_NAMES = [
  'STEAD_MACHINE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'STEAD_MACHINE_STATE_DIR',
  'XDG_STATE_HOME',
] as const;

const MACHINE_TELEMETRY_NAMES = [
  'SENTRY_DSN',
  'SENTRY_ENVIRONMENT',
  'SENTRY_RELEASE',
] as const;

/**
 * The fixed locale pair every managed child gets: a daemon started under an
 * operator's interactive locale would otherwise pass it on to every tool.
 */
const FIXED_LOCALE = {
  LANG: 'C.UTF-8',
  TERM: 'dumb',
} as const;

export type LocalMachineCommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env: NodeJS.ProcessEnv },
) => string;

export type LocalMachineSocketConnector = (path: string) => Socket;

export type LocalChildTransportFactoryOptions = {
  /** The program and its arguments, defaulting to `STEAD_MACHINE_COMMAND`. */
  readonly command?: string;
  /** The environment the allowlist is copied FROM (defaults to the worker's). */
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for obtaining the daemon's socket path. */
  readonly runCommand?: LocalMachineCommandRunner;
  /** Test seam for opening the returned daemon socket. */
  readonly connect?: LocalMachineSocketConnector;
};

/**
 * The daemon argv from the operator override, or the binary built for this
 * installation when no override is set.
 */
export function localMachineCommand(
  command: string = processEnvironment()['STEAD_MACHINE_COMMAND'] ??
    daemonBinary(),
): ReadonlyArray<string> {
  return command
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
}

/** The exact environment a local daemon starts with. */
export function localChildEnvironment(
  worker: NodeJS.ProcessEnv = processEnvironment(),
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};

  for (const name of [
    ...COPIED_ENVIRONMENT_NAMES,
    ...MACHINE_CONFIGURATION_NAMES,
    ...MACHINE_TELEMETRY_NAMES,
  ]) {
    const value = worker[name];

    if (value !== undefined) environment[name] = value;
  }

  return { ...environment, ...FIXED_LOCALE };
}

/**
 * Ensures the daemon is running and connects to its Unix socket. A real
 * `net.Socket` avoids Node's http2-over-JS-Duplex assertion on long-lived local
 * Machine connections.
 */
export function createLocalChildTransportFactory(
  options: LocalChildTransportFactoryOptions = {},
): MachineTransportFactory {
  const workerEnvironment = options.env ?? processEnvironment();

  const runCommand =
    options.runCommand ??
    ((command, args, { env }) =>
      execFileSync(command, [...args], { env, encoding: 'utf8' }));

  const connect: LocalMachineSocketConnector =
    options.connect ?? connectNetSocket;

  return {
    open: (request): MachineTransport => {
      const socketPath = discoverLocalSocket(
        request.name,
        localMachineCommand(options.command),
        workerEnvironment,
        runCommand,
      );

      return createLocalSocketTransport(connect(socketPath));
    },
  };
}

function discoverLocalSocket(
  name: string,
  command: ReadonlyArray<string>,
  workerEnvironment: NodeJS.ProcessEnv,
  runCommand: LocalMachineCommandRunner,
): string {
  const program = command[0];

  if (program === undefined)
    throw new MachineUnavailableError(
      name,
      'unreachable',
      false,
      'STEAD_MACHINE_COMMAND names no program to run.',
    );

  let output: string;

  try {
    output = runCommand(
      program,
      [...command.slice(1), 'attach', '--print-socket'],
      { env: localChildEnvironment(workerEnvironment) },
    );
  } catch (error) {
    if (error instanceof Error && 'status' in error && error.status === 78)
      throw new MachineIdentityMismatchError(name);

    throw new MachineUnavailableError(
      name,
      'unreachable',
      false,
      error instanceof Error ? error.message : String(error),
    );
  }

  return requireLocalSocketPath(name, output);
}

function requireLocalSocketPath(name: string, output: string): string {
  const socketPath = machineSocketPath(output);

  if (socketPath === undefined)
    throw new MachineUnavailableError(
      name,
      'unreachable',
      false,
      'The Machine daemon did not return a valid socket path.',
    );

  return socketPath;
}

function createLocalSocketTransport(socket: Socket): MachineTransport {
  let closedByHub = false;
  const { promise: ended, resolve } = Promise.withResolvers<MachineLinkEnd>();

  socket.once('close', () =>
    resolve({
      code: null,
      signal: null,
      diagnostic: '',
      closedByHub,
    }),
  );
  socket.once('error', (error) =>
    resolve({
      code: null,
      signal: null,
      diagnostic: error.message,
      closedByHub,
    }),
  );

  return {
    rpcTransport: connectSocket(socket),
    close: () => {
      closedByHub = true;
      socket.destroy();
    },
    ended,
  };
}
