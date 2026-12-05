import { existsSync } from 'node:fs';
import path from 'node:path';
import { type SteadConfig, type RawInstanceConfig } from './stead-config';
import { collectCredentialReferences } from './loader/credential-references';
import { InstanceConfigError } from '@workspace/config-interpolation';
import {
  ConfiguredCredentialCollector,
  recordConfiguredCredentials,
} from './configured-credentials';
import { createModelPromptLoader } from './prompt-loader';
import { assertValidRaw, readRawConfig } from './loader/parse';
import { assertWebAdapterNames } from './loader/web-adapters';
import {
  assertMachineConfiguration,
  resolveRemoteSections,
} from './loader/machines';
import {
  resolveDecisionModels,
  resolveSearchSettings,
} from './loader/search-models';
import {
  resolveCredentialStore,
  resolveDbConfig,
  resolveDefaults,
  resolveHttpConfig,
  resolveRunsConfig,
  resolveWorkerProfiles,
} from './loader/runtime';
import { resolveMcpServers } from './loader/mcp-servers';
import { withOfferedTools } from './loader/offered-tools';
import { resolveFailoverMatrix, resolveModelRoles } from './loader/model-roles';
import {
  resolveKnowledge,
  resolveSkillsConfig,
} from './loader/knowledge-skills';
import { type LoaderContext } from './loader/primitives';
import { resolveProviders } from './loader/providers';
import { resolveModels } from './loader/models';

export { resolvePermissionModes } from './loader/tool-permissions';

const DEFAULT_CONFIG_FILENAME = 'stead.config.jsonc';

const CONFIG_EXTENSIONS = ['.jsonc', '.json', '.yaml', '.yml', '.toml'];

/** The single `stead.config.<ext>` in the API runtime cwd, for any supported
 *  extension; `stead.config.jsonc` when none exists. More than one is
 *  ambiguous and fails. `STEAD_CONFIG_PATH` overrides (D1). */
export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  baseDir = process.cwd(),
): string {
  const override = env.STEAD_CONFIG_PATH?.trim();

  if (override && override.length > 0) return path.resolve(baseDir, override);

  const found = CONFIG_EXTENSIONS.flatMap((ext) => {
    const candidate = path.resolve(baseDir, `stead.config${ext}`);

    return existsSync(candidate) ? [candidate] : [];
  });

  if (found.length > 1) {
    throw new InstanceConfigError(
      `Found multiple config files: ${found.join(', ')}; keep one or set STEAD_CONFIG_PATH.`,
    );
  }

  return found[0] ?? path.resolve(baseDir, DEFAULT_CONFIG_FILENAME);
}

/**
 * Read the config document and run the closed published schema over it, or
 * report no document when the operator configured none.
 */
function readValidatedConfig(env: NodeJS.ProcessEnv) {
  const configPath = resolveConfigPath(env);
  const raw = readRawConfig(configPath);

  if (raw !== undefined) {
    assertWebAdapterNames(raw);
    assertValidRaw(raw, configPath);
  }

  return { configPath, raw };
}

/** Load, validate, interpolate, and apply file > built-in-default precedence (the environment reaches config only via {env:...} tokens in the file). Throws InstanceConfigError on any failure — the only correct response is to abort boot (D6). */
export function loadInstanceConfig(
  env: NodeJS.ProcessEnv = process.env,
): SteadConfig {
  const { configPath, raw } = readValidatedConfig(env);

  const credentials = new ConfiguredCredentialCollector(env);

  const config = buildInstanceConfig(raw, env, configPath, credentials);

  assertMachineConfiguration(config);

  recordConfiguredCredentials(config, credentials.snapshot());

  return config;
}

/**
 * Build the one `SteadConfig` boot publishes from the validated document.
 * Construction has no side effect: `loadInstanceConfig` applies the boot-time
 * machine assertion and credential bookkeeping after it returns.
 */
function buildInstanceConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
  credentials: ConfiguredCredentialCollector,
): SteadConfig {
  const { providers, providersById, models, modelRoles } =
    resolveCatalogAndRoles(raw, env, configPath, credentials);

  // The catalogue resolves first: `tools.grep.rerank` and `webSearch.rerank`
  // name a catalogue id, and that reference is checked while resolving them.
  const decisionModels = resolveDecisionModels(raw, env, providersById);

  const { embeddingModels, rerankModels, search, webSearch, tools } =
    resolveSearchSettings(raw, {
      env,
      credentials,
      providersById,
      models,
      decisionModels,
    });

  const sections = resolveSections(raw, env, configPath, credentials);

  return {
    defaults: resolveDefaults(
      raw,
      env,
      new Set(models.map((model) => model.id)),
      new Set(modelRoles.map((role) => role.name)),
    ),
    ...sections,
    tools: withOfferedTools(raw, tools, { ...sections, webSearch }),
    providers,
    models,
    modelRoles,
    failover: resolveFailoverMatrix(raw?.failover, 'failover', env),
    embeddingModels,
    ...(decisionModels !== undefined && { decisionModels }),
    ...(rerankModels !== undefined && { rerankModels }),
    credentialReferences: collectCredentialReferences(providers),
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

/** The operational sections plus `mcpServers`, which the offered-tool list reads. */
function resolveSections(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  configPath: string,
  credentials: ConfiguredCredentialCollector,
) {
  return {
    ...resolveOperationalSections(raw, env, configPath),
    mcpServers: resolveMcpServers(raw, { env, credentials }),
  };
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
