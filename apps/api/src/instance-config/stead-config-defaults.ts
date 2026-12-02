import type { SteadConfig } from './stead-config';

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
