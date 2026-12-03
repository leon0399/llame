import { describe, expect, it, vi } from 'vitest';

import type { LocatorIdentity } from '../locators/locator-spelling';
import type { LocatorReader } from './locator-reader';

// The setup file installs the built-ins, so this loads fresh modules.
async function install(
  identities: ReadonlyArray<LocatorIdentity>,
  readers: ReadonlyArray<LocatorReader>,
) {
  vi.resetModules();

  const [point, feature, features, identity, reader] = await Promise.all([
    import('../features/extension-point.js'),
    import('../features/feature.js'),
    import('../features/registry.js'),
    import('../locators/locator-identity.js'),
    import('./locator-reader.js'),
  ]);

  features.installFeatures([
    feature.defineFeature({
      id: 'test',
      contributes: [
        ...readers.map((contributed) =>
          point.contribute(reader.LOCATOR_READER_POINT, contributed),
        ),
        ...identities.map((contributed) =>
          point.contribute(identity.LOCATOR_IDENTITY_POINT, contributed),
        ),
      ],
    }),
  ]);
}

const fake = (scheme: string): LocatorIdentity => ({
  schemes: [scheme],
  parse: () => undefined,
});

const readerOf = (identity: LocatorIdentity): LocatorReader => ({
  identity,
  read: () => Promise.reject(new Error('not read')),
});

describe('locator readers', () => {
  it('install when each names a registered identity', async () => {
    const zz = fake('zz');

    await expect(install([zz], [readerOf(zz)])).resolves.toBeUndefined();
  });

  it('fail install on a reader whose identity nobody contributed', async () => {
    await expect(install([], [readerOf(fake('zz'))])).rejects.toThrow(
      /unregistered scheme "zz"/u,
    );
  });

  it('fail install on a grammar with two readers', async () => {
    const zz = fake('zz');

    await expect(install([zz], [readerOf(zz), readerOf(zz)])).rejects.toThrow(
      /"zz" has two readers/u,
    );
  });
});
