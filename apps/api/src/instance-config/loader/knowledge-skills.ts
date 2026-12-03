import { homedir } from 'node:os';
import path from 'node:path';
import {
  type KnowledgeConfig,
  type SkillsConfig,
  type RawInstanceConfig,
} from '../stead-config';
import { BUILT_IN_DEFAULTS } from '../stead-config-defaults';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { isString } from '@workspace/runtime-safety';
import {
  INTERPOLATION_TOKEN_SYNTAX,
  resolveInterpolatedString,
} from './primitives';

export function resolveKnowledge(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): KnowledgeConfig {
  const root = raw?.knowledge?.root;

  if (root === undefined) {
    return BUILT_IN_DEFAULTS.knowledge;
  }

  if (!isString(root)) {
    throw new InstanceConfigError('knowledge.root: must be a string');
  }

  const resolved = resolveInterpolatedString(
    root,
    'knowledge.root',
    env,
  ).trim();

  if (!path.isAbsolute(resolved)) {
    throw new InstanceConfigError(
      'knowledge.root: must resolve to an absolute path',
    );
  }

  return { root: resolved };
}

/**
 * Resolve the ordered operator skill sources (system-provided-skills D1).
 *
 * These entries are intentionally public, literal filesystem paths: no
 * `{env:...}`/`{path:...}` interpolation is applied, and any token syntax is
 * rejected before resolution so a secret-bearing token cannot be smuggled in.
 * Relative entries resolve against the configuration file's directory; a
 * leading `~/` expands against the operator process home only because the
 * operator explicitly wrote it. No other home or repository scanning occurs.
 */
export function resolveSkillsConfig(
  raw: RawInstanceConfig | undefined,
  configPath: string,
): SkillsConfig {
  const directories = raw?.skills?.directories;

  if (directories === undefined) {
    return BUILT_IN_DEFAULTS.skills;
  }

  if (!Array.isArray(directories)) {
    throw new InstanceConfigError(
      'skills.directories: must be an array of directory paths',
    );
  }

  const configDirectory = path.dirname(configPath);

  return {
    directories: directories.map((entry, index) =>
      resolveSkillDirectory(entry, index, configDirectory),
    ),
  };
}

function resolveSkillDirectory(
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- raw JSONC array element: the closed schema constrains each entry to a non-empty string, and this function re-checks that with `isString` before any use.
  entry: unknown,
  index: number,
  configDirectory: string,
): string {
  const configPath = `skills.directories[${index}]`;

  if (!isString(entry) || entry.length === 0) {
    throw new InstanceConfigError(
      `${configPath}: must be a non-empty directory path`,
    );
  }

  if (INTERPOLATION_TOKEN_SYNTAX.test(entry)) {
    throw new InstanceConfigError(
      `${configPath}: skill source directories are literal paths and do not support interpolation`,
    );
  }

  if (entry.includes('\0')) {
    throw new InstanceConfigError(
      `${configPath}: must not contain a NUL character`,
    );
  }

  const expanded = entry.startsWith('~/')
    ? path.join(homedir(), entry.slice(2))
    : entry;

  return path.resolve(configDirectory, expanded);
}
