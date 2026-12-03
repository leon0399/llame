import type { NativeWebAdapterConfig } from '../../../instance-config/stead-config';
import { createArxivAdapter } from './arxiv/adapter';
import { createBlueskyAdapter } from './bluesky/adapter';
import type { WebAdapter } from './contract';
import { createCratesAdapter } from './crates/adapter';
import { createDevtoAdapter } from './devto/adapter';
import { createDiscourseAdapter } from './discourse/adapter';
import { DEFAULT_DISCOURSE_HOSTS } from './discourse/hosts';
import { createDoiAdapter } from './doi/adapter';
import { createGithubAdapter } from './github/adapter';
import { createHackernewsAdapter } from './hackernews/adapter';
import { createHuggingfaceAdapter } from './huggingface/adapter';
import { createLinkedInAdapter } from './linkedin/adapter';
import { createLobstersAdapter } from './lobsters/adapter';
import { createLumaAdapter } from './luma/adapter';
import { createNpmAdapter } from './npm/adapter';
import { createOsvAdapter } from './osv/adapter';
import { createStackexchangeAdapter } from './stackexchange/adapter';
import { createSubstackAdapter } from './substack/adapter';
import { createTelegramAdapter } from './telegram/adapter';
import { createWikipediaAdapter } from './wikipedia/adapter';

type NativeWebAdapterName = NativeWebAdapterConfig['use'];

/** What an operator may give a built-in adapter, once the loader resolved it. */
export type WebAdapterSettings = {
  /** A credential: a whole-value interpolation token, joined to the
   *  redaction set. */
  readonly token?: string;
  /** Canonical lowercase hostnames without a port. */
  readonly hosts?: ReadonlyArray<string>;
};

/** The settings an adapter takes, and how the loader parses each. */
export type WebAdapterSettingKinds = {
  readonly token?: 'secret';
  readonly hosts?: 'hostnames';
};

/**
 * One built-in web adapter. The table below is the only list of them: the
 * names, the defaults, the settings the loader parses, and the factory all
 * derive from it, and every built-in is on unless the operator turns it off.
 */
export type WebAdapterDefinition<
  Name extends NativeWebAdapterName = NativeWebAdapterName,
> = {
  /** The adapter's name in `tools.webAdapters`, and its id. */
  readonly name: Name;
  readonly settings: WebAdapterSettingKinds;
  /** The enabled adapter's entry, from its resolved settings. */
  entry(settings: WebAdapterSettings): NativeWebAdapterConfig;
  create(config: NativeWebAdapterConfig): WebAdapter;
};

function define<Config extends NativeWebAdapterConfig>(spec: {
  readonly name: Config['use'];
  readonly settings?: WebAdapterSettingKinds;
  entry(settings: WebAdapterSettings): Config;
  create(config: Config): WebAdapter;
}): WebAdapterDefinition<Config['use']> {
  const owns = (config: NativeWebAdapterConfig): config is Config =>
    config.use === spec.name;

  return {
    name: spec.name,
    settings: spec.settings ?? {},
    entry: (settings) => spec.entry(settings),
    create(config) {
      if (!owns(config)) {
        throw new Error(
          `web adapter "${spec.name}" cannot be built from a "${config.use}" entry`,
        );
      }

      return spec.create(config);
    },
  };
}

/**
 * Rejects a table that omits a built-in name. Match order is behavior: a
 * source goes to the first enabled adapter that claims it.
 */
function exhaustive<const Table extends ReadonlyArray<WebAdapterDefinition>>(
  table: [NativeWebAdapterName] extends [Table[number]['name']] ? Table : never,
): Table {
  return table;
}

export const BUILT_IN_WEB_ADAPTERS = exhaustive([
  define({
    name: 'github',
    settings: { token: 'secret' },
    entry: ({ token }) =>
      token === undefined
        ? { id: 'github', use: 'github' }
        : { id: 'github', use: 'github', token },
    create: createGithubAdapter,
  }),
  define({
    name: 'bluesky',
    entry: () => ({ id: 'bluesky', use: 'bluesky' }),
    create: createBlueskyAdapter,
  }),
  define({
    name: 'npm',
    entry: () => ({ id: 'npm', use: 'npm' }),
    create: createNpmAdapter,
  }),
  define({
    name: 'huggingface',
    entry: () => ({ id: 'huggingface', use: 'huggingface' }),
    create: createHuggingfaceAdapter,
  }),
  define({
    name: 'arxiv',
    entry: () => ({ id: 'arxiv', use: 'arxiv' }),
    create: createArxivAdapter,
  }),
  define({
    name: 'stackexchange',
    entry: () => ({ id: 'stackexchange', use: 'stackexchange' }),
    create: createStackexchangeAdapter,
  }),
  define({
    name: 'crates',
    entry: () => ({ id: 'crates', use: 'crates' }),
    create: createCratesAdapter,
  }),
  define({
    name: 'hackernews',
    entry: () => ({ id: 'hackernews', use: 'hackernews' }),
    create: createHackernewsAdapter,
  }),
  define({
    name: 'doi',
    entry: () => ({ id: 'doi', use: 'doi' }),
    create: createDoiAdapter,
  }),
  define({
    name: 'discourse',
    settings: { hosts: 'hostnames' },
    entry: ({ hosts = DEFAULT_DISCOURSE_HOSTS }) => ({
      id: 'discourse',
      use: 'discourse',
      hosts,
    }),
    create: createDiscourseAdapter,
  }),
  define({
    name: 'devto',
    entry: () => ({ id: 'devto', use: 'devto' }),
    create: createDevtoAdapter,
  }),
  define({
    name: 'substack',
    entry: () => ({ id: 'substack', use: 'substack' }),
    create: createSubstackAdapter,
  }),
  define({
    name: 'osv',
    entry: () => ({ id: 'osv', use: 'osv' }),
    create: createOsvAdapter,
  }),
  define({
    name: 'wikipedia',
    entry: () => ({ id: 'wikipedia', use: 'wikipedia' }),
    create: createWikipediaAdapter,
  }),
  define({
    name: 'telegram',
    entry: () => ({ id: 'telegram', use: 'telegram' }),
    create: createTelegramAdapter,
  }),
  define({
    name: 'lobsters',
    entry: () => ({ id: 'lobsters', use: 'lobsters' }),
    create: createLobstersAdapter,
  }),
  define({
    name: 'luma',
    entry: () => ({ id: 'luma', use: 'luma' }),
    create: createLumaAdapter,
  }),
  define({
    name: 'linkedin',
    entry: () => ({ id: 'linkedin', use: 'linkedin' }),
    create: createLinkedInAdapter,
  }),
]);

export { DEFAULT_DISCOURSE_HOSTS };
