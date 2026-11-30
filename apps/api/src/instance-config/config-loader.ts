import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  getNodeValue,
  parseTree as parseJsoncTree,
  printParseErrorCode,
  type ParseError,
  visit,
} from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import { parse as parseToml } from 'smol-toml';

import {
  ARTIFACT_MAX_BYTES_CEILING,
  ARTIFACT_MAX_BYTES_FLOOR,
  DEFAULT_EMBEDDING_BATCH_SIZE,
  type EmbeddingModelCatalogEntry,
  type LlameConfig,
  type KnowledgeConfig,
  type SkillsConfig,
  type McpRemoteServerConfig,
  type McpServerConfig,
  type McpStdioServerConfig,
  type AnthropicMessagesProviderConfig,
  type OpenAICodexProviderConfig,
  type OpenAICompletionsProviderConfig,
  type OpenAIResponsesProviderConfig,
  type OpenCodeGoProviderConfig,
  type ProviderConfig,
  type SystemOneProviderConfig,
  type RawProviderEntry,
  type RawInstanceConfig,
  type RawMcpServerEntry,
  type RawModelEntry,
  type RawWebAdapterEntry,
  type WebAdapterConfig,
} from './llame-config';
import { BUILT_IN_DEFAULTS } from './llame-config-defaults';
import type {
  ModelRoleCandidate,
  ModelRoleConfig,
  RawModelRoleCandidate,
  RawFailoverMatrix,
  RawFailoverCell,
  FailoverMatrix,
  FailoverCell,
  FailoverOrigin,
  FailureGroup,
} from './model-roles-config';
import { resolveModelWire } from './provider-routing';
import type { VendorProviderConfig } from './provider-routing';
import { collectCredentialReferences } from './credential-references';
import {
  DEFAULT_DECISION_LIMITS,
  type DecisionModelConfig,
  type DecisionModelLimits,
  type RawDecisionModelLimits,
} from './decision-catalog';
import type {
  RawWebSearchConfig,
  RawWebSearchEngineEntry,
  WebSearchConfig,
  WebSearchEngineConfig,
} from './web-search-config';
import { WEB_SEARCH_FETCH_LIMIT_DEFAULT } from './web-search-config';
import type {
  MachineHostConfig,
  MachinesConfig,
  RawMachinesConfig,
} from './machines-config';
import {
  COHERE_DEFAULT_BASE_URL,
  type CohereRerankProviderConfig,
  type RerankModelConfig,
} from './rerank-config';
import type { RawSshConfig, SshConfig } from './ssh-settings';
import type {
  RawToolRerankConfig,
  ToolRerankConfig,
} from './tool-rerank-config';
import type {
  HeaderPart,
  RequestHeaderTemplates,
} from '../models/request-headers';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { getConfigValidator } from './schema';
import {
  InterpolationError,
  interpolateStringWithSubstitutions,
  WHOLE_VALUE_TOKEN_PATTERN,
  type InterpolationResult,
} from '@workspace/config-interpolation';
import {
  ConfiguredCredentialCollector,
  recordConfiguredCredentials,
} from './configured-credentials';
import { createModelPromptLoader } from './prompt-loader';
import { compileRegexMatcher } from '../tools/permissions/matcher';
import { parseRewriteTarget } from '../tools/web-read/adapters/rewrite-target';
import { RUN_EXECUTION_CEILING_SECONDS } from '../runs/run-queues';
import { getRegisteredToolIds } from '../tools/registry';
import {
  type PermissionClause,
  type PermissionGroup,
  type PermissionMatcher,
  type ToolPermissionMap,
} from '../tools/permissions/types';
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  type PermissionMode,
} from '../tools/permissions/permission-mode';
import { createMcpToolId, parseMcpToolId } from '@workspace/mcp-workspace';
import {
  resolveBillingMode,
  type EffortLevel,
  type ModelReasoning,
  type SystemModelCatalogEntry,
} from '../models/model-catalog';
import {
  ROLE_NAME_PATTERN,
  ROLE_SIGN,
  parseModelSelector,
} from '../models/model-selector';
import {
  type ProviderOptionRecord,
  isProviderOptionRecord,
} from '../models/provider-options';
import {
  credentialHeaderValues,
  isNumber,
  isRecord,
  isString,
  type UnknownRecord,
} from '@workspace/runtime-safety';

import {
  CredentialKeyError,
  parseCredentialKeys,
} from '../credential-store/credential-keys';

const DEFAULT_CONFIG_FILENAME = 'llame.config.jsonc';
const CONFIG_EXTENSIONS = ['.jsonc', '.json', '.yaml', '.yml', '.toml'];

/**
 * What a resolver needs from the load: the environment the loader was given,
 * and the credential set it collects as it resolves. Bundling them keeps each
 * resolver's arity at its pre-credential-set value.
 */
type LoaderContext = {
  readonly env: NodeJS.ProcessEnv;
  readonly credentials: ConfiguredCredentialCollector;
};

/** The single `llame.config.<ext>` in the API runtime cwd, for any supported
 *  extension; `llame.config.jsonc` when none exists. More than one is
 *  ambiguous and fails. `LLAME_CONFIG_PATH` overrides (D1). */
export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  baseDir = process.cwd(),
): string {
  const override = env.LLAME_CONFIG_PATH?.trim();

  if (override && override.length > 0) return path.resolve(baseDir, override);

  const found = CONFIG_EXTENSIONS.flatMap((ext) => {
    const candidate = path.resolve(baseDir, `llame.config${ext}`);

    return existsSync(candidate) ? [candidate] : [];
  });

  if (found.length > 1) {
    throw new InstanceConfigError(
      `Found multiple config files: ${found.join(', ')}; keep one or set LLAME_CONFIG_PATH.`,
    );
  }

  return found[0] ?? path.resolve(baseDir, DEFAULT_CONFIG_FILENAME);
}

/** `defaults.selector`/`defaults.titleGenerationSelector`, cross-checked
 *  against the already-resolved model catalog and model roles. */
function resolveDefaults(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  modelIds: ReadonlySet<string>,
  roleNames: ReadonlySet<string>,
): LlameConfig['defaults'] {
  const selector = resolveNullableString({
    configPath: 'defaults.selector',
    ...readLeaf(raw, 'defaults', 'selector'),
    env,
  });

  const titleGenerationSelector = resolveNullableString({
    configPath: 'defaults.titleGenerationSelector',
    ...readLeaf(raw, 'defaults', 'titleGenerationSelector'),
    env,
  });

  assertSelectorReferencesCatalog(
    'defaults.selector',
    selector,
    modelIds,
    roleNames,
  );
  assertSelectorReferencesCatalog(
    'defaults.titleGenerationSelector',
    titleGenerationSelector,
    modelIds,
    roleNames,
  );

  return { selector, titleGenerationSelector };
}

function resolveRunsConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): LlameConfig['runs'] {
  return {
    maxOutputTokens: resolveNumeric({
      configPath: 'runs.maxOutputTokens',
      ...readLeaf(raw, 'runs', 'maxOutputTokens'),
      builtInDefault: BUILT_IN_DEFAULTS.runs.maxOutputTokens,
      nullable: true,
      env,
    }),
    quotaWaitMaxSeconds: requireResolvedNumber(
      resolveNumeric({
        configPath: 'runs.quotaWaitMaxSeconds',
        ...readLeaf(raw, 'runs', 'quotaWaitMaxSeconds'),
        builtInDefault: BUILT_IN_DEFAULTS.runs.quotaWaitMaxSeconds,
        nullable: false,
        env,
      }),
      'runs.quotaWaitMaxSeconds',
    ),
    // nullable:false guarantees a number, never null — see resolveNumeric.
    heartbeatSeconds: requireResolvedNumber(
      resolveNumeric({
        configPath: 'runs.heartbeatSeconds',
        ...readLeaf(raw, 'runs', 'heartbeatSeconds'),
        builtInDefault: BUILT_IN_DEFAULTS.runs.heartbeatSeconds,
        nullable: false,
        // pg-boss's hard floor for a queue heartbeat window; an {env:...}
        // token resolving below this would otherwise crash boot with a raw
        // pg-boss assertion instead of a clear config error.
        min: 10,
        env,
      }),
      'runs.heartbeatSeconds',
    ),
    // Opt-in: null (absent, explicit null, or an empty-resolving token) is
    // "no wall-clock budget".
    timeoutSeconds: resolveRunBudget(raw, env),
  };
}

function resolveHttpConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): LlameConfig['http'] {
  return {
    trustProxy: resolveNullableString({
      configPath: 'http.trustProxy',
      ...readLeaf(raw, 'http', 'trustProxy'),
      env,
    }),
  };
}

function resolveDbConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): LlameConfig['db'] {
  return {
    poolSize: requireResolvedNumber(
      resolveNumeric({
        configPath: 'db.poolSize',
        ...readLeaf(raw, 'db', 'poolSize'),
        builtInDefault: BUILT_IN_DEFAULTS.db.poolSize,
        nullable: false,
        env,
      }),
      'db.poolSize',
    ),
  };
}

