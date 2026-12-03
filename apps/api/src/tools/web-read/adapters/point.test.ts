import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebAdapterDefinition } from './point';

// The setup file installs the built-ins, so each test loads fresh modules.
async function fresh() {
  vi.resetModules();

  const [point, feature, features, adapters, definitions] = await Promise.all([
    import('../../../features/extension-point.js'),
    import('../../../features/feature.js'),
    import('../../../features/registry.js'),
    import('./point.js'),
    import('./definitions.js'),
  ]);

  const [github, bluesky] = definitions.BUILT_IN_WEB_ADAPTERS;

  const install = (
    ...contributed: ReadonlyArray<ReadonlyArray<WebAdapterDefinition>>
  ) => {
    features.installFeatures(
      contributed.map((list, index) =>
        feature.defineFeature({
          id: `f${String(index)}`,
          contributes: list.map((definition) =>
            point.contribute(adapters.WEB_ADAPTER_POINT, definition),
          ),
        }),
      ),
    );
  };

  return { adapters, github, install, bluesky };
}

describe('web adapter extension point', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('lists adapters in feature order', async () => {
    const { adapters, github, install, bluesky } = await fresh();

    install([bluesky], [github]);

    expect(adapters.webAdapterDefinitions().map(({ name }) => name)).toEqual([
      'bluesky',
      'github',
    ]);
  });

  it('fails the install on a duplicate name across features', async () => {
    const { github, install } = await fresh();

    expect(() => {
      install([github], [github]);
    }).toThrow('duplicate name "github"');
  });

  it('throws from the reader before install', async () => {
    const { adapters } = await fresh();

    expect(() => adapters.webAdapterDefinitions()).toThrow('not installed');
  });
});
