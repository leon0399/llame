import {
  DEFAULT_DISCOURSE_HOSTS,
  type WebAdapterSettings,
  webAdapterDefinitions,
} from '../web/web-adapter-settings';
import type { SteadConfig, WebAdapterConfig } from './stead-config';

export { DEFAULT_DISCOURSE_HOSTS };

/** The built-in adapter names, in the order they resolve. */
export function builtInWebAdapterNames(): ReadonlyArray<string> {
  return webAdapterDefinitions().map((definition) => definition.name);
}

/**
 * The enabled adapters in table order; an adapter's id is its name.
 * `settings` holds each adapter's resolved settings, by adapter name. The
 * adapters are the installed features', which exist only after install.
 */
export function resolveBuiltInWebAdapters({
  disabled = [],
  settings = {},
}: {
  disabled?: ReadonlyArray<string>;
  settings?: Readonly<Record<string, WebAdapterSettings>>;
} = {}): Array<WebAdapterConfig> {
  return webAdapterDefinitions()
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
    // The effective set resolves from the installed point, which is empty
    // until features install, and this value is built at module load.
    webAdapters: [],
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