function resolveToolsConfig(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
  decisionModelIds: ReadonlySet<string>,
): LlameConfig['tools'] {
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

  return {
    allowed: resolveToolAllowlist({
      configPath: 'tools.allowed',
      ...readLeaf(raw, 'tools', 'allowed'),
    }),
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
): Pick<LlameConfig['tools'], 'maxStepsPerRun' | 'callTimeoutSeconds'> {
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
): LlameConfig['tools']['grep'] {
  const bounds = raw?.tools?.grep;

  if (!isRecord(bounds)) return BUILT_IN_DEFAULTS.tools.grep;

  const resolve = (
    key: Exclude<keyof LlameConfig['tools']['grep'], 'rerank'>,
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
function resolveToolRerank(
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
): LlameConfig['tools']['artifacts'] {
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
): LlameConfig['tools']['bash'] {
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
): LlameConfig['tools']['jobs'] {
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

function resolveWebAdaptersConfig(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
): ReadonlyArray<WebAdapterConfig> {
  const value = raw?.tools?.webAdapters;

  if (value === undefined) return BUILT_IN_DEFAULTS.tools.webAdapters;

  const resolved = new Array<WebAdapterConfig>();
  const seenIds = new Set<string>();

  for (const entry of value) {
    resolved.push(resolveWebAdapterEntry(entry, seenIds, { env, credentials }));
  }

  return resolved;
}

function resolveWebAdapterEntry(
  value: RawWebAdapterEntry,
  seenIds: Set<string>,
  { env, credentials }: LoaderContext,
): WebAdapterConfig {
  const { id } = value;
  const entryPath = `tools.webAdapters[${id}]`;
  assertAdapterFieldLiteral(id, `${entryPath}.id`);

  if (seenIds.has(id)) {
    throw new InstanceConfigError(`${entryPath}.id: duplicate adapter id`);
  }

  seenIds.add(id);

  switch (value.use) {
    case 'github': {
      const token = resolveGithubToken(value.token, `${entryPath}.token`, {
        env,
        credentials,
      });

      return token === undefined
        ? { id, use: 'github' }
        : { id, use: 'github', token };
    }

    case 'discourse':
      return {
        id,
        use: 'discourse',
        hosts: resolveWebAdapterHosts(value.hosts, entryPath),
      };
    case 'rewrite':
      return resolveRewriteEntry(value, id, entryPath);
    default:
      // Every other native adapter takes no field beyond its id.
      return { id, use: value.use };
  }
}

function resolveRewriteEntry(
  value: Extract<RawWebAdapterEntry, { use: 'rewrite' }>,
  id: string,
  entryPath: string,
): WebAdapterConfig {
  const hosts = resolveWebAdapterHosts(value.hosts, entryPath);

  const pathPattern = resolveWebAdapterPathPattern(
    value.pathPattern,
    `${entryPath}.pathPattern`,
  );

  const target = resolveWebAdapterTarget(value.target, `${entryPath}.target`);

  if (pathPattern === undefined) {
    return { id, use: 'rewrite', hosts, target };
  }

  return { id, use: 'rewrite', hosts, pathPattern, target };
}

function resolveGithubToken(
  token: string | undefined,
  configPath: string,
  { env, credentials }: LoaderContext,
): string | undefined {
  if (token === undefined) return undefined;

  if (!WHOLE_VALUE_TOKEN_PATTERN.test(token)) {
    throw new InstanceConfigError(
      `${configPath}: must be a whole-value {env:}/{path:} token`,
    );
  }

  const result = resolveInterpolatedWithSubstitutions(token, configPath, env);
  const resolved = result.value.trim();

  if (resolved === '') {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  credentials.addSecret(result);

  return resolved;
}

function assertAdapterFieldLiteral(value: string, configPath: string): void {
  if (INTERPOLATION_TOKEN_SYNTAX.test(value)) {
    throw new InstanceConfigError(
      `${configPath}: interpolation syntax is not allowed`,
    );
  }
}

function resolveWebAdapterHosts(
  value: Array<string>,
  entryPath: string,
): Array<string> {
  for (const [index, host] of value.entries()) {
    const hostPath = `${entryPath}.hosts[${index}]`;
    assertAdapterFieldLiteral(host, hostPath);
    let canonicalHost = '';

    try {
      canonicalHost = new URL(`https://${host}`).hostname;
    } catch {
      // The shared error below names the operator field without echoing parser details.
    }

    if (host.endsWith('.') || canonicalHost !== host) {
      throw new InstanceConfigError(
        `${hostPath}: must be a canonical lowercase hostname without a port`,
      );
    }
  }

  return value;
}

function resolveWebAdapterPathPattern(
  value: string | undefined,
  configPath: string,
): string | undefined {
  if (value === undefined) return undefined;
  assertAdapterFieldLiteral(value, configPath);

  try {
    compileRegexMatcher(value, configPath);
  } catch (error) {
    throw new InstanceConfigError(
      error instanceof Error ? error.message : String(error),
    );
  }

  return value;
}

function resolveWebAdapterTarget(value: string, configPath: string): string {
  assertAdapterFieldLiteral(value, configPath);
  const parsedTarget = parseRewriteTarget(value);

  if ('error' in parsedTarget) {
    throw new InstanceConfigError(`${configPath}: ${parsedTarget.error}`);
  }

  return value;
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

/**
 * Read the config document and run the closed published schema over it, or
 * report no document when the operator configured none.
 */
function readValidatedConfig(env: NodeJS.ProcessEnv) {
  const configPath = resolveConfigPath(env);
  const raw = readRawConfig(configPath);

  if (raw !== undefined) assertValidRaw(raw, configPath);

  return { configPath, raw };
}

/** Load, validate, interpolate, and apply file > built-in-default precedence (the environment reaches config only via {env:...} tokens in the file). Throws InstanceConfigError on any failure — the only correct response is to abort boot (D6). */
export function loadInstanceConfig(
  env: NodeJS.ProcessEnv = process.env,
): LlameConfig {
  const { configPath, raw } = readValidatedConfig(env);

  const credentials = new ConfiguredCredentialCollector(env);

  const config = buildInstanceConfig(raw, env, configPath, credentials);

  assertMachineConfiguration(config);

  recordConfiguredCredentials(config, credentials.snapshot());

  return config;
}

function resolveCredentialStore(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  credentials: ConfiguredCredentialCollector,
): LlameConfig['credentialStore'] {
  const keys = resolveCredentialKeys(raw, env, credentials);

  try {
    parseCredentialKeys(keys);
  } catch (error) {
    if (!(error instanceof CredentialKeyError)) throw error;
    throw credentialKeyConfigError(error);
  }

  return { keys };
}

function resolveCredentialKeys(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  credentials: ConfiguredCredentialCollector,
): Array<string> {
  const rawKeys = raw?.credentialStore?.keys;
  const resolvedKeys: Array<string> = [];

  if (rawKeys === undefined) return resolvedKeys;

  if (!Array.isArray(rawKeys)) {
    throw new InstanceConfigError(
      'credentialStore.keys: must be an array of strings',
    );
  }

  for (const [index, key] of rawKeys.entries()) {
    const configPath = `credentialStore.keys[${index}]`;

    if (!isString(key)) {
      throw new InstanceConfigError(`${configPath}: must be a string`);
    }

    resolvedKeys.push(
      requireNonBlankString(configPath, key, env, credentials.onSecret),
    );
  }

  return resolvedKeys;
}

function credentialKeyConfigError(
  error: CredentialKeyError,
): InstanceConfigError {
  return new InstanceConfigError(
    `credentialStore.keys[${error.index}]: ${error.message}`,
  );
}

/**
 * Build the one `LlameConfig` boot publishes from the validated document.
 * Construction has no side effect: `loadInstanceConfig` applies the boot-time
 * machine assertion and credential bookkeeping after it returns.
 */
type ResolvedSearchSettings = Pick<
  LlameConfig,
  'embeddingModels' | 'rerankModels' | 'search' | 'webSearch' | 'tools'
>;

type InstanceSearchSettingsInput = {
  readonly env: NodeJS.ProcessEnv;
  readonly credentials: ConfiguredCredentialCollector;
  readonly providersById: ReadonlyMap<string, ProviderConfig>;
  readonly models: ReadonlyArray<SystemModelCatalogEntry>;
  readonly decisionModels: ReadonlyArray<DecisionModelConfig> | undefined;
};

function resolveInstanceSearchSettings(
  raw: RawInstanceConfig | undefined,
  input: InstanceSearchSettingsInput,
): ResolvedSearchSettings {
  return resolveSearchSettings(
    raw,
    { env: input.env, credentials: input.credentials },
    input.providersById,
    input.models,
    input.decisionModels,
  );
}

function resolveInstanceDefaults(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  models: LlameConfig['models'],
  modelRoles: ReadonlyArray<ModelRoleConfig>,
) {
  return resolveDefaults(
    raw,
    env,
    new Set(models.map((model) => model.id)),
    new Set(modelRoles.map((role) => role.name)),
  );
}

function buildInstanceConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
  credentials: ConfiguredCredentialCollector,
): LlameConfig {
  const { providers, providersById, models, modelRoles } =
    resolveCatalogAndRoles(raw, env, configPath, credentials);

  const credentialReferences = collectCredentialReferences(providers);

  const mcpServers = resolveMcpServers(raw, { env, credentials });
  // The catalogue resolves first: `tools.grep.rerank` and `webSearch.rerank`
  // name a catalogue id, and that reference is checked while resolving them.
  const decisionModels = resolveDecisionModels(raw, env, providersById);

  const { embeddingModels, rerankModels, search, webSearch, tools } =
    resolveInstanceSearchSettings(raw, {
      env,
      credentials,
      providersById,
      models,
      decisionModels,
    });

  return {
    defaults: resolveInstanceDefaults(raw, env, models, modelRoles),
    ...resolveOperationalSections(raw, env, configPath),
    tools,
    mcpServers,
    providers,
    models,
    modelRoles,
    failover: resolveFailoverMatrix(raw?.failover, 'failover', env),
    embeddingModels,
    ...(decisionModels !== undefined && { decisionModels }),
    ...(rerankModels !== undefined && { rerankModels }),
    credentialReferences,
    credentialStore: resolveCredentialStore(raw, env, credentials),
    search,
    ...(webSearch !== undefined && { webSearch }),
  };
}

/**
 * Resolve the provider catalogue and then the `modelRoles` that reference it:
 * a role names a `models[].id`, so roles resolve after the catalog and are
 * checked against the resolved entries (effort against declared levels).
 */
function resolveCatalogAndRoles(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
  credentials: ConfiguredCredentialCollector,
) {
  const { providers, providersById, models } = resolveProviderCatalog(
    raw,
    { env, credentials },
    configPath,
  );

  const modelRoles = resolveModelRoles(
    raw,
    env,
    new Map(models.map((model) => [model.id, model] as const)),
  );

  return { providers, providersById, models, modelRoles };
}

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
function assertMachineConfiguration(config: LlameConfig): void {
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

/** The sections that name no credential: runs, http, db, knowledge, skills, remote hosts, workers. */
function resolveOperationalSections(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
) {
  return {
    runs: resolveRunsConfig(raw, env),
    http: resolveHttpConfig(raw, env),
    db: resolveDbConfig(raw, env),
    knowledge: resolveKnowledge(raw, env),
    skills: resolveSkillsConfig(raw, configPath),
    ...resolveRemoteSections(raw, env, configPath),
    workers: resolveWorkerProfiles(raw),
  };
}

/** The providers, their lookup, and the model catalog that references them. */
function resolveProviderCatalog(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
  configPath: string,
) {
  const providers = resolveProviders(raw, { env, credentials });

  const providersById = new Map(
    providers.map((provider) => [provider.id, provider]),
  );

  const promptLoader = createModelPromptLoader({ configPath });
  const models = resolveModels(raw, env, providersById, promptLoader);
  promptLoader.validateProjectDefault();

  return { providers, providersById, models };
}

function resolveSearchSettings(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
  providersById: ReadonlyMap<string, ProviderConfig>,
  models: ReadonlyArray<SystemModelCatalogEntry>,
  decisionModels: ReadonlyArray<DecisionModelConfig> | undefined,
): ResolvedSearchSettings {
  const rerankModels = resolveRerankModels(
    raw,
    env,
    providersById,
    decisionModels,
  );

  // A tool's `rerank.model` names an id of either rank catalogue.
  const decisionModelIds = new Set(
    [...(decisionModels ?? []), ...(rerankModels ?? [])].map(
      (entry) => entry.id,
    ),
  );

  const tools = resolveToolsConfig(raw, { env, credentials }, decisionModelIds);
  const embeddingModels = resolveEmbeddingModels(raw, env, providersById);
  const embeddingModelIds = new Set(embeddingModels.map((m) => m.id));
  const search = resolveSearchConfig(raw, env, embeddingModelIds);

  const webSearch = resolveWebSearch(
    raw,
    { env, credentials },
    tools.allowed,
    models,
    decisionModelIds,
  );

  return { embeddingModels, rerankModels, search, webSearch, tools };
}

/**
 * Resolve the optional `decisionModels[]` catalogue. It is a CATALOGUE only —
 * each entry names a decision model, and a tool's own rerank block references
 * one by id. `id`, `provider`, and `model` interpolate like other fields. The
 * cross-array references the JSON Schema cannot express are checked here: ids
 * are unique, and every provider must exist and resolve a decision wire.
 * Diagnostics use array-index paths and never print a resolved value. Absent
 * means no decision model exists.
 */
function resolveDecisionModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
): ReadonlyArray<DecisionModelConfig> | undefined {
  const entries = raw?.decisionModels;

  if (entries === undefined) return undefined;

  const indexById = new Map<string, number>();

  return entries.map((entry, index) => {
    const base = `decisionModels[${index}]`;
    const id = requireNonBlankString(`${base}.id`, entry.id, env);
    const firstIndex = indexById.get(id);

    if (firstIndex !== undefined) {
      throw new InstanceConfigError(
        `decisionModels[${firstIndex}].id and ${base}.id: duplicate decision model id`,
      );
    }

    indexById.set(id, index);

    return {
      ...resolveRankModel(
        entry,
        { id, base },
        { kind: 'decision', env, providersById },
      ),
      limits: resolveDecisionLimits(entry.limits, `${base}.limits`, env),
    };
  });
}

/**
 * Apply the decision-model limit defaults. A per-question limit declared
 * above the per-request default raises that default, so a declared window is
 * never capped by a value the operator did not write; both declared with the
 * per-question limit above the per-request one is a contradiction.
 */
function resolveDecisionLimits(
  raw: RawDecisionModelLimits | undefined,
  base: string,
  env: NodeJS.ProcessEnv,
): DecisionModelLimits {
  const field = (name: keyof RawDecisionModelLimits) =>
    resolveOptionalPositiveInteger(`${base}.${name}`, raw?.[name], env);

  const perQuestion = field('perQuestionContextTokens');
  const perRequest = field('perRequestContextTokens');

  if (
    perQuestion !== undefined &&
    perRequest !== undefined &&
    perQuestion > perRequest
  ) {
    throw new InstanceConfigError(
      `${base}: perQuestionContextTokens must not exceed perRequestContextTokens`,
    );
  }

  const perQuestionContextTokens =
    perQuestion ?? DEFAULT_DECISION_LIMITS.perQuestionContextTokens;

  return {
    perQuestionContextTokens,
    perRequestContextTokens:
      perRequest ??
      Math.max(
        DEFAULT_DECISION_LIMITS.perRequestContextTokens,
        perQuestionContextTokens,
      ),
    maxQuestionsPerRequest: field('maxQuestionsPerRequest') ?? null,
    maxConcurrentRequests:
      field('maxConcurrentRequests') ??
      DEFAULT_DECISION_LIMITS.maxConcurrentRequests,
  };
}

/** One catalogue entry: its provider exists, resolves a wire of the catalogue's kind, and its model is nonblank. */
function resolveRankModel(
  entry: RerankModelConfig,
  position: { readonly id: string; readonly base: string },
  catalogue: {
    readonly kind: 'decision' | 'rerank';
    readonly env: NodeJS.ProcessEnv;
    readonly providersById: ReadonlyMap<string, ProviderConfig>;
  },
): RerankModelConfig {
  const { id, base } = position;
  const { kind, env, providersById } = catalogue;

  const providerId = requireNonBlankString(
    `${base}.provider`,
    entry.provider,
    env,
  );

  const provider = providersById.get(providerId);

  if (provider === undefined) {
    throw new InstanceConfigError(
      `${base}.provider: does not reference any configured providers[].id`,
    );
  }

  const providerModelId = requireNonBlankString(
    `${base}.providerModelId`,
    entry.providerModelId,
    env,
  );

  const wire = resolveModelWire(
    provider,
    {
      kind,
      modelId: providerModelId,
      wire: entry.wire,
    },
    base,
  );

  return { id, provider: providerId, providerModelId, wire };
}

/**
 * Resolve the optional `rerankModels[]` catalogue, the conventional-reranker
 * sibling of `decisionModels[]`. Ids are unique across BOTH catalogues because
 * a tool's `rerank.model` names one id and the seat resolves it. Every
 * provider must exist and resolve a rerank wire. Diagnostics use array-index
 * paths and never print a resolved value.
 */
function resolveRerankModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
  decisionModels: ReadonlyArray<DecisionModelConfig> | undefined,
): ReadonlyArray<RerankModelConfig> | undefined {
  const entries = raw?.rerankModels;

  if (entries === undefined) return undefined;

  const pathById = new Map(
    (decisionModels ?? []).map((entry, index) => [
      entry.id,
      `decisionModels[${index}].id`,
    ]),
  );

  return entries.map((entry, index) => {
    const base = `rerankModels[${index}]`;
    const id = requireNonBlankString(`${base}.id`, entry.id, env);
    const firstPath = pathById.get(id);

    if (firstPath !== undefined) {
      throw new InstanceConfigError(
        `${firstPath} and ${base}.id: duplicate rank model id`,
      );
    }

    pathById.set(id, `${base}.id`);

    return resolveRankModel(
      entry,
      { id, base },
      { kind: 'rerank', env, providersById },
    );
  });
}

function resolveKnowledge(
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

/** Resolve the configured web-search engines and the tool's own rerank block. */
function resolveWebSearch(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
  allowed: ReadonlyArray<string>,
  models: ReadonlyArray<SystemModelCatalogEntry>,
  decisionModelIds: ReadonlySet<string>,
): WebSearchConfig | undefined {
  const section = raw?.webSearch;

  if (section === undefined) {
    if (allowed.includes('web_search')) {
      throw new InstanceConfigError(
        'webSearch.chain: required when tools.allowed contains web_search',
      );
    }

    return undefined;
  }

  const modelsById = new Map(models.map((model) => [model.id, model]));

  const engines = resolveWebSearchEngines(
    section.engines,
    { env, credentials },
    modelsById,
  );

  assertWebSearchChain(section.chain, engines);

  const rerank = resolveToolRerank(
    section.rerank,
    'webSearch.rerank',
    env,
    decisionModelIds,
  );

  return {
    engines,
    chain: section.chain,
    fetchLimit: section.fetchLimit ?? WEB_SEARCH_FETCH_LIMIT_DEFAULT,
    ...(rerank !== undefined && { rerank }),
  };
}

function resolveWebSearchTimeout(
  entry: Exclude<RawWebSearchEngineEntry, { type: 'aggregate' }>,
  entryPath: string,
  env: NodeJS.ProcessEnv,
): number {
  const timeoutPath = `${entryPath}.timeoutSeconds`;

  return requireResolvedNumber(
    resolveNumeric({
      configPath: timeoutPath,
      present: entry.timeoutSeconds !== undefined,
      raw: entry.timeoutSeconds,
      builtInDefault: 60,
      nullable: false,
      env,
    }),
    timeoutPath,
  );
}

/**
 * Every code point Unicode treats as a mandatory line break: LF, VT, FF, CR,
 * NEL, LS, PS. The catalog places an engine id and its description on a line of
 * their own, so a value that carries one would start a line of its own inside
 * it. A code-point set rather than a character class: `\s` would also match
 * ordinary spaces, and a literal control-character class trips the lint rule
 * against control characters in regular expressions.
 */
const LINE_BREAK_CODE_POINTS: ReadonlySet<number> = new Set([
  0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x20_28, 0x20_29,
]);

function hasLineBreak(value: string): boolean {
  for (const character of value) {
    if (LINE_BREAK_CODE_POINTS.has(character.codePointAt(0)!)) return true;
  }

  return false;
}

/**
 * Resolve one engine's optional model-facing `description`. The value reaches
 * the model, so it is literal text: an interpolation token could carry a
 * credential into the declared description, and a line break would break the
 * catalog entry it belongs to.
 */
function resolveWebSearchDescription(
  entry: RawWebSearchEngineEntry,
  entryPath: string,
): string | undefined {
  const description = entry.description;

  if (description === undefined) return undefined;
  const descriptionPath = `${entryPath}.description`;

  if (INTERPOLATION_TOKEN_SYNTAX.test(description)) {
    throw new InstanceConfigError(
      `${descriptionPath}: engine descriptions are literal text and do not support interpolation`,
    );
  }

  if (hasLineBreak(description)) {
    throw new InstanceConfigError(`${descriptionPath}: must be one line`);
  }

  return description;
}

/**
 * Check one engine id. The catalog prints the id as the model-facing key of
 * its entry, so it must stay one line and spell itself exactly as the tool
 * accepts it: a tag-shaped id would be neutralized in the catalog and could
 * then never be selected.
 */
function assertWebSearchEngineId(id: string, idPath: string): void {
  if (hasLineBreak(id)) {
    throw new InstanceConfigError(`${idPath}: must be one line`);
  }

  if (/[<>]/u.test(id)) {
    throw new InstanceConfigError(`${idPath}: must not contain angle brackets`);
  }
}

function resolveWebSearchEngines(
  entries: RawWebSearchConfig['engines'],
  { env, credentials }: LoaderContext,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): ReadonlyArray<WebSearchEngineConfig> {
  const seenEngineIds = new Set<string>();

  const engines = entries.map((entry, index) => {
    assertWebSearchEngineId(entry.id, `webSearch.engines[${index}].id`);

    if (seenEngineIds.has(entry.id)) {
      throw new InstanceConfigError(
        `webSearch.engines: duplicate engine id "${entry.id}"`,
      );
    }

    seenEngineIds.add(entry.id);

    const entryPath = `webSearch.engines[${entry.id}]`;
    const description = resolveWebSearchDescription(entry, entryPath);

    if (entry.type === 'aggregate')
      return {
        id: entry.id,
        type: entry.type,
        engines: entry.engines,
        ...(description !== undefined && { description }),
      };
    const timeoutSeconds = resolveWebSearchTimeout(entry, entryPath, env);

    return {
      ...resolveWebSearchEngine(
        entry,
        entryPath,
        timeoutSeconds,
        { env, credentials },
        modelsById,
      ),
      ...(description !== undefined && { description }),
    };
  });

  assertAggregateChildren(engines);

  return engines;
}

function assertAggregateChildren(
  engines: ReadonlyArray<WebSearchEngineConfig>,
): void {
  const enginesById = new Map(engines.map((engine) => [engine.id, engine]));

  for (const engine of engines) {
    if (engine.type !== 'aggregate') {
      continue;
    }

    const childrenPath = `webSearch.engines[${engine.id}].engines`;

    for (const childId of engine.engines) {
      const child = enginesById.get(childId);

      if (child === undefined) {
        throw new InstanceConfigError(
          `${childrenPath}: unknown engine id "${childId}"`,
        );
      }

      if (child.type === 'aggregate') {
        throw new InstanceConfigError(
          `${childrenPath}: child "${childId}" must not be an aggregate`,
        );
      }
    }
  }
}

function resolveModelHostedEngine(
  entry: Extract<RawWebSearchEngineEntry, { type: 'model-hosted' }>,
  entryPath: string,
  timeoutSeconds: number,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): WebSearchEngineConfig {
  const modelPath = `${entryPath}.model`;
  const model = modelsById.get(entry.model);

  if (model === undefined) {
    throw new InstanceConfigError(
      `${modelPath}: unknown model id "${entry.model}"`,
    );
  }

  const wire = model.wire;

  if (
    wire !== 'openai-responses' &&
    wire !== 'openai-codex' &&
    wire !== 'anthropic-messages'
  ) {
    throw new InstanceConfigError(
      `${modelPath}: unsupported model wire "${wire ?? 'unknown'}"`,
    );
  }

  return {
    id: entry.id,
    type: entry.type,
    model: entry.model,
    wire,
    timeoutSeconds,
  };
}

function resolveWebSearchEngine(
  entry: Exclude<RawWebSearchEngineEntry, { type: 'aggregate' }>,
  entryPath: string,
  timeoutSeconds: number,
  { env, credentials }: LoaderContext,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): WebSearchEngineConfig {
  const base = { id: entry.id, timeoutSeconds };

  if (entry.type === 'model-hosted') {
    return resolveModelHostedEngine(
      entry,
      entryPath,
      timeoutSeconds,
      modelsById,
    );
  }

  return resolveWebSearchResultEngine(entry, entryPath, base, {
    env,
    credentials,
  });
}

function resolveWebSearchResultEngine(
  entry: Exclude<
    RawWebSearchEngineEntry,
    { type: 'aggregate' | 'model-hosted' }
  >,
  entryPath: string,
  base: { id: string; timeoutSeconds: number },
  { env, credentials }: LoaderContext,
): WebSearchEngineConfig {
  if (entry.type === 'searxng') {
    return {
      ...base,
      type: entry.type,
      baseUrl: resolveSearxngBaseUrl(
        `${entryPath}.baseUrl`,
        entry.baseUrl,
        env,
      ),
    };
  }

  if (entry.type === 'exa-mcp') {
    const key =
      resolveNullableString({
        configPath: `${entryPath}.key`,
        present: entry.key !== undefined,
        raw: entry.key,
        env,
        onResolved: credentials.onSecret,
      }) ?? undefined;

    return { ...base, type: entry.type, key };
  }

  if (entry.type === 'duckduckgo' || entry.type === 'parallel-mcp') {
    return { ...base, type: entry.type };
  }

  if (entry.type === 'yandex') {
    return resolveYandexEngine(entry, entryPath, base, { env, credentials });
  }

  return resolveKeyedEngine(entry, entryPath, base, { env, credentials });
}

function resolveYandexEngine(
  entry: Extract<RawWebSearchEngineEntry, { type: 'yandex' }>,
  entryPath: string,
  base: { id: string; timeoutSeconds: number },
  { env, credentials }: LoaderContext,
): WebSearchEngineConfig {
  const key = requireNonBlankString(
    `${entryPath}.key`,
    entry.key,
    env,
    credentials.onSecret,
  );

  const folderId =
    resolveNullableString({
      configPath: `${entryPath}.folderId`,
      present: entry.folderId !== undefined,
      raw: entry.folderId,
      env,
    }) ?? undefined;

  return {
    ...base,
    type: entry.type,
    key,
    searchType: entry.searchType,
    folderId,
  };
}

function resolveKeyedEngine(
  entry: Extract<
    RawWebSearchEngineEntry,
    { type: 'brave' | 'deepseek' | 'exa' | 'perplexity' | 'parallel' }
  >,
  entryPath: string,
  base: { id: string; timeoutSeconds: number },
  { env, credentials }: LoaderContext,
): WebSearchEngineConfig {
  const key = requireNonBlankString(
    `${entryPath}.key`,
    entry.key,
    env,
    credentials.onSecret,
  );

  if (entry.type !== 'parallel') return { ...base, type: entry.type, key };

  return { ...base, type: entry.type, key, mode: entry.mode ?? 'fast' };
}

function resolveSearxngBaseUrl(
  configPath: string,
  raw: string,
  env: NodeJS.ProcessEnv,
): string {
  const resolved = requireNonBlankString(configPath, raw, env);
  const parsedUrl = URL.parse(resolved);

  if (
    parsedUrl === null ||
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.username !== '' ||
    parsedUrl.password !== '' ||
    parsedUrl.search !== '' ||
    parsedUrl.hash !== ''
  ) {
    throw new InstanceConfigError(
      `${configPath}: must be an absolute http or https URL without userinfo, query, or fragment`,
    );
  }

  return resolved;
}

function assertWebSearchChain(
  chain: ReadonlyArray<string>,
  engines: ReadonlyArray<WebSearchEngineConfig>,
): void {
  const engineIds = new Set(engines.map((entry) => entry.id));

  for (const id of chain) {
    if (!engineIds.has(id)) {
      throw new InstanceConfigError(
        `webSearch.chain: unknown engine id "${id}"`,
      );
    }
  }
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
function resolveSkillsConfig(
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

const INTERPOLATION_TOKEN_SYNTAX = /\{(?:env|path):/u;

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
function resolveRemoteSections(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
): Pick<LlameConfig, 'machines' | 'ssh'> {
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
 * `{env:...}` token resolved like `webAdapters[].token`. The resolved value is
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

// ---- File read + parse -----------------------------------------------

/** Config file formats the loader can parse. The format is picked by the
 *  config file's extension: `.jsonc`/`.json` are JSONC, `.yaml`/`.yml` is
 *  YAML (anchors and merge keys resolved), and `.toml` is TOML. */
type ConfigFormat = 'jsonc' | 'yaml' | 'toml';

function detectConfigFormat(configPath: string): ConfigFormat {
  switch (path.extname(configPath).toLowerCase()) {
    case '.jsonc':
    case '.json':
      return 'jsonc';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.toml':
      return 'toml';
    default:
      throw new InstanceConfigError(
        `Unsupported config format "${path.extname(configPath)}" in ${configPath}: expected .jsonc, .json, .yaml/.yml, or .toml`,
      );
  }
}

function readRawConfig(configPath: string): UnknownRecord | undefined {
  let text: string;

  try {
    text = readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }

    throw new InstanceConfigError(
      `Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result: unknown = parseConfigText(text, configPath);

  if (!isRecord(result)) {
    throw new InstanceConfigError(
      `Invalid ${configPath}: top-level value must be a mapping`,
    );
  }

  return result;
}

/** Parse the config file body according to its extension, returning the
 *  top-level mapping or throwing an `InstanceConfigError` naming the path on
 *  any syntax failure. YAML parses through `yaml.parse`, which resolves
 *  anchors and merge keys by default. The caller only ever sees a record
 *  (or an `undefined` for an empty file), so its return type is the shared
 *  `UnknownRecord` domain boundary rather than `unknown`. */
export function parseConfigText(
  text: string,
  configPath: string,
): UnknownRecord | undefined {
  const format = detectConfigFormat(configPath);

  if (format === 'jsonc') {
    assertNoDuplicateProperties(text, configPath);

    const errors: Array<ParseError> = [];

    const tree = parseJsoncTree(text, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });

    const result: unknown = tree === undefined ? undefined : getNodeValue(tree);

    if (errors.length > 0) {
      const first = errors[0];
      const { line, column } = offsetToLineColumn(text, first.offset);
      throw new InstanceConfigError(
        `Malformed JSONC in ${configPath} at line ${line}, column ${column}: ${printParseErrorCode(first.error)}`,
      );
    }

    return isRecord(result) ? result : undefined;
  }

  let result: unknown;

  try {
    result =
      format === 'yaml'
        ? // merge:true resolves `<<: *anchor` merge keys in addition to the
          // always-on `*alias` reference expansion.
          // Parser warnings can quote credentials; error-only logging still
          // throws syntax failures, unlike the parser's silent mode.
          parseYaml(text, {
            merge: true,
            logLevel: 'error',
            prettyErrors: false,
          })
        : parseToml(text);
  } catch (error) {
    throw new InstanceConfigError(
      `Malformed ${format === 'yaml' ? 'YAML' : 'TOML'} in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return isRecord(result) ? result : undefined;
}

function assertNoDuplicateProperties(text: string, configPath: string): void {
  const propertiesByObject = new Map<string, Set<string>>();
  let duplicatePath: ReadonlyArray<string | number> | undefined;

  visit(
    text,
    {
      onObjectProperty(property, _offset, _length, _line, _character, getPath) {
        if (duplicatePath !== undefined) return;
        const objectPath = getPath();
        const objectKey = JSON.stringify(objectPath);
        let properties = propertiesByObject.get(objectKey);

        if (properties === undefined) {
          properties = new Set<string>();
          propertiesByObject.set(objectKey, properties);
        }

        if (properties.has(property)) {
          duplicatePath = [...objectPath, property];

          return;
        }

        properties.add(property);
      },
    },
    { allowTrailingComma: true, disallowComments: false },
  );

  if (duplicatePath !== undefined) {
    throw new InstanceConfigError(
      `Invalid ${configPath}: duplicate property at ${formatConfigPath(duplicatePath)}`,
    );
  }
}

function formatConfigPath(
  pathSegments: ReadonlyArray<string | number>,
): string {
  return pathSegments
    .map((segment, index) =>
      isNumber(segment)
        ? `[${segment}]`
        : index === 0
          ? segment
          : `.${segment}`,
    )
    .join('');
}

function offsetToLineColumn(text: string, offset: number) {
  const upToOffset = text.slice(0, offset);

  // `lastIndexOf` returns -1 when the offset is on the first line, so
  // `length - -1` is the 1-based column with no separate case. Measured
  // against the CLAMPED prefix, since an offset past the end slices short.
  return {
    line: upToOffset.split('\n').length,
    column: upToOffset.length - upToOffset.lastIndexOf('\n'),
  };
}

// ---- Schema validation --------------------------------------------------

function assertValidRaw(
  raw: UnknownRecord,
  configPath: string,
): asserts raw is RawInstanceConfig {
  const validate = getConfigValidator();

  if (validate(raw)) {
    return;
  }

  const messages = (validate.errors ?? []).map((e) => {
    const instancePath = describeInstancePath(e.instancePath, raw);

    if (e.keyword === 'additionalProperties') {
      // SAFETY: ajv's ErrorObject['params'] isn't discriminated by
      // e.keyword — its type stays a generic union regardless of the
      // runtime check above — but ajv's own docs guarantee the
      // additionalProperties keyword's params always carries this shape.
      const extra = (e.params as { additionalProperty?: string })
        .additionalProperty;

      return `${instancePath}/${extra ?? '?'}: unrecognized key`;
    }

    const providerTypeMatch = /^\/providers\/(\d+)\/type$/.exec(e.instancePath);

    if (e.keyword === 'enum' && providerTypeMatch) {
      // AJV's enum error omits the rejected literal and the entry identity.
      // ajv's enum keyword always carries `allowedValues` on `params`;
      // reading it into `unknown` keeps the fallback truthful if that ever
      // changes.
      const allowed: unknown = e.params.allowedValues;
      const providers: unknown = raw.providers;

      const entry: unknown = Array.isArray(providers)
        ? providers[Number(providerTypeMatch[1])]
        : undefined;

      const value = isRecord(entry) ? entry.type : undefined;

      return `${instancePath}: ${JSON.stringify(value)} is not one of ${JSON.stringify(allowed)}`;
    }

    return `${instancePath || '/'}: ${e.message ?? 'is invalid'}`;
  });

  throw new InstanceConfigError(
    `Invalid ${configPath}:\n${messages.map((m) => `  - ${m}`).join('\n')}`,
  );
}

/**
 * Rewrite ajv's positional `/models/0/...` (and `/providers/0/...`) into
 * `/models[<id>]/...` (`/providers[<id>]/...`).
 *
 * Every hand-written `models[]`/`providers[]` failure already names the
 * entry id, and an operator editing a long catalog reads an id far faster
 * than an ordinal. Falls back to the raw path whenever the id is not a
 * usable string — the entry being reported may be exactly the one whose
 * `id` is missing.
 *
 * Returns ajv's path unchanged for anything else, INCLUDING the empty root
 * path: each caller applies its own default for that, because the two want
 * different ones ('' for an additionalProperties base, '/' for a message).
 */
function describeInstancePath(
  instancePath: string,
  raw: UnknownRecord,
): string {
  const match =
    /^\/(?<collection>models|providers)\/(?<index>\d+)(?<rest>\/.*)?$/.exec(
      instancePath,
    );

  if (!match) {
    return instancePath;
  }

  const collection: unknown =
    match.groups?.collection === 'providers' ? raw.providers : raw.models;

  if (!Array.isArray(collection)) {
    return instancePath;
  }

  // Annotated `unknown`, not inferred: `Array.isArray` narrows to `any[]`, so
  // indexing it would hand the rest of this function an unchecked `any`.
  const entry: unknown = collection[Number(match.groups?.index)];
  const id = isRecord(entry) ? entry.id : undefined;

  return isString(id) && id.length > 0
    ? `/${match.groups?.collection}[${id}]${match.groups?.rest ?? ''}`
    : instancePath;
}

// ---- Per-leaf presence + resolution -------------------------------------

type Leaf = { present: boolean; raw: unknown };

function readLeaf(
  raw: UnknownRecord | undefined,
  group: string,
  key: string,
): Leaf {
  if (!raw) {
    return { present: false, raw: undefined };
  }

  const groupValue = raw[group];

  if (!isRecord(groupValue)) {
    return { present: false, raw: undefined };
  }

  if (!Object.hasOwn(groupValue, key)) {
    return { present: false, raw: undefined };
  }

  return { present: true, raw: groupValue[key] };
}

/** Resolve a string interpolation, translating a failure into a config-path-scoped, value-free error. */
function resolveInterpolatedString(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): string {
  return resolveInterpolatedWithSubstitutions(raw, configPath, env).value;
}

/**
 * As {@link resolveInterpolatedString}, but also reports each token's resolved
 * value so a credential-bearing field can collect exactly what it
 * resolved to.
 */
function resolveInterpolatedWithSubstitutions(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): InterpolationResult {
  try {
    return interpolateStringWithSubstitutions(raw, env);
  } catch (error) {
    if (error instanceof InterpolationError) {
      if (error.message.startsWith('JSON pointer ')) {
        throw new InstanceConfigError(`${configPath}: interpolation failed`);
      }

      throw new InstanceConfigError(`${configPath}: ${error.message}`);
    }

    throw error;
  }
}

function resolveNullableString(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
  env: NodeJS.ProcessEnv;
  /** Receives the resolved tokens of a field that names a credential. */
  onResolved?: (result: InterpolationResult) => void;
}): string | null {
  const { configPath, present, raw, env, onResolved } = opts;

  if (!present || raw === null) {
    // Absent (or explicit null) = unset. The environment reaches config ONLY
    // through {env:...} interpolation tokens in the file — there is no bare
    // env-var fallback (D5).
    return null;
  }

  if (!isString(raw)) {
    throw new InstanceConfigError(`${configPath}: must be a string`);
  }

  const result = resolveInterpolatedWithSubstitutions(raw, configPath, env);
  const resolved = result.value.trim();

  // Empty (or whitespace-only) resolution on a nullable key means unset.
  // Trimmed so InstanceConfigService.config hands out one normalized shape.
  if (resolved === '') return null;
  onResolved?.(result);

  return resolved;
}

/**
 * Resolve one numeric setting: absent leaves take the built-in default,
 * everything else is read by the raw value's shape. `min` is an inclusive
 * lower bound (default 1) enforced AFTER interpolation, so an `{env:...}`
 * token that resolves below it fails with a clear config error — the JSON
 * Schema's `minimum` only constrains the literal-integer branch of a
 * `…OrToken` $def, never the token string (e.g. pg-boss's hard 10s
 * `heartbeatSeconds` floor).
 */
function resolveNumeric(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
  builtInDefault: number | null;
  nullable: boolean;
  env: NodeJS.ProcessEnv;
  min?: number;
  max?: number;
}): number | null {
  const { configPath, present, raw, builtInDefault, nullable, env, min, max } =
    opts;

  if (!present) {
    // Absent from the file = the built-in default. The environment reaches
    // config ONLY through {env:...} interpolation tokens in the file — there
    // is no bare env-var fallback (D5).
    return builtInDefault;
  }

  // A nullable setting resolves explicit null to "unset"; a required one
  // rejects it. ajv's raw-shape validation already rejects `null` on the
  // non-nullable settings, so this is defense-in-depth in case the schema and
  // this map ever drift.
  if (raw === null) {
    if (!nullable) {
      throw new InstanceConfigError(
        `${configPath}: must not be null (not a nullable setting)`,
      );
    }

    return null;
  }

  if (isNumber(raw)) {
    assertPositiveInteger(raw, configPath, min, max);

    return raw;
  }

  // Schema validation already guaranteed `raw` is a whole-value
  // {env:...}/{path:...} token string at this point; re-check at runtime
  // rather than trust that guarantee silently.
  if (!isString(raw)) {
    throw new InstanceConfigError(
      `${configPath}: must be a number or a {env:}/{path:} token string`,
    );
  }

  return resolveNumericFromToken(raw, { configPath, env, nullable, min, max });
}

/** The {env:}/{path:} token-string branch of `resolveNumeric` — resolved,
 *  parsed, and range-checked separately from the already-a-number and
 *  explicit-null branches above it. */
function resolveNumericFromToken(
  raw: string,
  opts: {
    configPath: string;
    env: NodeJS.ProcessEnv;
    nullable: boolean;
    min?: number;
    max?: number;
  },
): number | null {
  const { configPath, env, nullable, min, max } = opts;
  const resolved = resolveInterpolatedString(raw, configPath, env);

  if (resolved.trim() === '') {
    if (nullable) {
      return null;
    }

    throw new InstanceConfigError(
      `${configPath}: resolved to an empty value, which is not a valid number`,
    );
  }

  const n = Number(resolved);

  if (!Number.isFinite(n)) {
    throw new InstanceConfigError(
      `${configPath}: interpolated value does not resolve to a valid number`,
    );
  }

  assertPositiveInteger(n, configPath, min, max);

  return n;
}

/**
 * Narrows `resolveNumeric`'s `number | null` result for a call site that
 * passed `nullable: false`. `resolveNumeric` itself can still return
 * `builtInDefault` verbatim when the leaf is absent, so its return type
 * stays honest as `number | null` — this is the runtime check for callers
 * that know their own `builtInDefault` is never `null`. A `null` here means
 * that local invariant broke, not an operator config problem.
 */
function requireResolvedNumber(
  value: number | null,
  configPath: string,
): number {
  if (value === null) {
    throw new InstanceConfigError(
      `${configPath}: internal error — expected a resolved number`,
    );
  }

  return value;
}

/**
 * The one bound on a Run limit that is not plain positivity: a wall-clock
 * budget at or above the runs domain's execution ceiling is a budget the
 * ceiling would silently truncate, so it fails startup naming the path rather
 * than pretending to apply. A `null` budget is never checked.
 */
function resolveRunBudget(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): number | null {
  const value = resolveNumeric({
    configPath: 'runs.timeoutSeconds',
    ...readLeaf(raw, 'runs', 'timeoutSeconds'),
    builtInDefault: BUILT_IN_DEFAULTS.runs.timeoutSeconds,
    nullable: true,
    env,
  });

  if (value !== null && value >= RUN_EXECUTION_CEILING_SECONDS) {
    throw new InstanceConfigError(
      `runs.timeoutSeconds: must be below ${RUN_EXECUTION_CEILING_SECONDS} (the Run execution ceiling)`,
    );
  }

  return value;
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every(isString);
}

/**
 * Positivity/integer bound for every numeric setting (literal or
 * interpolated-and-coerced): a file that says `"timeoutSeconds": -5` is
 * exactly the misconfiguration this feature exists to catch at boot, so it
 * fails loud rather than falling back.
 */
function assertPositiveInteger(
  n: number,
  configPath: string,
  min = 1,
  max?: number,
): void {
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    if (max !== undefined && Number.isInteger(n) && n > max) {
      throw new InstanceConfigError(
        `${configPath}: must be an integer <= ${max}`,
      );
    }

    throw new InstanceConfigError(
      min === 1
        ? `${configPath}: must be a positive integer`
        : `${configPath}: must be an integer >= ${min}`,
    );
  }
}

/** Validate ONE `tools.allowed` entry — a wildcard MCP namespace, an exact
 * MCP tool id, or a code-owned id — against the registered tools. Throws on
 * the first invalid id. */
function assertValidAllowlistId(
  id: string,
  configPath: string,
  registered: ReadonlySet<string>,
): void {
  if (id === 'conversation_read') {
    throw new InstanceConfigError(
      `${configPath}: "conversation_read" was retired; use "read" with chat:// locators instead`,
    );
  }

  if (id.includes('*')) {
    const match = /^mcp__([A-Za-z0-9_-]+)__\*$/u.exec(id);

    if (match === null || !createMcpToolId(match[1], 'x').success) {
      throw new InstanceConfigError(
        `${configPath}: invalid MCP namespace wildcard "${id}"`,
      );
    }

    return;
  }

  if (id.startsWith('mcp__')) {
    const parsed = parseMcpToolId(id);

    if (!parsed.success) {
      throw new InstanceConfigError(
        `${configPath}: invalid MCP tool id "${id}"`,
      );
    }

    return;
  }

  if (!registered.has(id)) {
    throw new InstanceConfigError(
      `${configPath}: unknown tool id "${id}" (not registered)`,
    );
  }
}

/**
 * Resolve `tools.allowed`: absent → empty (fail closed, no tools). The
 * schema already guarantees an array of non-empty strings when present;
 * `isStringArray` re-checks it at runtime rather than trust that guarantee
 * silently. Code-owned ids remain strict against the registry; exact MCP ids
 * use the mcp-tool-id-v1 parser and namespace permissions use the single
 * canonical `mcp__<server>__*` form. Neither depends on configured servers or
 * discovery succeeding during boot.
 */
function resolveToolAllowlist(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
}): ReadonlyArray<string> {
  const { configPath, present, raw } = opts;

  if (!present) {
    return BUILT_IN_DEFAULTS.tools.allowed;
  }

  if (!isStringArray(raw)) {
    throw new InstanceConfigError(`${configPath}: must be an array of strings`);
  }

  const registered = new Set(getRegisteredToolIds());

  for (const id of raw) {
    assertValidAllowlistId(id, configPath, registered);
  }

  return raw;
}

export function resolvePermissionModes(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
}): ReadonlyArray<PermissionMode> {
  const { configPath, present, raw } = opts;

  if (!present) {
    return BUILT_IN_DEFAULTS.tools.permissionModes;
  }

  if (!isStringArray(raw)) {
    throw new InstanceConfigError(`${configPath}: must be an array of strings`);
  }

  if (raw.length === 0) {
    throw new InstanceConfigError(`${configPath}: must not be empty`);
  }

  const modes: Array<PermissionMode> = [];
  const seen = new Set<string>();

  for (const mode of raw) {
    const known = PERMISSION_MODES.find((candidate) => candidate === mode);

    if (known === undefined) {
      throw new InstanceConfigError(
        `${configPath}: unknown permission mode "${mode}"`,
      );
    }

    if (seen.has(known)) {
      throw new InstanceConfigError(
        `${configPath}: duplicate permission mode "${mode}"`,
      );
    }

    seen.add(known);
    modes.push(known);
  }

  if (!seen.has(DEFAULT_PERMISSION_MODE)) {
    throw new InstanceConfigError(
      `${configPath}: must include "${DEFAULT_PERMISSION_MODE}"`,
    );
  }

  return modes;
}

/** Resolve the operator map: clause/interpolation-checked, still-uncompiled.
 *  Keys are exact tool identities matched at call time; an unknown or
 *  no-longer-configured key (for example after an MCP server change) is
 *  accepted and simply never matches, so it cannot fail startup. There is no
 *  built-in policy: an omitted map is empty, so every call is rejected until
 *  the operator supplies rules. A supplied map replaces the (empty) default
 *  wholesale. */
function resolveToolPermissions(opts: {
  configPath: string;
  present: boolean;
  raw: unknown;
  env: NodeJS.ProcessEnv;
}): ToolPermissionMap {
  const { configPath, present, raw, env } = opts;

  if (!present) return BUILT_IN_DEFAULTS.tools.permissions;

  if (!isRecord(raw)) {
    throw new InstanceConfigError(`${configPath}: must be an object`);
  }

  const resolved: Record<string, PermissionGroup> = {};

  for (const [toolId, group] of Object.entries(raw)) {
    resolved[toolId] = resolvePermissionGroup(
      `${configPath}.${toolId}`,
      group,
      env,
    );
  }

  return resolved;
}

function resolvePermissionGroup(
  path: string,
  raw: unknown,
  env: NodeJS.ProcessEnv,
): PermissionGroup {
  if (!isRecord(raw)) {
    throw new InstanceConfigError(`${path}: must be an object`);
  }

  const allow = Object.hasOwn(raw, 'allow')
    ? resolvePermissionMatcher(`${path}.allow`, raw['allow'], env, 'allow')
    : undefined;

  const reject = Object.hasOwn(raw, 'reject')
    ? resolvePermissionMatcher(`${path}.reject`, raw['reject'], env, 'reject')
    : undefined;

  const group: MutablePermissionGroup = {};

  if (allow !== undefined) group.allow = allow;

  if (reject !== undefined) group.reject = reject;

  return group;
}

interface MutablePermissionGroup {
  allow?: PermissionMatcher;
  reject?: PermissionMatcher;
}

function resolvePermissionMatcher(
  path: string,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- raw JSONC leaf: the closed schema already constrained it to `true` or an array, and this function re-checks both before any use.
  raw: unknown,
  env: NodeJS.ProcessEnv,
  list: 'allow' | 'reject',
): PermissionMatcher {
  if (raw === true) return true;

  if (!Array.isArray(raw)) {
    throw new InstanceConfigError(
      `${path}: must be true or an array of clauses`,
    );
  }

  return raw.map((clause, index) =>
    resolvePermissionClause(`${path}[${index}]`, clause, env, list),
  );
}

interface ResolvedClauseMatcher {
  readonly kind: 'literal' | 'regex';
  readonly pattern: string;
}

function resolvePermissionClause(
  path: string,
  raw: unknown,
  env: NodeJS.ProcessEnv,
  list: 'allow' | 'reject',
): PermissionClause {
  if (!isRecord(raw)) {
    throw new InstanceConfigError(`${path}: must be an object`);
  }

  return resolveClauseTarget(
    path,
    raw,
    list,
    resolveClauseMatcher(path, raw, env),
  );
}

function resolveClauseMatcher(
  path: string,
  raw: UnknownRecord,
  env: NodeJS.ProcessEnv,
): ResolvedClauseMatcher {
  const literal = raw['literal'];
  const regex = raw['regex'];
  const hasLiteral = isString(literal);
  const hasRegex = isString(regex);

  if (hasLiteral === hasRegex) {
    throw new InstanceConfigError(
      `${path}: must set exactly one of literal or regex`,
    );
  }

  const kind = hasLiteral ? 'literal' : 'regex';
  const rawPattern = hasLiteral ? literal : regex;

  if (!isString(rawPattern)) {
    throw new InstanceConfigError(`${path}: matcher must be a string`);
  }

  const pattern = resolveInterpolatedString(rawPattern, `${path}.${kind}`, env);

  if (pattern.length === 0) {
    throw new InstanceConfigError(`${path}.${kind}: must not be empty`);
  }

  return { kind, pattern };
}

function resolveClauseTarget(
  path: string,
  raw: UnknownRecord,
  list: 'allow' | 'reject',
  matcher: ResolvedClauseMatcher,
): PermissionClause {
  const field = raw['field'];
  const allFields = raw['allFields'];

  if (allFields !== undefined && allFields !== true) {
    throw new InstanceConfigError(`${path}: allFields must be true when set`);
  }

  if (allFields === true) {
    if (list === 'allow') {
      throw new InstanceConfigError(
        `${path}: allFields is valid only for reject`,
      );
    }

    return matcher.kind === 'literal'
      ? { allFields: true, literal: matcher.pattern }
      : { allFields: true, regex: matcher.pattern };
  }

  if (!isString(field) || field.length === 0) {
    throw new InstanceConfigError(
      `${path}: must target exactly one non-empty field or allFields`,
    );
  }

  return matcher.kind === 'literal'
    ? { field, literal: matcher.pattern }
    : { field, regex: matcher.pattern };
}

const TRANSPORT_OWNED_MCP_HEADERS = new Set([
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
  'last-event-id',
]);

function asciiCaseFold(value: string): string {
  return value.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
}

function assertRemoteMcpUrl(urlPath: string, value: string): void {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(value);
  } catch {
    throw new InstanceConfigError(
      `${urlPath}: must be an absolute http or https URL without userinfo`,
    );
  }

  if (
    (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
    parsedUrl.username !== '' ||
    parsedUrl.password !== ''
  ) {
    throw new InstanceConfigError(
      `${urlPath}: must be an absolute http or https URL without userinfo`,
    );
  }
}

/**
 * Resolves a remote entry. Its protected values are what the `{env:…}` /
 * `{path:…}` tokens in `url` and `headers` resolved to, plus the whole value
 * of every credential header (`Authorization`, `Proxy-Authorization`,
 * `Cookie`) even when written literally. Other literal header text, such as
 * `X-MCP-Readonly: true`, is not protected.
 */
function resolveRemoteMcpServer(
  serverPath: string,
  entry: Extract<RawMcpServerEntry, { type: 'http' | 'streamable-http' }>,
  { env, credentials }: LoaderContext,
): McpRemoteServerConfig {
  const urlPath = `${serverPath}.url`;
  const urlResult = resolvePrivateMcpValue(entry.url, urlPath, env);
  const resolvedUrl = urlResult.value;
  assertRemoteMcpUrl(urlPath, resolvedUrl);
  const protectedValues = urlResult.substituted.map((token) => token.value);

  const headers = resolveMcpHeaders(
    serverPath,
    entry.headers,
    protectedValues,
    { env, credentials },
  );

  const remoteConfig: McpRemoteServerConfig = {
    type: 'streamable-http',
    url: resolvedUrl,
  };

  if (headers !== undefined) {
    remoteConfig.headers = headers;
    protectedValues.push(...credentialHeaderValues(headers));
  }

  if (protectedValues.length > 0) {
    remoteConfig.protectedValues = Object.freeze([...new Set(protectedValues)]);
  }

  return remoteConfig;
}

function resolveMcpServers(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
) {
  const entries = raw?.mcpServers ?? {};
  const resolved: Record<string, McpServerConfig> = {};

  for (const [serverId, entry] of Object.entries(entries)) {
    const serverPath = `mcpServers.${serverId}`;
    const serverProbe = createMcpToolId(serverId, 'x');

    if (!serverProbe.success) {
      throw new InstanceConfigError(`${serverPath}: invalid server name`);
    }

    resolved[serverId] =
      entry.type === 'stdio'
        ? resolveStdioServer(serverPath, entry, { env, credentials })
        : resolveRemoteMcpServer(serverPath, entry, { env, credentials });
  }

  return resolved;
}

/**
 * Resolves a private MCP string and reports what its tokens resolved to, so a
 * caller can treat exactly those segments as secrets. Interpolating is how an
 * operator declares a value sensitive; literal text is never protected.
 */
function resolvePrivateMcpValue(
  raw: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
): InterpolationResult {
  try {
    return interpolateStringWithSubstitutions(raw, env);
  } catch (error) {
    if (error instanceof InterpolationError) {
      // Value-free on purpose: the message must not carry a resolved or
      // partially resolved secret into an operator log.
      throw new InstanceConfigError(`${configPath}: interpolation failed`);
    }

    throw error;
  }
}

/**
 * Resolves a local stdio entry.
 *
 * Every `{env:…}` / `{path:…}` token across `command`, `args`, and `env`
 * contributes its resolved value to `protectedValues`; literal text never does.
 * Only the `env` values also contribute to the configured credential set.
 */
function resolveStdioServer(
  serverPath: string,
  entry: Extract<RawMcpServerEntry, { type: 'stdio' }>,
  { env, credentials }: LoaderContext,
): McpStdioServerConfig {
  const protectedValues: Array<string> = [];

  const read = (raw: string, configPath: string, collect: boolean) => {
    const result = resolvePrivateMcpValue(raw, configPath, env);
    protectedValues.push(...result.substituted.map((token) => token.value));

    if (collect) credentials.addSubstitutions(result);

    return result.value;
  };

  // Shape is already guaranteed: `assertValidRaw` ran the closed schema over
  // this entry before resolution, same as `resolveToolAllowlist` relies on.
  // Only what the schema cannot see is re-checked below — a token resolving to
  // empty, which it never gets to observe.
  const commandPath = `${serverPath}.command`;
  const command = read(entry.command, commandPath, false);

  if (command.length === 0) {
    throw new InstanceConfigError(`${commandPath}: must be a non-empty string`);
  }

  const args = entry.args?.map((argument, index) =>
    read(argument, `${serverPath}.args[${index}]`, false),
  );

  let childEnv: Record<string, string> | undefined;

  if (entry.env !== undefined) {
    // Null-prototype, as the header path is: the schema accepts any non-empty
    // variable name, and assigning `__proto__` into a normal object hits
    // `Object.prototype`'s setter instead of creating an own property, so the
    // variable would be dropped silently on its way to the child.
    // Mutating a typed empty object's prototype in place, rather than
    // `Object.create(null)`, keeps the value typed without a cast — TS types
    // `Object.create`'s single-argument overload as `any`.
    childEnv = {};
    Object.setPrototypeOf(childEnv, null);

    for (const [name, raw] of Object.entries(entry.env)) {
      childEnv[name] = read(raw, `${serverPath}.env.${name}`, true);
    }
  }

  const config: McpStdioServerConfig = { type: 'stdio', command };

  if (args !== undefined) config.args = Object.freeze(args);

  if (childEnv !== undefined) config.env = Object.freeze(childEnv);

  if (entry.cwd !== undefined) config.cwd = entry.cwd;

  if (protectedValues.length > 0) {
    config.protectedValues = Object.freeze([...new Set(protectedValues)]);
  }

  return config;
}

function assertMcpHeaderNames(
  serverPath: string,
  rawHeaders: Record<string, string>,
): void {
  const namesByFold = new Map<string, string>();

  for (const name of Object.keys(rawHeaders)) {
    const headerPath = `${serverPath}.headers.${name}`;
    const folded = asciiCaseFold(name);
    const prior = namesByFold.get(folded);

    if (prior !== undefined) {
      throw new InstanceConfigError(
        `${serverPath}.headers.${prior} and ${headerPath}: header names collide under ASCII case-folding`,
      );
    }

    if (TRANSPORT_OWNED_MCP_HEADERS.has(folded)) {
      throw new InstanceConfigError(
        `${headerPath}: transport-owned header cannot be configured`,
      );
    }

    namesByFold.set(folded, name);
  }
}

function resolveMcpHeaders(
  serverPath: string,
  rawHeaders: Record<string, string> | undefined,
  protectedValues: Array<string>,
  { env, credentials }: LoaderContext,
): Readonly<Record<string, string>> | undefined {
  if (rawHeaders === undefined) return undefined;
  assertMcpHeaderNames(serverPath, rawHeaders);

  // Same null-prototype construction as `resolveStdioServer`'s `childEnv`.
  const headers: Record<string, string> = {};
  Object.setPrototypeOf(headers, null);

  for (const [name, rawValue] of Object.entries(rawHeaders)) {
    const headerPath = `${serverPath}.headers.${name}`;
    const result = resolvePrivateMcpValue(rawValue, headerPath, env);
    const { value, substituted } = result;
    // Trimmed as the HTTP runtime sends it; the trimmed form is a substring
    // of the untrimmed one, so redacting it covers both spellings.
    protectedValues.push(...substituted.map((secret) => secret.value.trim()));
    credentials.addSubstitutions(result);

    if (value.trim() === '') {
      throw new InstanceConfigError(
        `${headerPath}: must resolve to a non-empty string`,
      );
    }

    headers[name] = value;
  }

  return headers;
}

/**
 * Resolve `workers`: absent -> the built-in profiles (`all`, `web`) unchanged.
 * Present -> merged over the built-ins **per group**, not per profile: a file
 * entry for a profile name that shares a built-in (`all`/`web`) overrides only
 * the groups it names and KEEPS the rest of that built-in profile's groups.
 * So `{"all": {"runs": 2}}` raises the `runs` concurrency while leaving
 * `search-reindex`/`sessions-cleanup` running at their built-in 1 — an
 * operator tuning one group can't silently disable the others (a per-profile
 * wholesale replace would drop them). A file profile whose name has no
 * built-in base (e.g. a future `heavy`) is used as-is. To run a strict subset
 * of groups, declare a new profile name rather than narrowing `all`. Group-name
 * and concurrency-value validity is enforced by the JSON Schema's closed
 * per-profile shape — `assertValidRaw` already ran and typed `raw.workers`
 * accordingly, so no further cast is needed here.
 */
function resolveWorkerProfiles(raw: RawInstanceConfig | undefined) {
  const fileWorkers = raw?.workers;

  if (!fileWorkers) {
    return BUILT_IN_DEFAULTS.workers;
  }

  const merged = { ...BUILT_IN_DEFAULTS.workers };

  for (const [name, groups] of Object.entries(fileWorkers)) {
    merged[name] = { ...BUILT_IN_DEFAULTS.workers[name], ...groups };
  }

  return merged;
}

// ---- Providers + models (providers-and-models-as-code, #167) ------------

/**
 * Resolve `providers[]`: the schema (assertValidRaw, already run) guarantees
 * element shape (required `id`/`type`, closed properties) and typed
 * `raw.providers` accordingly — this resolver owns interpolation of
 * `key`/`baseUrl`/`headers` and duplicate-id rejection. Every error names the
 * entry's `id` and field, never the resolved value (same secret discipline as
 * the scalar loader's `{env:}`/`{path:}` resolution).
 */
const DEFAULT_PROVIDER_HEADERS: Readonly<
  Record<RawProviderEntry['type'], RequestHeaderTemplates>
> = {
  openai: { 'X-Session-Id': [{ session: true }] },
  anthropic: { 'X-Session-Id': [{ session: true }] },
  openrouter: { 'X-Session-Id': [{ session: true }] },
  'opencode-zen': { 'X-Session-Id': [{ session: true }] },
  'openai-responses': { 'X-Session-Id': [{ session: true }] },
  'openai-completions': { 'X-Session-Id': [{ session: true }] },
  'anthropic-messages': { 'X-Session-Id': [{ session: true }] },
  'openai-codex': {},
  'opencode-go': { 'X-Session-Id': [{ session: true }] },
  // A decision call has no Chat session: the lane sends no session header,
  // and the operator may still add literal ones.
  'system-one': {},
  // A rerank call has no Chat session either.
  'cohere-rerank': {},
};

const PROVIDER_HEADER_TOKEN_PATTERN = /\{([A-Za-z][A-Za-z0-9_-]*):([^{}]*)\}/gu;
const PROVIDER_SESSION_TOKEN_PATTERN = /(?<!\{)\{session:id\}/gu;

const PROVIDER_HEADER_PART_PATTERN =
  /(?<!\{)\{session:id\}|(?<!\{)\{credential:([A-Za-z0-9._-]+)\}/gu;

function assertValidProviderHeaderName(name: string, configPath: string): void {
  try {
    new Headers([[name, '']]).get(name);
  } catch {
    throw new InstanceConfigError(`${configPath}: invalid header name`);
  }
}

function assertKnownProviderHeaderTokens(
  raw: string,
  configPath: string,
): void {
  for (const match of raw.matchAll(PROVIDER_HEADER_TOKEN_PATTERN)) {
    const name = match[1];
    const body = match[2];

    if (
      name === 'env' ||
      name === 'path' ||
      (name === 'session' && body === 'id') ||
      (name === 'credential' && /^[A-Za-z0-9._-]+$/u.test(body))
    ) {
      continue;
    }

    throw new InstanceConfigError(
      `${configPath}: unsupported interpolation token`,
    );
  }
}

function assertProviderHeaderNames(
  rawHeaders: Record<string, string | null>,
  headersPath: string,
): void {
  const namesByFold = new Map<string, string>();

  for (const name of Object.keys(rawHeaders)) {
    const headerPath = `${headersPath}.${name}`;
    assertValidProviderHeaderName(name, headerPath);
    const folded = asciiCaseFold(name);
    const prior = namesByFold.get(folded);

    if (prior !== undefined) {
      throw new InstanceConfigError(
        `${headersPath}.${prior} and ${headerPath}: header names collide under ASCII case-folding`,
      );
    }

    namesByFold.set(folded, name);
  }
}

function resolveProviderHeaderValue(
  rawValue: string,
  name: string,
  configPath: string,
  { env, credentials }: LoaderContext,
): ReadonlyArray<HeaderPart> {
  assertKnownProviderHeaderTokens(rawValue, configPath);
  const parts: Array<HeaderPart> = [];
  let offset = 0;

  for (const match of rawValue.matchAll(PROVIDER_HEADER_PART_PATTERN)) {
    const literal = resolveProviderHeaderLiteral(
      rawValue.slice(offset, match.index),
      name,
      configPath,
      env,
      credentials,
    );

    if (literal !== null) parts.push({ literal });
    parts.push(
      match[1] === undefined ? { session: true } : { credential: match[1] },
    );
    offset = match.index + match[0].length;
  }

  const literal = resolveProviderHeaderLiteral(
    rawValue.slice(offset),
    name,
    configPath,
    env,
    credentials,
  );

  if (literal !== null || parts.length === 0) {
    parts.push({ literal: literal ?? '' });
  }

  return parts;
}

function resolveProviderHeaderLiteral(
  raw: string,
  name: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  credentials: ConfiguredCredentialCollector,
): string | null {
  if (raw.length === 0) return null;
  const result = resolveInterpolatedWithSubstitutions(raw, configPath, env);
  credentials.addSubstitutions(result);

  try {
    new Headers([[name, result.value]]);
  } catch {
    throw new InstanceConfigError(
      `${configPath}: resolved value is not a valid header value`,
    );
  }

  return result.value;
}

function resolveProviderHeaders(
  providerId: string,
  type: RawProviderEntry['type'],
  rawHeaders: Record<string, string | null> | undefined,
  { env, credentials }: LoaderContext,
): RequestHeaderTemplates {
  const headers: Record<string, ReadonlyArray<HeaderPart>> = {};
  Object.setPrototypeOf(headers, null);
  const headersPath = `providers[${providerId}].headers`;

  if (rawHeaders !== undefined) {
    assertProviderHeaderNames(rawHeaders, headersPath);
  }

  const operatorNames = new Set(
    Object.keys(rawHeaders ?? {}).map(asciiCaseFold),
  );

  for (const [name, value] of Object.entries(DEFAULT_PROVIDER_HEADERS[type])) {
    if (!operatorNames.has(asciiCaseFold(name))) {
      headers[name] = value;
    }
  }

  if (rawHeaders === undefined) return headers;

  for (const [name, rawValue] of Object.entries(rawHeaders)) {
    if (rawValue === null) continue;
    const configPath = `${headersPath}.${name}`;

    assertProviderHeaderSessionAllowed(type, rawValue, configPath);

    headers[name] = resolveProviderHeaderValue(rawValue, name, configPath, {
      env,
      credentials,
    });
  }

  return headers;
}

function assertProviderHeaderSessionAllowed(
  type: RawProviderEntry['type'],
  rawValue: string,
  configPath: string,
): void {
  if (
    (type === 'system-one' || type === 'cohere-rerank') &&
    rawValue.split(PROVIDER_SESSION_TOKEN_PATTERN).length > 1
  ) {
    throw new InstanceConfigError(
      `${configPath}: a ${type} provider has no Chat session, so {session:id} is not allowed`,
    );
  }
}

function resolveProviders(
  raw: RawInstanceConfig | undefined,
  { env, credentials }: LoaderContext,
): Array<ProviderConfig> {
  const entries = raw?.providers ?? [];
  const seenIds = new Set<string>();

  return entries.map((entry) => {
    if (seenIds.has(entry.id)) {
      throw new InstanceConfigError(
        `providers: duplicate provider id "${entry.id}"`,
      );
    }

    seenIds.add(entry.id);

    switch (entry.type) {
      case 'openai':
      case 'anthropic':
      case 'openrouter':
      case 'opencode-zen':
        return resolveVendorProvider(entry, { env, credentials });
      case 'openai-responses':
        return resolveOpenAIResponsesProvider(entry, { env, credentials });
      case 'openai-completions':
        return resolveOpenAICompletionsProvider(entry, { env, credentials });
      case 'anthropic-messages':
        return resolveAnthropicMessagesProvider(entry, { env, credentials });
      case 'openai-codex':
        return resolveCodexProvider(entry, { env, credentials });
      case 'opencode-go':
        return resolveOpenCodeGoProvider(entry, { env, credentials });
      case 'system-one':
        return resolveSystemOneProvider(entry, { env, credentials });
      case 'cohere-rerank':
        return resolveCohereRerankProvider(entry, { env, credentials });
    }
  });
}

function resolveCredentialName(
  credentialName: Extract<
    RawProviderEntry,
    { credential?: unknown }
  >['credential'],
  configPath: string,
): string | null {
  if (credentialName === undefined) return null;

  if (
    isString(credentialName) &&
    credentialName.trim().length > 0 &&
    !/[{}]/u.test(credentialName)
  )
    return credentialName;
  throw new InstanceConfigError(`${configPath}: must be a nonblank name`);
}

function resolveRequiredProviderKey(
  providerKey: RawProviderEntry['key'],
  configPath: string,
  env: NodeJS.ProcessEnv,
  onResolved: (result: InterpolationResult) => void,
): string {
  const value = resolveNullableString({
    configPath,
    present: providerKey !== undefined,
    raw: providerKey,
    env,
    onResolved,
  });

  if (value === null) {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  return value;
}

function resolveVendorProvider(
  entry: Extract<RawProviderEntry, { type: VendorProviderConfig['type'] }>,
  { env, credentials }: LoaderContext,
): VendorProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: resolveOptionalNonBlankString({
      configPath: `providers[${entry.id}].baseUrl`,
      raw: entry.baseUrl,
      env,
    }),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

function resolveOpenAIResponsesProvider(
  entry: Extract<RawProviderEntry, { type: 'openai-responses' }>,
  { env, credentials }: LoaderContext,
): OpenAIResponsesProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: resolveNullableString({
      configPath: `providers[${entry.id}].baseUrl`,
      present: entry.baseUrl !== undefined,
      raw: entry.baseUrl,
      env,
    }),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * `baseUrl` is schema-required AND must survive interpolation nonblank: the
 * completions adapter has no default endpoint, so an empty resolution fails
 * boot naming the entry and the field rather than surfacing later as a
 * request against the wrong host.
 */
function resolveOpenAICompletionsProvider(
  entry: Extract<RawProviderEntry, { type: 'openai-completions' }>,
  { env, credentials }: LoaderContext,
): OpenAICompletionsProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: requireNonBlankString(
      `providers[${entry.id}].baseUrl`,
      entry.baseUrl,
      env,
    ),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Messages-wire variant (anthropic-provider D2/D3): shape mirrors
 * `openai-responses` — an optional `baseUrl` that defaults to the Anthropic
 * API (`null`), an optional credential that resolves to keyless (`null`),
 * and no endpoint contact at boot. Both travel to the client exactly as
 * authored: the client always passes an explicit base URL and the same
 * non-empty placeholder for keyless mode. `baseUrl` is fail-closed when
 * present — only omission or explicit `null` selects the Anthropic default,
 * so a configured endpoint that resolves blank aborts boot instead of
 * silently pairing the configured credential with the public Anthropic API.
 */
function resolveAnthropicMessagesProvider(
  entry: Extract<RawProviderEntry, { type: 'anthropic-messages' }>,
  { env, credentials }: LoaderContext,
): AnthropicMessagesProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key: resolveNullableString({
      configPath: `providers[${entry.id}].key`,
      present: entry.key !== undefined,
      raw: entry.key,
      env,
      onResolved: credentials.onSecret,
    }),
    credential,
    baseUrl: resolveOptionalNonBlankString({
      configPath: `providers[${entry.id}].baseUrl`,
      raw: entry.baseUrl,
      env,
    }),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

function resolveCodexProvider(
  entry: Extract<RawProviderEntry, { type: 'openai-codex' }>,
  { env, credentials }: LoaderContext,
): OpenAICodexProviderConfig {
  return {
    id: entry.id,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    type: entry.type,
    key: requireNonBlankString(
      `providers[${entry.id}].key`,
      entry.key,
      env,
      credentials.onSecret,
    ),
    accountId: requireNonBlankString(
      `providers[${entry.id}].accountId`,
      entry.accountId,
      env,
    ),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Go-subscription variant (opencode-go-provider D1): either `key` or
 * `credential` is required because the gateway authenticates every request. An
 * inline key must survive interpolation nonblank. The destination is fixed in
 * the client (models/opencode-go-model-client.ts), so no endpoint field is
 * resolved or stored here and none can move a request.
 */
function resolveOpenCodeGoProvider(
  entry: Extract<RawProviderEntry, { type: 'opencode-go' }>,
  { env, credentials }: LoaderContext,
): OpenCodeGoProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  const key =
    credential === null
      ? resolveRequiredProviderKey(
          entry.key,
          `providers[${entry.id}].key`,
          env,
          credentials.onSecret,
        )
      : null;

  return {
    id: entry.id,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    type: entry.type,
    key,
    credential,
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * Decision-lane variant (experimental): `key` or `credential` and the
 * destination are required because the wire authenticates every request. An
 * inline key and the base URL must resolve nonblank. The client appends
 * `/systemone` to the resolved base.
 */
function resolveSystemOneProvider(
  entry: Extract<RawProviderEntry, { type: 'system-one' }>,
  { env, credentials }: LoaderContext,
): SystemOneProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  const key =
    credential === null
      ? resolveRequiredProviderKey(
          entry.key,
          `providers[${entry.id}].key`,
          env,
          credentials.onSecret,
        )
      : null;

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key,
    credential,
    baseUrl: requireNonBlankString(
      `providers[${entry.id}].baseUrl`,
      entry.baseUrl,
      env,
    ),
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

/**
 * One optional positive-integer leaf: absent stays absent, otherwise the
 * shared literal-or-whole-value-token resolution, bounded after
 * interpolation.
 */
function resolveOptionalPositiveInteger(
  configPath: string,
  raw: number | string | undefined,
  env: NodeJS.ProcessEnv,
): number | undefined {
  if (raw === undefined) return undefined;

  return requireResolvedNumber(
    resolveNumeric({
      configPath,
      present: true,
      raw,
      builtInDefault: null,
      nullable: false,
      env,
    }),
    configPath,
  );
}

/**
 * Rerank variant: `key` may be absent or resolve blank (keyless), which is
 * valid only with an explicit `baseUrl`, so a keyless entry never reaches the
 * Cohere API. `baseUrl` is fail-closed when present: a configured endpoint
 * that resolves blank never silently pairs the credential with api.cohere.com.
 */
function resolveCohereRerankProvider(
  entry: Extract<RawProviderEntry, { type: 'cohere-rerank' }>,
  { env, credentials }: LoaderContext,
): CohereRerankProviderConfig {
  const credential = resolveCredentialName(
    entry.credential,
    `providers[${entry.id}].credential`,
  );

  const baseUrl = resolveOptionalNonBlankString({
    configPath: `providers[${entry.id}].baseUrl`,
    raw: entry.baseUrl,
    env,
  });

  const key = resolveNullableString({
    configPath: `providers[${entry.id}].key`,
    present: entry.key !== undefined,
    raw: entry.key,
    env,
    onResolved: credentials.onSecret,
  });

  assertCohereCredential(entry.id, key, credential, baseUrl);

  return {
    id: entry.id,
    type: entry.type,
    ...(entry.billing !== undefined && { billing: entry.billing }),
    key,
    credential,
    baseUrl: baseUrl ?? COHERE_DEFAULT_BASE_URL,
    headers: resolveProviderHeaders(entry.id, entry.type, entry.headers, {
      env,
      credentials,
    }),
  };
}

function assertCohereCredential(
  providerId: string,
  key: string | null,
  credential: string | null,
  baseUrl: string | null,
): void {
  if (key !== null || credential !== null || baseUrl !== null) return;
  throw new InstanceConfigError(
    `providers[${providerId}].key: must resolve to a nonblank string unless baseUrl is set`,
  );
}

/**
 * Resolve a setting that is schema-required and must survive interpolation
 * nonblank — the Codex credentials, the Go subscription key, and the
 * completions `baseUrl`. The error names the config path, never the resolved
 * value.
 */
function requireNonBlankString(
  configPath: string,
  raw: string | null,
  env: NodeJS.ProcessEnv,
  onResolved?: (result: InterpolationResult) => void,
): string {
  const value = resolveNullableString({
    configPath,
    present: true,
    raw,
    env,
    onResolved,
  });

  if (value === null) {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  return value;
}

/**
 * Resolve a reference that is compared byte-for-byte against another resolved
 * setting: `{env:...}`/`{path:...}` tokens interpolate exactly as they do
 * everywhere else, but the resolved value is never trimmed. `models[].id` and
 * a model's `reasoning.effortLevels[].value` are stored exactly as written, so
 * a reference of `" edge "` must not name `edge`. Only the blank check looks
 * past surrounding whitespace, because an empty reference is still a config
 * error. The error names the config path, never the resolved value.
 */
function requireByteExactString(
  configPath: string,
  raw: string,
  env: NodeJS.ProcessEnv,
): string {
  const value = resolveInterpolatedString(raw, configPath, env);

  if (value.trim() === '') {
    throw new InstanceConfigError(
      `${configPath}: must resolve to a nonblank string`,
    );
  }

  return value;
}

/**
 * Resolve an optional setting whose absence and explicit `null` both mean
 * "unset" (the client's own default) while a present value must survive
 * interpolation nonblank. Deliberately NOT `resolveNullableString`: collapsing
 * a configured-but-blank value to `null` would silently fall back to that
 * default — for the Messages `baseUrl` it would pair the still-configured
 * gateway credential with the public Anthropic API. The error names the
 * config path, never the resolved value.
 */
function resolveOptionalNonBlankString(opts: {
  configPath: string;
  raw: unknown;
  env: NodeJS.ProcessEnv;
  onResolved?: (result: InterpolationResult) => void;
}): string | null {
  const { configPath, raw, env, onResolved } = opts;

  if (raw === undefined || raw === null) {
    return null;
  }

  if (!isString(raw)) {
    throw new InstanceConfigError(`${configPath}: must be a string`);
  }

  return requireNonBlankString(configPath, raw, env, onResolved);
}

/** Shared across every `models[]` entry in one `resolveModels` call —
 *  `seenIds` is mutated in place to detect a duplicate id across entries. */
type ModelResolutionContext = {
  readonly env: NodeJS.ProcessEnv;
  readonly providersById: ReadonlyMap<string, ProviderConfig>;
  readonly promptLoader: ReturnType<typeof createModelPromptLoader>;
  readonly seenIds: Set<string>;
};

function resolveContextWindowTokens(
  modelId: string,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- passed straight through to `resolveNumeric`, which validates it via its own `present`/`raw` shape checks; not itself a validating check.
  raw: unknown,
  env: NodeJS.ProcessEnv,
): number {
  return requireResolvedNumber(
    resolveNumeric({
      configPath: `models[${modelId}].contextWindowTokens`,
      present: true,
      raw,
      builtInDefault: null,
      nullable: false,
      env,
    }),
    `models[${modelId}].contextWindowTokens`,
  );
}

/**
 * Resolve one optional per-model numeric setting (`compactionThresholdTokens`,
 * `maxOutputTokens`, `firstTokenTimeoutSeconds`): absent stays absent,
 * otherwise the shared literal-or-whole-value-token resolution with the
 * positive-integer bound applied after interpolation — exactly like
 * `contextWindowTokens`.
 */
function resolveOptionalModelNumber(
  entry: RawModelEntry,
  field:
    | 'compactionThresholdTokens'
    | 'maxOutputTokens'
    | 'firstTokenTimeoutSeconds',
  env: NodeJS.ProcessEnv,
): number | undefined {
  const raw = entry[field];

  if (raw === undefined) return undefined;
  const configPath = `models[${entry.id}].${field}`;

  return requireResolvedNumber(
    resolveNumeric({
      configPath,
      present: true,
      raw,
      builtInDefault: null,
      nullable: false,
      env,
    }),
    configPath,
  );
}

/**
 * Retain one entry's `providerOptions` verbatim. The published schema
 * constrains only that it is a JSON object; `isProviderOptionRecord` proves
 * it is one at every depth here, at the point the parsed file crosses into
 * `ProviderOptionRecord` (defense-in-depth, like every other resolver's own
 * narrowing — a JSONC parse cannot produce a non-JSON value), and any
 * `{env:…}`/`{path:…}` syntax at any depth fails boot BEFORE resolution — no
 * interpolated secret can reach a request option. No key or value is
 * otherwise inspected: those vocabularies belong to the provider and change
 * between releases.
 */
function resolveProviderOptions(
  entry: RawModelEntry,
): ProviderOptionRecord | undefined {
  const raw = entry.providerOptions;

  if (raw === undefined) return undefined;
  const configPath = `models[${entry.id}].providerOptions`;

  if (!isProviderOptionRecord(raw)) {
    throw new InstanceConfigError(`${configPath}: must be a JSON object`);
  }

  assertNoInterpolationSyntax(raw, configPath);

  return raw;
}

/**
 * Reject interpolation syntax in every string of an opaque JSON value, nested
 * objects and arrays included. The diagnostic names the config path only: a
 * `providerOptions` value may be anything, so it is never echoed back.
 */
function assertNoInterpolationSyntax(value: unknown, configPath: string): void {
  if (isString(value)) {
    if (INTERPOLATION_TOKEN_SYNTAX.test(value)) {
      throw new InstanceConfigError(
        `${configPath}: provider options must not contain {env:...}/{path:...} interpolation syntax`,
      );
    }

    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoInterpolationSyntax(item, configPath);
    }

    return;
  }

  if (isRecord(value)) {
    for (const nested of Object.values(value)) {
      assertNoInterpolationSyntax(nested, configPath);
    }
  }
}

function assertValidModelEntry(
  entry: RawModelEntry,
  context: ModelResolutionContext,
): ProviderConfig {
  const { providersById, seenIds } = context;

  // A leading sign names a model role, never a model, so an id carrying it
  // could shadow a role selector. The schema cannot say this in a message
  // that names the entry.
  if (entry.id.startsWith(ROLE_SIGN)) {
    throw new InstanceConfigError(
      `models[${entry.id}].id: must not start with "@" (that sign names a model role)`,
    );
  }

  if (seenIds.has(entry.id)) {
    throw new InstanceConfigError(`models: duplicate model id "${entry.id}"`);
  }

  seenIds.add(entry.id);

  const provider = providersById.get(entry.provider);

  if (!provider) {
    throw new InstanceConfigError(
      `models[${entry.id}].provider: unknown provider id "${entry.provider}" (not defined in providers[])`,
    );
  }

  return provider;
}

function resolveModelEntry(
  entry: RawModelEntry,
  context: ModelResolutionContext,
): SystemModelCatalogEntry {
  const provider = assertValidModelEntry(entry, context);

  // The remaining fields ride along in the spread below: schema-validated
  // shape already guarantees they need no further resolution. Everything the
  // loader resolves or validates itself — billing, raw numerics, the input
  // declaration, the reasoning block, the operator's provider options — plus
  // the two server-only path fields is excluded explicitly, so nothing
  // unresolved or host-path-shaped can reach the resolved entry (and therefore
  // the public catalog).
  const {
    billing: _rawBilling,
    contextWindowTokens: _rawContextWindowTokens,
    compactionThresholdTokens: _rawCompactionThresholdTokens,
    firstTokenTimeoutSeconds: _rawFirstTokenTimeoutSeconds,
    input: _rawInput,
    maxOutputTokens: _rawMaxOutputTokens,
    providerOptions: _rawProviderOptions,
    reasoning: _rawReasoning,
    systemPromptFile: _systemPromptFile,
    toolPromptFiles: _toolPromptFiles,
    ...display
  } = entry;

  return buildModelCatalogEntry(entry, display, context, provider);
}

/** Resolve the execution-critical numeric and reasoning fields of one entry. */
function resolveModelScalars(entry: RawModelEntry, env: NodeJS.ProcessEnv) {
  return {
    reasoning: resolveModelReasoning(entry.id, entry.reasoning),
    contextWindowTokens: resolveContextWindowTokens(
      entry.id,
      entry.contextWindowTokens,
      env,
    ),
    compactionThresholdTokens: resolveOptionalModelNumber(
      entry,
      'compactionThresholdTokens',
      env,
    ),
    maxOutputTokens: resolveOptionalModelNumber(entry, 'maxOutputTokens', env),
    firstTokenTimeoutSeconds: resolveOptionalModelNumber(
      entry,
      'firstTokenTimeoutSeconds',
      env,
    ),
  };
}

/**
 * The schema-validated `models[]` fields that ride straight into the resolved
 * catalog entry: everything the loader resolves itself or must keep out of the
 * entry is omitted here, so the spread below can stay flat.
 */
type ModelDisplayFields = Omit<
  RawModelEntry,
  | 'billing'
  | 'contextWindowTokens'
  | 'compactionThresholdTokens'
  | 'input'
  | 'maxOutputTokens'
  | 'firstTokenTimeoutSeconds'
  | 'providerOptions'
  | 'reasoning'
  | 'systemPromptFile'
  | 'toolPromptFiles'
>;

/** Assemble the resolved catalog entry from its validated parts. */
function buildModelCatalogEntry(
  entry: RawModelEntry,
  display: ModelDisplayFields,
  context: ModelResolutionContext,
  provider: ProviderConfig,
): SystemModelCatalogEntry {
  const { env, promptLoader } = context;

  const {
    reasoning,
    contextWindowTokens,
    compactionThresholdTokens,
    maxOutputTokens,
    firstTokenTimeoutSeconds,
  } = resolveModelScalars(entry, env);

  const prompt = promptLoader.resolve(entry);

  const providerOptions = resolveProviderOptions(entry);

  return {
    ...display,
    source: 'system' as const,
    wire: resolveModelWire(
      provider,
      { kind: 'chat', modelId: entry.providerModelId, wire: entry.wire },
      `models[${entry.id}]`,
    ),
    billing: resolveBillingMode(entry.billing, provider.billing, provider.type),
    contextWindowTokens,
    // The schema enforces the closed set, `text` membership, and uniqueness
    // (vision-media D9); absent resolves to text only. Never checked against
    // the provider.
    input: entry.input ?? ['text'],
    ...prompt,
    ...(compactionThresholdTokens !== undefined && {
      compactionThresholdTokens,
    }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(firstTokenTimeoutSeconds !== undefined && {
      firstTokenTimeoutSeconds,
    }),
    ...(providerOptions !== undefined && { providerOptions }),
    ...(reasoning !== undefined && { reasoning }),
    ...resolveToolPromptFilesEntry(entry.toolPromptFiles),
  };
}

/**
 * The per-tool description overrides for one model, or nothing when the entry
 * declares none — so the field stays absent rather than present-and-undefined.
 */
function resolveToolPromptFilesEntry(
  toolPromptFiles: RawModelEntry['toolPromptFiles'],
): Pick<SystemModelCatalogEntry, 'toolPromptFiles'> | Record<string, never> {
  return toolPromptFiles === undefined ? {} : { toolPromptFiles };
}

/**
 * Resolve `models[]`: the schema guarantees required-field presence and
 * element shape; this resolver owns duplicate-id rejection and the
 * `provider` cross-reference (models[].provider must name a defined
 * providers[].id — not expressible in JSON Schema, which can't reference
 * across sibling arrays).
 */
function resolveModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
  promptLoader: ReturnType<typeof createModelPromptLoader>,
): Array<SystemModelCatalogEntry> {
  const entries = raw?.models ?? [];

  const context: ModelResolutionContext = {
    env,
    providersById,
    promptLoader,
    seenIds: new Set<string>(),
  };

  return entries.map((entry) => resolveModelEntry(entry, context));
}

function resolveFailoverCell(
  cell: RawFailoverCell,
  configPath: string,
  env: NodeJS.ProcessEnv,
): FailoverCell {
  if (cell === 'on' || cell === 'off') return cell;

  const threshold = requireResolvedNumber(
    resolveNumeric({
      configPath,
      present: true,
      raw: cell.switchAfterSeconds,
      builtInDefault: null,
      nullable: false,
      min: 1,
      env,
    }),
    configPath,
  );

  return { switchAfterSeconds: threshold };
}

function resolveFailoverMatrix(
  raw: RawFailoverMatrix | undefined,
  path: string,
  env: NodeJS.ProcessEnv,
): FailoverMatrix {
  const matrix: Partial<
    Record<FailoverOrigin, Partial<Record<FailureGroup, FailoverCell>>>
  > = {};

  for (const origin of ['owner', 'agent'] as const) {
    const groups = raw?.[origin];

    if (groups === undefined) continue;
    const resolvedGroups: Partial<Record<FailureGroup, FailoverCell>> = {};

    for (const group of ['availability', 'access', 'quota'] as const) {
      const cell = groups[group];

      if (cell === undefined) continue;
      resolvedGroups[group] = resolveFailoverCell(
        cell,
        `${path}.${origin}.${group}.switchAfterSeconds`,
        env,
      );
    }

    matrix[origin] = resolvedGroups;
  }

  return matrix;
}

/**
 * Resolve `modelRoles`, preserving file key order. The schema guarantees each
 * role's shape (a closed object with at least one candidate and non-blank
 * strings), so this resolver owns the role-key grammar, the candidate
 * references, and each candidate's effort against the referenced model's
 * declared levels. Candidate `model` and `effort` reach here still
 * uninterpolated, so both resolve through the same token path as `models[].id`
 * before any comparison, and the resolved strings are compared byte-for-byte
 * (never trimmed) against the catalogue id and declared effort levels. A
 * role's primary is its first candidate.
 */

function resolveModelRoles(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  modelsById: ReadonlyMap<string, SystemModelCatalogEntry>,
): Array<ModelRoleConfig> {
  const roles = raw?.modelRoles;

  if (roles === undefined) return [];

  return Object.entries(roles).map(([name, role]) => {
    // The schema deliberately carries no `propertyNames` here: only the
    // loader can name the offending key, which is the whole fix.
    if (!ROLE_NAME_PATTERN.test(name)) {
      throw new InstanceConfigError(
        `modelRoles.${name}: role name must match ${ROLE_NAME_PATTERN.source}`,
      );
    }

    const scope: RoleCandidateScope = {
      name,
      env,
      modelsById,
      seen: new Set<string>(),
    };

    return {
      name,
      candidates: role.candidates.map((candidate, index) =>
        resolveRoleCandidate(candidate, index, scope),
      ),
      ...(role.allowPaidFallback !== undefined && {
        allowPaidFallback: role.allowPaidFallback,
      }),
      ...(role.failover !== undefined && {
        failover: resolveFailoverMatrix(
          role.failover,
          `modelRoles.${name}.failover`,
          env,
        ),
      }),
    };
  });
}

/** One role's candidate resolution state: the role key its messages name, the
 *  environment its `{env:...}` tokens resolve against, the catalogue its
 *  candidates reference, and the models already taken. */
type RoleCandidateScope = {
  readonly name: string;
  readonly env: NodeJS.ProcessEnv;
  readonly modelsById: ReadonlyMap<string, SystemModelCatalogEntry>;
  readonly seen: Set<string>;
};

/** Validate ONE `modelRoles.<name>.candidates[]` item against the resolved
 *  catalogue, recording it in `scope.seen`, and normalize it to a resolved
 *  candidate. Every message names the candidate's own path, or the catalogue
 *  id it matched, never an unresolved or interpolated token value. */
function resolveRoleCandidate(
  candidate: RawModelRoleCandidate,
  index: number,
  scope: RoleCandidateScope,
): ModelRoleCandidate {
  const candidatePath = `modelRoles.${scope.name}.candidates[${index}]`;

  // The schema only validates the token TEXT, so `model` and `effort` still
  // carry `{env:...}` tokens here: both interpolate exactly as `models[].id`
  // does, and only then meet the resolved catalogue. Neither is trimmed after
  // resolution — catalogue ids and provider-native effort tokens are compared
  // byte-exact, so `" edge "` must not name `edge`.
  const modelId = requireByteExactString(
    `${candidatePath}.model`,
    candidate.model,
    scope.env,
  );

  const effort =
    candidate.effort === undefined
      ? undefined
      : requireByteExactString(
          `${candidatePath}.effort`,
          candidate.effort,
          scope.env,
        );

  const model = scope.modelsById.get(modelId);

  if (model === undefined) {
    throw new InstanceConfigError(
      `${candidatePath}.model: does not reference any configured model`,
    );
  }

  if (scope.seen.has(modelId)) {
    throw new InstanceConfigError(
      `${candidatePath}.model: model "${model.id}" already occurs in @${scope.name}`,
    );
  }

  scope.seen.add(modelId);

  if (effort === undefined) {
    return { modelId };
  }

  return {
    modelId,
    effort: requireCandidateEffort(candidatePath, effort, model),
  };
}

/** Check ONE candidate's resolved effort against the referenced model's
 *  declared levels: a byte-exact membership test, since effort values are
 *  PROVIDER-native tokens (add-reasoning-effort). The message names the
 *  candidate path and the catalogue id it matched, never the declared levels. */
function requireCandidateEffort(
  candidatePath: string,
  effort: string,
  model: SystemModelCatalogEntry,
): string {
  if (!model.reasoning?.effortLevels.some((level) => level.value === effort)) {
    throw new InstanceConfigError(
      model.reasoning === undefined
        ? `${candidatePath}.effort: model "${model.id}" declares no reasoning`
        : `${candidatePath}.effort: not a declared effort level of model "${model.id}"`,
    );
  }

  return effort;
}

/** Validate and normalize ONE `effortLevels[]` item — a bare string or a
 *  `{ value, label }` object — mutating `seen` in place to detect a
 *  duplicate `value` across the whole list. Values are passed through
 *  untouched (see `resolveModelReasoning`'s own doc comment); `minLength: 1`
 *  only rejects the empty string, so `trim()` here is the TEST, never a
 *  transformation — a padded-but-nonblank token stays byte-for-byte. */
function resolveEffortLevel(
  modelId: string,
  index: number,
  item: string | { readonly value: string; readonly label: string },
  seen: Set<string>,
): EffortLevel {
  const value = isString(item) ? item : item.value;
  const label = isString(item) ? undefined : item.label;

  if (value.trim() === '') {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.effortLevels[${index}]: must not be blank`,
    );
  }

  if (label !== undefined && label.trim() === '') {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.effortLevels[${index}].label: must not be blank`,
    );
  }

  if (seen.has(value)) {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.effortLevels[${index}]: duplicate value "${value}"`,
    );
  }

  seen.add(value);

  return isString(item)
    ? { value: item }
    : { value: item.value, label: item.label };
}

/**
 * Resolve one entry's `reasoning` block. The schema admits bare strings and
 * `{ value, label }` objects; this normalizes to `{ value, label? }[]` and
 * owns uniqueness / blank / `defaultEffort` membership on `value` — rules
 * JSON Schema cannot express across the mixed item form.
 *
 * Values are passed through untouched — no trimming, casing, sorting, or
 * rewriting. They are opaque provider tokens, and normalizing one here would
 * silently send the provider a value the operator did not configure.
 */
function resolveModelReasoning(
  modelId: string,
  raw: RawModelEntry['reasoning'],
): ModelReasoning | undefined {
  if (raw === undefined) {
    return undefined;
  }

  const seen = new Set<string>();

  const effortLevels = raw.effortLevels.map((item, index) =>
    resolveEffortLevel(modelId, index, item, seen),
  );

  if (!seen.has(raw.defaultEffort)) {
    throw new InstanceConfigError(
      `models[${modelId}].reasoning.defaultEffort: "${raw.defaultEffort}" is not one of effortLevels [${[...seen].join(', ')}]`,
    );
  }

  return {
    effortLevels,
    defaultEffort: raw.defaultEffort,
    cacheInvalidatedByEffortChange: raw.cacheInvalidatedByEffortChange ?? false,
  };
}

/**
 * Resolve `embeddingModels[]` (chat-search-embeddings, design D1): the
 * schema guarantees required-field presence and element shape; this resolver
 * owns duplicate-id rejection and the `provider` cross-reference — the same
 * split `resolveModels` uses, and for the same reason (not expressible in
 * JSON Schema, which can't reference across sibling arrays). Every error
 * names the entry by id and field, never by resolved value.
 */
function resolveEmbeddingModels(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  providersById: ReadonlyMap<string, ProviderConfig>,
): Array<EmbeddingModelCatalogEntry> {
  const entries = raw?.embeddingModels ?? [];
  const seenIds = new Set<string>();

  return entries.map((entry) => {
    if (seenIds.has(entry.id)) {
      throw new InstanceConfigError(
        `embeddingModels: duplicate embedding model id "${entry.id}"`,
      );
    }

    seenIds.add(entry.id);

    const provider = providersById.get(entry.provider);

    if (!provider) {
      throw new InstanceConfigError(
        `embeddingModels[${entry.id}].provider: unknown provider id "${entry.provider}" (not defined in providers[])`,
      );
    }

    const wire = resolveModelWire(
      provider,
      { kind: 'embedding', modelId: entry.providerModelId, wire: entry.wire },
      `embeddingModels[${entry.id}]`,
    );

    // dimensions/id/provider/providerModelId presence+shape are schema-
    // guaranteed; revision/documentPrefix/queryPrefix need no resolution
    // (no {env:}/{path:} interpolation on this entry — same posture as
    // models[]'s display fields) so they ride along in the spread rather
    // than each needing its own presence check.
    return {
      ...entry,
      wire,
      batchSize: entry.batchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE,
      distanceMetric: entry.distanceMetric ?? 'cosine',
    };
  });
}

/**
 * Resolve `search`: per-corpus intended-embedding-model selection (design
 * D6). `chats` is the only corpus this change embeds. Absent -> no intended
 * model, no embedding work (off-by-default).
 */
function resolveSearchConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  embeddingModelIds: ReadonlySet<string>,
): LlameConfig['search'] {
  const chatsEmbeddingModelId = resolveNullableString({
    configPath: 'search.chats.embeddingModelId',
    ...readLeaf(raw?.search, 'chats', 'embeddingModelId'),
    env,
  });

  assertReferencesCatalog(
    'search.chats.embeddingModelId',
    chatsEmbeddingModelId,
    embeddingModelIds,
    'embeddingModels[].id',
  );

  return {
    chats: { embeddingModelId: chatsEmbeddingModelId },
  };
}

/**
 * Boot-time reference integrity for a nullable pointer setting that must name
 * an entry in some other resolved catalog (`search.chats.embeddingModelId`
 * against `embeddingModels[].id`), or startup fails naming the dangling
 * reference. `null` (unset) is always valid — these pointers are optional.
 */
function assertReferencesCatalog(
  configPath: string,
  id: string | null,
  ids: ReadonlySet<string>,
  catalogLabel: string,
): void {
  // Never interpolate the resolved id into the message: these pointers
  // support {env:}/{path:} interpolation like any nullable string setting, so
  // a dangling reference here could otherwise leak a resolved secret value
  // (same discipline as InterpolationError — name the path, never the value).
  if (id !== null && !ids.has(id)) {
    throw new InstanceConfigError(
      `${configPath}: does not reference any configured ${catalogLabel}`,
    );
  }
}

/**
 * Boot-time reference integrity for a nullable model selector
 * (`defaults.selector` / `defaults.titleGenerationSelector`): a set selector
 * names either one `models[].id` or `@` plus a configured model role, or
 * startup fails. `null` (unset) is always valid.
 */
function assertSelectorReferencesCatalog(
  configPath: string,
  selector: string | null,
  modelIds: ReadonlySet<string>,
  roleNames: ReadonlySet<string>,
): void {
  if (selector === null) return;

  const parsed = parseModelSelector(selector);

  const found =
    parsed.kind === 'role'
      ? roleNames.has(parsed.roleName)
      : modelIds.has(parsed.modelId);

  // Same discipline as assertReferencesCatalog: a selector supports
  // {env:}/{path:} interpolation, so name the path, never the value.
  if (!found) {
    throw new InstanceConfigError(
      `${configPath}: does not reference any configured model or model role`,
    );
  }
}
