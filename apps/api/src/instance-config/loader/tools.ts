import {
  ARTIFACT_MAX_BYTES_CEILING,
  ARTIFACT_MAX_BYTES_FLOOR,
  type SteadConfig,
  type RawInstanceConfig,
} from '../stead-config';
import { BUILT_IN_DEFAULTS } from '../stead-config-defaults';
import type {
  RawToolRerankConfig,
  ToolRerankConfig,
} from '../tool-rerank-config';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { isRecord, isString } from '@workspace/runtime-safety';
import {
  type LoaderContext,
  readLeaf,
  requireNonBlankString,
  requireResolvedNumber,
  resolveNumeric,
} from './primitives';
import {
  resolvePermissionModes,
  resolveToolPermissions,
} from './tool-permissions';
import { resolveWebAdaptersConfig } from './web-adapters';

export function resolveToolsConfig(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
  decisionModelIds: ReadonlySet<string>,
): Omit<SteadConfig['tools'], 'allowed'> {
  // `tools.nativeExecutorId` is gone (host-as-machine D3): the host is now a
  // `machines.hosts` entry named by `machines.local`. The schema keeps the
  // property only so this targeted error can name the replacement; a stored
  // executor id equals the Machine name, so the old value is the entry name.
  const removedExecutorId = readLeaf(raw, 'tools', 'nativeExecutorId');

  if (removedExecutorId.present) {
    const value = isString(removedExecutorId.raw) ? removedExecutorId.raw : '';

    throw new InstanceConfigError(
      `tools.nativeExecutorId was removed. Declare this host as a machines.hosts entry named "${value}" and set machines.local to it, so existing bindings keep resolving.`,
    );
  }

  if (readLeaf(raw, 'tools', 'allowed').present) {
    throw new InstanceConfigError(
      'tools.allowed was removed. Every tool is offered unless tools.permissions.<id> is false or has a whole-tool reject, and mcp__<server>__* for each configured server is offered too. Delete tools.allowed; key a Workspace-declared MCP server in tools.permissions to offer it.',
    );
  }

  return {
    permissions: resolveToolPermissions({
      configPath: 'tools.permissions',
      ...readLeaf(raw, 'tools', 'permissions'),
      env,
    }),
    permissionModes: resolvePermissionModes({
      configPath: 'tools.permissionModes',
      ...readLeaf(raw, 'tools', 'permissionModes'),
    }),
    ...resolveToolNumbers(raw, env),
    grep: resolveGrepBounds(raw, env, decisionModelIds),
    artifacts: resolveArtifactBounds(raw, env),
    bash: resolveBashBounds(raw, env),
    jobs: resolveJobBounds(raw, env),
    promptFiles: resolveToolPromptFiles(raw),
    webAdapters: resolveWebAdaptersConfig(raw, { env, credentials }),
  };
}

/**
 * The two numeric `tools.*` settings. `maxStepsPerRun` is opt-in like
 * `runs.timeoutSeconds` — null (absent, explicit null, or an
 * empty-resolving token) means no cap at all; `callTimeoutSeconds` is a
 * required positive integer.
 */
function resolveToolNumbers(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): Pick<SteadConfig['tools'], 'maxStepsPerRun' | 'callTimeoutSeconds'> {
  return {
    maxStepsPerRun: resolveNumeric({
      configPath: 'tools.maxStepsPerRun',
      ...readLeaf(raw, 'tools', 'maxStepsPerRun'),
      builtInDefault: BUILT_IN_DEFAULTS.tools.maxStepsPerRun,
      nullable: true,
      env,
    }),
    callTimeoutSeconds: requireResolvedNumber(
      resolveNumeric({
        configPath: 'tools.callTimeoutSeconds',
        ...readLeaf(raw, 'tools', 'callTimeoutSeconds'),
        builtInDefault: BUILT_IN_DEFAULTS.tools.callTimeoutSeconds,
        nullable: false,
        env,
      }),
      'tools.callTimeoutSeconds',
    ),
  };
}

/**
 * The operator `tools.grep` block (grep-scan-throughput D1): the walk bounds
 * and the tool's own rerank setting. Each bound resolves through the same
 * nullable numeric path as `tools.maxStepsPerRun`, so an absent field, an
 * explicit `null`, and an empty-resolving token all mean "no bound", and zero,
 * a negative number, or a fraction fails startup naming the field. An absent
 * or `null` object bounds nothing and reranks nothing. `rerank.model` must name
 * a `decisionModels[].id`, so the catalogue is resolved first.
 */
function resolveGrepBounds(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  decisionModelIds: ReadonlySet<string>,
): SteadConfig['tools']['grep'] {
  const bounds = raw?.tools?.grep;

  if (!isRecord(bounds)) return BUILT_IN_DEFAULTS.tools.grep;

  const resolve = (
    key: Exclude<keyof SteadConfig['tools']['grep'], 'rerank'>,
  ) =>
    resolveNumeric({
      configPath: `tools.grep.${key}`,
      present: Object.hasOwn(bounds, key),
      raw: bounds[key],
      builtInDefault: BUILT_IN_DEFAULTS.tools.grep[key],
      nullable: true,
      env,
    });

  const rerank = resolveToolRerank(
    bounds.rerank,
    'tools.grep.rerank',
    env,
    decisionModelIds,
  );

  return {
    maxFilesExamined: resolve('maxFilesExamined'),
    maxEntriesListed: resolve('maxEntriesListed'),
    maxBytesRead: resolve('maxBytesRead'),
    maxFileBytes: resolve('maxFileBytes'),
    ...(rerank !== undefined && { rerank }),
  };
}

