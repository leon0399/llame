import { homedir } from 'node:os';
import path from 'node:path';
import { type SteadConfig, type RawInstanceConfig } from '../stead-config';
import type {
  MachineHostConfig,
  MachinesConfig,
  RawMachinesConfig,
} from '../machines-config';
import type { RawSshConfig, SshConfig } from '../ssh-settings';
import { InstanceConfigError } from '@workspace/config-interpolation';
import {
  INTERPOLATION_TOKEN_SYNTAX,
  resolveInterpolatedString,
} from './primitives';

/**
 * The tools that need a Machine backend (host-as-machine D3, H4 A). Every path
 * they take resolves on a Machine before execution, so a process that can
 * admit one must name the Machine that serves an unbound Chat.
 */
const NATIVE_TOOL_IDS = {
  read: true,
  edit: true,
  write: true,
  grep: true,
  bash: true,
  enter_workspace: true,
  exit_workspace: true,
  stop: true,
} satisfies Readonly<Record<string, true>>;

/**
 * The cross-section Machine boot checks of design D3. Each failure names the
 * operator field, because the fix is always a config edit. A bound Chat on a
 * Machine this process cannot reach is NOT a boot failure: another worker can
 * serve it. A non-default `machines.default` divergence between workers is
 * likewise allowed and narrated in the attempt's Workspace snapshot.
 */
export function assertMachineConfiguration(config: SteadConfig): void {
  const machines = config.machines;
  const local = machines?.local;
  const defaultMachine = machines?.default;
  const hosts = machines?.hosts ?? {};

  if (local !== undefined && !Object.hasOwn(hosts, local)) {
    throw new InstanceConfigError(
      `machines.local: "${local}" names no entry in machines.hosts`,
    );
  }

  if (defaultMachine !== undefined && !Object.hasOwn(hosts, defaultMachine)) {
    throw new InstanceConfigError(
      `machines.default: "${defaultMachine}" names no entry in machines.hosts`,
    );
  }

  if (
    defaultMachine !== undefined &&
    defaultMachine !== local &&
    hosts[defaultMachine]?.destination === undefined
  ) {
    throw new InstanceConfigError(
      `machines.default: "${defaultMachine}" is not this process's machines.local and its entry has no destination, so this process cannot reach it`,
    );
  }

  if (defaultMachine !== undefined) return;

  const nativeTool = config.tools.allowed.find((id) =>
    Object.hasOwn(NATIVE_TOOL_IDS, id),
  );

  if (nativeTool !== undefined) {
    throw new InstanceConfigError(
      `machines.default: required because tools.allowed lists the native tool "${nativeTool}"; it names the Machine that serves an unbound Chat`,
    );
  }
}

// ---- Remote Machines (remote-machines D12) ----------------------------

/** A Machine name: the user-facing name in `machine://<name>/...` locators. */
const MACHINE_NAME_PATTERN = /^[a-z0-9-]{1,63}$/;

/**
 * An SSH destination: a host alias, or `[user@]host[:port]`. Excludes a
 * leading `-` (checked separately for a message that names the option shape),
 * whitespace, `%` (ssh's own percent-expansion), and every shell
 * metacharacter — the destination reaches an `ssh` argv, never a shell. An
 * optional user before a single `@`, a host, and an optional numeric port.
 */
const MACHINE_DESTINATION_PATTERN =
  /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+(?::[0-9]{1,5})?$/;

/**
 * The optional remote sections: `machines` (remote-machines D12) and `ssh`
 * (ssh-locator D1). Each is absent — so its locator stays an unknown scheme
 * and nothing can start a process — unless the operator wrote it. Host keys
 * are always checked strictly, against the section's `knownHostsFile` or the
 * worker user's `~/.ssh/known_hosts`.
 */
export function resolveRemoteSections(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
): Pick<SteadConfig, 'machines' | 'ssh'> {
  const configDirectory = path.dirname(configPath);
  const machines = raw?.machines;
  const ssh = raw?.ssh;

  return {
    ...(machines !== undefined && {
      machines: resolveMachinesConfig(machines, env, configDirectory),
    }),
    ...(ssh !== undefined && {
      ssh: {
        ...resolveSshFiles(ssh, 'ssh', configDirectory),
        ...(ssh.identityAgent !== undefined && {
          identityAgent: resolveIdentityAgent(
            ssh.identityAgent,
            configDirectory,
          ),
        }),
      },
    }),
  };
}

/**
 * `machines` (host-as-machine D3): the hosts map, this process's own entry,
 * and the Machine an unbound Chat uses. `ssh` is resolved only when something
 * can use it — an entry declares a `destination`, or the operator wrote the
 * block — so a section that only names this process's Machine carries no
 * unused SSH settings.
 */
function resolveMachinesConfig(
  machines: RawMachinesConfig,
  env: NodeJS.ProcessEnv,
  configDirectory: string,
): MachinesConfig {
  const hosts = resolveMachineHosts(machines.hosts);
  const local = resolveMachineName(machines.local, 'machines.local', env);

  const defaultMachine = resolveMachineName(
    machines.default,
    'machines.default',
    env,
  );

  const needsSsh =
    machines.ssh !== undefined ||
    Object.values(hosts).some((host) => host.destination !== undefined);

  return {
    ...(needsSsh && {
      ssh: resolveSshFiles(machines.ssh, 'machines.ssh', configDirectory),
    }),
    ...(local !== undefined && { local }),
    ...(defaultMachine !== undefined && { default: defaultMachine }),
    hosts,
  };
}

