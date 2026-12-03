import { defineExtensionPoint } from '../../../features/extension-point';
import { contributionsTo } from '../../../features/registry';
import type { NativeWebAdapterConfig } from '../../../instance-config/stead-config';
import type { WebAdapter } from './contract';

export type NativeWebAdapterName = NativeWebAdapterConfig['use'];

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
 * One built-in web adapter. Features contribute them to `WEB_ADAPTER_POINT`:
 * the names, the defaults, the settings the loader parses, and the factory all
 * derive from the contributions, and every built-in is on unless the operator
 * turns it off.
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

/** A name is the adapter's id in `tools.webAdapters`, so it cannot repeat. */
function assertUniqueNames(
  definitions: ReadonlyArray<WebAdapterDefinition>,
): void {
  const names = new Set<string>();

  for (const { name } of definitions) {
    if (names.has(name)) {
      throw new Error(
        `Web adapter registration failed: duplicate name "${name}".`,
      );
    }

    names.add(name);
  }
}

/**
 * Where features add the built-in web adapters. Match order is behavior: a
 * source goes to the first enabled adapter that claims it, so the order the
 * features list them is the order they match.
 */
export const WEB_ADAPTER_POINT = defineExtensionPoint<WebAdapterDefinition>(
  'web-adapters',
  { validate: assertUniqueNames },
);

/** Read at call time: the features install at the process entry, after this
 * module loads. */
export function webAdapterDefinitions(): ReadonlyArray<WebAdapterDefinition> {
  return contributionsTo(WEB_ADAPTER_POINT);
}