/**
 * One tool's opt-in rerank block (`webSearch.rerank`, `tools.grep.rerank`).
 * Absent or `null` means no ranking — the tool never asks a decision model.
 * Present, it names a catalogue id through `model`, which interpolates like
 * any string, must resolve nonblank, and must exist, so a typo fails at boot
 * instead of silently ranking with nothing. Diagnostics name the path, never
 * the resolved value.
 */
export function resolveToolRerank(
  rerank: RawToolRerankConfig | null | undefined,
  configPath: string,
  env: NodeJS.ProcessEnv,
  decisionModelIds: ReadonlySet<string>,
): ToolRerankConfig | undefined {
  if (rerank === undefined || rerank === null) return undefined;
  const model = requireNonBlankString(`${configPath}.model`, rerank.model, env);

  if (!decisionModelIds.has(model)) {
    throw new InstanceConfigError(
      `${configPath}.model: does not reference any configured decisionModels[].id or rerankModels[].id`,
    );
  }

  return { model };
}

/**
 * The one byte bound on every artifact part (tool-result-artifacts D13). It is
 * a required positive integer between 128 KiB, so a Machine stream always
 * fits, and 256 MiB, above which a read cannot serve the part back; a value
 * outside that range, a fraction, or an unknown key fails startup naming the
 * path.
 */
function resolveArtifactBounds(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): SteadConfig['tools']['artifacts'] {
  const bounds = raw?.tools?.artifacts;

  if (!isRecord(bounds)) return BUILT_IN_DEFAULTS.tools.artifacts;

  return {
    maxBytes: requireResolvedNumber(
      resolveNumeric({
        configPath: 'tools.artifacts.maxBytes',
        present: Object.hasOwn(bounds, 'maxBytes'),
        raw: bounds.maxBytes,
        builtInDefault: BUILT_IN_DEFAULTS.tools.artifacts.maxBytes,
        nullable: false,
        env,
        min: ARTIFACT_MAX_BYTES_FLOOR,
        max: ARTIFACT_MAX_BYTES_CEILING,
      }),
      'tools.artifacts.maxBytes',
    ),
  };
}

/** Resolve the foreground wait bound; process capacity belongs to the Machine. */
function resolveBashBounds(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): SteadConfig['tools']['bash'] {
  const bounds = raw?.tools?.bash;

  if (!isRecord(bounds)) return BUILT_IN_DEFAULTS.tools.bash;

  // Process capacity is enforced by each Machine daemon, not this instance.

  return {
    backgroundAfterSeconds: requireResolvedNumber(
      resolveNumeric({
        configPath: 'tools.bash.backgroundAfterSeconds',
        present: Object.hasOwn(bounds, 'backgroundAfterSeconds'),
        raw: bounds.backgroundAfterSeconds,
        builtInDefault: BUILT_IN_DEFAULTS.tools.bash.backgroundAfterSeconds,
        nullable: false,
        env,
        max: Number.MAX_SAFE_INTEGER,
      }),
      'tools.bash.backgroundAfterSeconds',
    ),
  };
}

/** About 253 years: `startedAt + maxSeconds` stays a valid JS Date (8.64e15 ms). */
const JOB_MAX_SECONDS_CEILING = 8_000_000_000;

function resolveJobBounds(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): SteadConfig['tools']['jobs'] {
  const bounds = raw?.tools?.jobs;

  if (!isRecord(bounds)) return BUILT_IN_DEFAULTS.tools.jobs;

  return {
    allowUnlimited: bounds.allowUnlimited === true,
    maxSeconds: requireResolvedNumber(
      resolveNumeric({
        configPath: 'tools.jobs.maxSeconds',
        present: Object.hasOwn(bounds, 'maxSeconds'),
        raw: bounds.maxSeconds,
        builtInDefault: BUILT_IN_DEFAULTS.tools.jobs.maxSeconds,
        nullable: false,
        env,
        min: 60,
        max: JOB_MAX_SECONDS_CEILING,
      }),
      'tools.jobs.maxSeconds',
    ),
  };
}

/**
 * Resolve `tools.promptFiles` into an id -> path map. These are literal host
 * paths, deliberately NOT `{env:...}`/`{path:...}` interpolated: the resolved
 * file contents are visible to the chat owner, so the existing system-prompt
 * visible-content path rule applies, and relative paths resolve at worker boot
 * against the active config directory.
 */
function resolveToolPromptFiles(raw: RawInstanceConfig | undefined) {
  const { present, raw: leaf } = readLeaf(raw, 'tools', 'promptFiles');

  if (!present) return {};

  if (!isRecord(leaf)) {
    throw new InstanceConfigError('tools.promptFiles: must be an object');
  }

  // The config schema enforces non-empty tool ids and string/null values; the
  // guard here narrows the untyped record without resolving host paths.
  const files: Record<string, string | null> = {};

  for (const [toolId, value] of Object.entries(leaf)) {
    if (value === null) {
      files[toolId] = null;
      continue;
    }

    if (!isString(value)) {
      throw new InstanceConfigError(
        `tools.promptFiles.${toolId}: must be a file path string or null`,
      );
    }

    files[toolId] = value;
  }

  return files;
}