/**
 * The whole-value token `machines.local` / `machines.default` accept: only
 * `{env:...}` (design D3). A `{path:...}` token is refused here rather than
 * read at boot, because this field names a Machine, never a secret.
 */
const MACHINE_NAME_ENV_TOKEN_PATTERN = /^\{env:[A-Za-z0-9_]+(?::-[^}]*)?\}$/u;

/**
 * `machines.local` / `machines.default`: a Machine name, or one whole-value
 * `{env:...}` token resolved like `webAdapters.github.token`. The resolved value is
 * trimmed and then held to the same name grammar as a `hosts` key, so a token
 * cannot introduce a name the operator could not write directly. A resolved
 * value never reaches the error: it may be a secret (`{env:}` pointed at the
 * wrong variable), so a token's grammar failure names the field only, and a
 * literal is echoed because the operator wrote it in the file.
 */
function resolveMachineName(
  value: string | undefined,
  configPath: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (value === undefined) return undefined;

  const fromToken = MACHINE_NAME_ENV_TOKEN_PATTERN.test(value);

  const resolved = (
    fromToken ? resolveInterpolatedString(value, configPath, env) : value
  ).trim();

  if (resolved === '') {
    throw new InstanceConfigError(
      fromToken
        ? `${configPath}: must resolve to a nonblank Machine name`
        : `${configPath}: must be a nonblank Machine name`,
    );
  }

  // A grammar miss names the field only when the value came from a token.
  if (!MACHINE_NAME_PATTERN.test(resolved)) {
    throw new InstanceConfigError(
      fromToken
        ? `${configPath}: must resolve to a Machine name matching [a-z0-9-]{1,63}`
        : `${configPath}: "${resolved}" must be a Machine name matching [a-z0-9-]{1,63}`,
    );
  }

  return resolved;
}

/** The three SSH file settings shared by `machines.ssh` and `ssh`. */
function resolveSshFiles(
  ssh: RawSshConfig | undefined,
  configPath: string,
  configDirectory: string,
): SshConfig {
  const {
    knownHostsFile = '~/.ssh/known_hosts',
    identityFile,
    configFile,
  } = ssh ?? {};

  return {
    knownHostsFile: resolveSshPath(
      knownHostsFile,
      `${configPath}.knownHostsFile`,
      configDirectory,
    ),
    ...(identityFile !== undefined && {
      identityFile: resolveSshPath(
        identityFile,
        `${configPath}.identityFile`,
        configDirectory,
      ),
    }),
    ...(configFile !== undefined && {
      configFile: resolveSshPath(
        configFile,
        `${configPath}.configFile`,
        configDirectory,
      ),
    }),
  };
}

/**
 * `ssh.identityAgent`: OpenSSH's own `SSH_AUTH_SOCK` keyword, kept as written so
 * ssh reads the socket from the worker's environment, or a literal socket path
 * resolved like the other `ssh` files.
 */
function resolveIdentityAgent(value: string, configDirectory: string): string {
  return value === 'SSH_AUTH_SOCK'
    ? value
    : resolveSshPath(value, 'ssh.identityAgent', configDirectory);
}

/**
 * `machines.hosts`: name → optional destination. The published schema already
 * fixes the entry shape (an object, `destination` optional); the name grammar
 * and the destination's own rules are checked here, at startup, so the failure
 * names the operator's exact key. An entry without a destination is this
 * process's own Machine, held in process when `machines.local` names it.
 */
function resolveMachineHosts(
  hosts: Record<string, MachineHostConfig> | undefined,
) {
  const resolved: Record<string, MachineHostConfig> = {};

  for (const [name, host] of Object.entries(hosts ?? {})) {
    if (!MACHINE_NAME_PATTERN.test(name)) {
      throw new InstanceConfigError(
        `machines.hosts.${name}: machine names must match [a-z0-9-]{1,63}`,
      );
    }

    const destination = host.destination;

    resolved[name] =
      destination === undefined
        ? {}
        : { destination: resolveMachineDestination(name, destination) };
  }

  return resolved;
}

function resolveMachineDestination(name: string, destination: string): string {
  const configPath = `machines.hosts.${name}.destination`;

  if (INTERPOLATION_TOKEN_SYNTAX.test(destination)) {
    throw new InstanceConfigError(
      `${configPath}: must not contain interpolation`,
    );
  }

  if (destination.startsWith('-')) {
    throw new InstanceConfigError(`${configPath}: must not begin with "-"`);
  }

  if (!MACHINE_DESTINATION_PATTERN.test(destination)) {
    throw new InstanceConfigError(
      `${configPath}: must be an ssh host alias or [user@]host[:port]`,
    );
  }

  return destination;
}

/**
 * An `ssh` file path, shared by `ssh` and `machines.ssh`. Like the
 * `tools.promptFiles` and `skills.directories` paths these are literal host
 * paths on the hub box: any token syntax is rejected before resolution, so a
 * `{env:...}`/`{path:...}` token cannot smuggle a different file in, and `~/`
 * expands only because the operator wrote it. The loader never probes the
 * filesystem — an unmounted pinned file is the session manager's connect-time
 * failure, not a boot error.
 */
function resolveSshPath(
  value: string,
  configPath: string,
  configDirectory: string,
): string {
  if (INTERPOLATION_TOKEN_SYNTAX.test(value)) {
    throw new InstanceConfigError(
      `${configPath}: file paths are literal and do not support interpolation`,
    );
  }

  if (value.includes('\0')) {
    throw new InstanceConfigError(
      `${configPath}: must not contain a NUL character`,
    );
  }

  const expanded = value.startsWith('~/')
    ? path.join(homedir(), value.slice(2))
    : value;

  return path.resolve(configDirectory, expanded);
}
