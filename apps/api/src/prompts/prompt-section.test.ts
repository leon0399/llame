import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PromptSection } from './prompt-section';

// The setup file installs the built-ins, so each test loads fresh modules.
async function fresh() {
  vi.resetModules();

  const [point, feature, features, sections] = await Promise.all([
    import('../features/extension-point.js'),
    import('../features/feature.js'),
    import('../features/registry.js'),
    import('./prompt-section.js'),
  ]);

  const install = (
    ...contributed: ReadonlyArray<ReadonlyArray<PromptSection>>
  ) => {
    features.installFeatures(
      contributed.map((list, index) =>
        feature.defineFeature({
          id: `f${String(index)}`,
          contributes: list.map((section) =>
            point.contribute(sections.PROMPT_SECTION_POINT, section),
          ),
        }),
      ),
    );
  };

  return { sections, install };
}

const section = (overrides: Partial<PromptSection> = {}): PromptSection => ({
  key: 'engines',
  itemFields: { entries: new Set(['id']) },
  data: () => ({ entries: [{ id: 'one' }] }),
  ...overrides,
});

describe('prompt section extension point', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('fails the install on a duplicate key across features', async () => {
    const { install } = await fresh();

    expect(() => {
      install([section()], [section()]);
    }).toThrow('duplicate key "engines"');
  });

  it.each(['model', 'context', 'user', 'skills', 'tools'])(
    'fails the install on the core key %s',
    async (key) => {
      const { install } = await fresh();

      expect(() => {
        install([section({ key })]);
      }).toThrow(`key "${key}" is a core prompt path`);
    },
  );

  it.each(['', 'a.b', 'a b', '1a', 'a-b', 'constructor', '__proto__'])(
    'fails the install on the key %j that is not an identifier',
    async (key) => {
      const { install } = await fresh();

      expect(() => {
        install([section({ key })]);
      }).toThrow('is not an identifier');
    },
  );

  it('fails the install on an empty collection', async () => {
    const { install } = await fresh();

    expect(() => {
      install([section({ itemFields: {} })]);
    }).toThrow('declares no collection');
  });

  it('fails the install on a collection without item fields', async () => {
    const { install } = await fresh();

    expect(() => {
      install([section({ itemFields: { entries: new Set() } })]);
    }).toThrow('"engines.entries" declares no item field');
  });

  it('fails the install on a collection or field that is not an identifier', async () => {
    const { install } = await fresh();

    expect(() => {
      install([section({ itemFields: { 'a.b': new Set(['id']) } })]);
    }).toThrow('collection of "engines" "a.b" is not an identifier');
  });

  it('fails the install on an item field that is not an identifier', async () => {
    const { install } = await fresh();

    expect(() => {
      install([section({ itemFields: { entries: new Set(['a b']) } })]);
    }).toThrow('item field of "engines.entries" "a b" is not an identifier');
  });
});
