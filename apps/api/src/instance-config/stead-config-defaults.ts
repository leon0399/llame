import {
  BUILT_IN_WEB_ADAPTERS,
  DEFAULT_DISCOURSE_HOSTS,
  type WebAdapterDefinition,
  type WebAdapterSettings,
  webAdapterDefinitions,
} from '../tools/web-read';
import type { SteadConfig, WebAdapterConfig } from './stead-config';

export { DEFAULT_DISCOURSE_HOSTS };

/** The built-in adapter names, in the order they resolve. */
export function builtInWebAdapterNames(): ReadonlyArray<string> {
  return webAdapterDefinitions().map((definition) => definition.name);
}

/**
 * The enabled adapters in table order; an adapter's id is its name.
 * `settings` holds each adapter's resolved settings, by adapter name.
 * `definitions` defaults to the installed features' adapters, which exist only
 * after install; the static defaults pass the built-in table instead.
 */
export function resolveBuiltInWebAdapters({
  disabled = [],
  settings = {},
  definitions = webAdapterDefinitions(),
}: {
  disabled?: ReadonlyArray<string>;
  settings?: Readonly<Record<string, WebAdapterSettings>>;
  definitions?: ReadonlyArray<WebAdapterDefinition>;
} = {}): Array<WebAdapterConfig> {
  return definitions
    .filter((definition) => !disabled.includes(definition.name))
    .map((definition) => definition.entry(settings[definition.name] ?? {}));
}

/**
 * Built-in defaults (used when the file does not set a
 * key) — the current documented defaults for the migrated run timers.
 */
export const BUILT_IN_DEFAULTS: SteadConfig = {
  credentialStore: { keys: [] },
  credentialReferences: new Map(),
  defaults: {
    selector: null,
    titleGenerationSelector: null,
  },
  failover: {},
  runs: {
    maxOutputTokens: null,
    quotaWaitMaxSeconds: 691_200,
    heartbeatSeconds: 15,
    timeoutSeconds: null,
  },
  http: {
    trustProxy: null,
  },
  db: {
    poolSize: 10,
  },
  tools: {
    allowed: [],
    permissions: {},
    permissionModes: ['default'],
    maxStepsPerRun: null,
    callTimeoutSeconds: 120,
    grep: {
      maxFilesExamined: null,
      maxEntriesListed: null,
      maxBytesRead: null,
      maxFileBytes: null,
    },
    artifacts: { maxBytes: 8_388_608 },
    bash: { backgroundAfterSeconds: 120 },
    jobs: { maxSeconds: 7200, allowUnlimited: false },
    promptFiles: {},
    // The built-in table, not the installed point: the point is empty until
    // features install, and this value is built at module load. The loader
    // resolves the effective set from the point.
    webAdapters: resolveBuiltInWebAdapters({
      definitions: BUILT_IN_WEB_ADAPTERS,
    }),
  },
  mcpServers: {},
  knowledge: {},
  skills: { directories: [] },
  workers: {
    all: {
      runs: 1,
      'search-reindex': 1,
      'sessions-cleanup': 1,
      'search-embed': 1,
    },
    web: {},
  },
  providers: [],
  models: [],
  modelRoles: [],
  embeddingModels: [],
  search: {
    chats: { embeddingModelId: null },
  },
};
