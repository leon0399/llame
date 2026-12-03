import { type SteadConfig, type RawInstanceConfig } from '../stead-config';
import { BUILT_IN_DEFAULTS } from '../stead-config-defaults';
import { InstanceConfigError } from '@workspace/config-interpolation';
import { ConfiguredCredentialCollector } from '../configured-credentials';
import { RUN_EXECUTION_CEILING_SECONDS } from '../../runs/run-queues';
import { isString } from '@workspace/runtime-safety';
import {
  CredentialKeyError,
  parseCredentialKeys,
} from '../../credential-store/credential-keys';
import {
  readLeaf,
  requireNonBlankString,
  requireResolvedNumber,
  resolveNullableString,
  resolveNumeric,
} from './primitives';
import { assertSelectorReferencesCatalog } from './model-roles';

/** `defaults.selector`/`defaults.titleGenerationSelector`, cross-checked
 *  against the already-resolved model catalog and model roles. */
export function resolveDefaults(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  modelIds: ReadonlySet<string>,
  roleNames: ReadonlySet<string>,
): SteadConfig['defaults'] {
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

export function resolveRunsConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): SteadConfig['runs'] {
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

export function resolveHttpConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): SteadConfig['http'] {
  return {
    trustProxy: resolveNullableString({
      configPath: 'http.trustProxy',
      ...readLeaf(raw, 'http', 'trustProxy'),
      env,
    }),
  };
}

export function resolveDbConfig(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
): SteadConfig['db'] {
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

export function resolveCredentialStore(
  raw: RawInstanceConfig | undefined,
  env: NodeJS.ProcessEnv,
  credentials: ConfiguredCredentialCollector,
): SteadConfig['credentialStore'] {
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
export function resolveWorkerProfiles(raw: RawInstanceConfig | undefined) {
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
