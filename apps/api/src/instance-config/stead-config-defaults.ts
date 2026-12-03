import {
  BUILT_IN_WEB_ADAPTER_NAMES,
  type SteadConfig,
  type WebAdapterConfig,
} from './stead-config';

/** Public forums verified to serve topic JSON keylessly. */
export const DEFAULT_DISCOURSE_HOSTS: ReadonlyArray<string> = [
  'meta.discourse.org',
  'community.openai.com',
  'forum.cursor.com',
  'community.vercel.com',
  'community.n8n.io',
  'forum.langchain.com',
  'discuss.huggingface.co',
  'discuss.pytorch.org',
  'discuss.ray.io',
  'discuss.streamlit.io',
  'forums.developer.nvidia.com',
  'users.rust-lang.org',
  'internals.rust-lang.org',
  'discuss.python.org',
  'forums.swift.org',
  'discuss.kotlinlang.org',
  'discourse.julialang.org',
  'discuss.ocaml.org',
  'discourse.haskell.org',
  'forum.golangbridge.org',
  'discourse.llvm.org',
  'forum.djangoproject.com',
  'discuss.gradle.org',
  'forum.godotengine.org',
  'forum.babylonjs.com',
  'forum.sublimetext.com',
  'forum.obsidian.md',
  'discourse.nixos.org',
  'discussion.fedoraproject.org',
  'discourse.ubuntu.com',
  'discourse.gnome.org',
  'discuss.kde.org',
  'forum.manjaro.org',
  'discuss.linuxcontainers.org',
  'discourse.mozilla.org',
  'community.fly.io',
  'community.grafana.com',
  'discuss.elastic.co',
  'discuss.circleci.com',
  'discuss.dgraph.io',
  'community.letsencrypt.org',
  'community.home-assistant.io',
  'community.bitwarden.com',
  'discuss.privacyguides.net',
  'forum.syncthing.net',
  'forum.restic.net',
];

/** The enabled built-in adapters in code order; an adapter's id is its name. */
export function resolveBuiltInWebAdapters({
  disabled = [],
  githubToken,
  discourseHosts = DEFAULT_DISCOURSE_HOSTS,
}: {
  disabled?: ReadonlyArray<string>;
  githubToken?: string;
  discourseHosts?: ReadonlyArray<string>;
} = {}): Array<WebAdapterConfig> {
  const adapters = new Array<WebAdapterConfig>();

  for (const name of BUILT_IN_WEB_ADAPTER_NAMES) {
    if (disabled.includes(name)) continue;

    switch (name) {
      case 'github':
        adapters.push(
          githubToken === undefined
            ? { id: name, use: name }
            : { id: name, use: name, token: githubToken },
        );
        break;
      case 'discourse':
        adapters.push({ id: name, use: name, hosts: discourseHosts });
        break;
      default:
        adapters.push({ id: name, use: name });
    }
  }

  return adapters;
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
    webAdapters: resolveBuiltInWebAdapters(),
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
