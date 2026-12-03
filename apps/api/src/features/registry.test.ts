import { beforeEach, describe, expect, it, vi } from 'vitest';

// The setup file installs the built-ins into the shared registry module, so
// each test loads fresh modules.
async function fresh() {
  vi.resetModules();

  const [points, features, registry] = await Promise.all([
    import('./extension-point.js'),
    import('./feature.js'),
    import('./registry.js'),
  ]);

  return { ...points, ...features, ...registry };
}

describe('installFeatures', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('orders each point by feature, then declaration', async () => {
    const {
      contribute,
      contributionsTo,
      defineExtensionPoint,
      defineFeature,
      installFeatures,
    } = await fresh();

    const letters = defineExtensionPoint<string>('letters');
    const numbers = defineExtensionPoint<number>('numbers');

    installFeatures([
      defineFeature({
        id: 'a',
        contributes: [
          contribute(letters, 'x'),
          contribute(numbers, 1),
          contribute(letters, 'y'),
        ],
      }),
      defineFeature({ id: 'none', contributes: [] }),
      defineFeature({
        id: 'b',
        contributes: [contribute(letters, 'z'), contribute(numbers, 2)],
      }),
    ]);

    expect(contributionsTo(letters)).toEqual(['x', 'y', 'z']);
    expect(contributionsTo(numbers)).toEqual([1, 2]);
  });

  it('reads an installed point nobody contributed to as empty', async () => {
    const { contributionsTo, defineExtensionPoint, installFeatures } =
      await fresh();

    const unused = defineExtensionPoint<string>('unused');

    installFeatures([]);

    expect(contributionsTo(unused)).toEqual([]);
  });

  it('throws from the accessor before install', async () => {
    const { contributionsTo, defineExtensionPoint } = await fresh();

    expect(() => contributionsTo(defineExtensionPoint<string>('p'))).toThrow(
      'not installed',
    );
  });

  it('refuses a second install and freezes what it read', async () => {
    const {
      contribute,
      contributionsTo,
      defineExtensionPoint,
      defineFeature,
      installFeatures,
    } = await fresh();

    const point = defineExtensionPoint<string>('p');

    installFeatures([
      defineFeature({ id: 'a', contributes: [contribute(point, 'x')] }),
    ]);

    expect(() => installFeatures([])).toThrow('already installed');
    expect(Object.isFrozen(contributionsTo(point))).toBe(true);
  });

  it('rejects a duplicate feature id', async () => {
    const { defineFeature, installFeatures } = await fresh();

    expect(() =>
      installFeatures([
        defineFeature({ id: 'a', contributes: [] }),
        defineFeature({ id: 'a', contributes: [] }),
      ]),
    ).toThrow('duplicate id "a"');
  });

  it('rejects an unknown dependency and accepts an installed one', async () => {
    const { defineFeature, installFeatures } = await fresh();

    expect(() =>
      installFeatures([
        defineFeature({ id: 'a', dependsOn: ['missing'], contributes: [] }),
      ]),
    ).toThrow('"a" depends on unknown feature "missing"');
    expect(() =>
      installFeatures([
        defineFeature({ id: 'a', dependsOn: ['b'], contributes: [] }),
        defineFeature({ id: 'b', contributes: [] }),
      ]),
    ).not.toThrow();
  });

  it('rejects a second point with the same id', async () => {
    const { defineExtensionPoint } = await fresh();

    defineExtensionPoint<string>('p');

    expect(() => defineExtensionPoint<number>('p')).toThrow('already defined');
  });

  it('lets a point validate against another point before either is frozen', async () => {
    const { contribute, defineExtensionPoint, defineFeature, installFeatures } =
      await fresh();

    const known = defineExtensionPoint<string>('known');

    const uses = defineExtensionPoint<string>('uses', {
      validate: (values) => {
        for (const value of values) {
          if (!known.staged().includes(value))
            throw new Error(`unknown ${value}`);
        }
      },
    });

    expect(() =>
      installFeatures([
        defineFeature({ id: 'a', contributes: [contribute(uses, 'x')] }),
        defineFeature({ id: 'b', contributes: [contribute(known, 'x')] }),
      ]),
    ).not.toThrow();
  });

  it('rejects a contribution another point never received', async () => {
    const { contribute, defineExtensionPoint, defineFeature, installFeatures } =
      await fresh();

    const known = defineExtensionPoint<string>('known');

    const uses = defineExtensionPoint<string>('uses', {
      validate: (values) => {
        for (const value of values) {
          if (!known.staged().includes(value))
            throw new Error(`unknown ${value}`);
        }
      },
    });

    expect(() =>
      installFeatures([
        defineFeature({ id: 'a', contributes: [contribute(uses, 'x')] }),
      ]),
    ).toThrow('unknown x');
  });

  it('lets a point reject its own contributions and stays uninstalled', async () => {
    const {
      contribute,
      contributionsTo,
      defineExtensionPoint,
      defineFeature,
      installFeatures,
    } = await fresh();

    const point = defineExtensionPoint<string>('p', {
      validate: (values) => {
        if (values.includes('bad')) throw new Error('bad value');
      },
    });

    const other = defineExtensionPoint<string>('other');

    expect(() =>
      installFeatures([
        defineFeature({
          id: 'a',
          contributes: [contribute(other, 'x'), contribute(point, 'bad')],
        }),
      ]),
    ).toThrow('bad value');
    expect(() => contributionsTo(point)).toThrow('not installed');

    installFeatures([
      defineFeature({ id: 'a', contributes: [contribute(point, 'ok')] }),
    ]);

    expect(contributionsTo(point)).toEqual(['ok']);
    expect(contributionsTo(other)).toEqual([]);
  });
});
