import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Tool } from './types';

function tool(id: string): Tool {
  return {
    id,
    description: id,
    classification: 'read_only',
    inputSchema: { type: 'object' },
    execute: () => ({ status: 'success' }),
  };
}

// The setup file installs the built-ins, so each test loads fresh modules.
async function fresh() {
  vi.resetModules();

  const [point, feature, features, registry] = await Promise.all([
    import('../features/extension-point.js'),
    import('../features/feature.js'),
    import('../features/registry.js'),
    import('./registry.js'),
  ]);

  const install = (...contributed: ReadonlyArray<Array<Tool>>) => {
    features.installFeatures(
      contributed.map((tools, index) =>
        feature.defineFeature({
          id: `f${String(index)}`,
          contributes: tools.map((value) =>
            point.contribute(registry.TOOL_POINT, value),
          ),
        }),
      ),
    );
  };

  return { install, registry };
}

describe('tool extension point', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('lists tools in feature order and serves them by id', async () => {
    const { install, registry } = await fresh();

    install([tool('one'), tool('two')], [tool('three')]);

    expect(registry.registeredTools().map(({ id }) => id)).toEqual([
      'one',
      'two',
      'three',
    ]);
    expect(registry.registeredTool('two')?.id).toBe('two');
    expect(registry.registeredTool('missing')).toBeUndefined();
    expect(registry.toolRegistry().get('three')?.id).toBe('three');
  });

  it('fails the install on a duplicate tool id across features', async () => {
    const { install } = await fresh();

    expect(() => {
      install([tool('read')], [tool('read')]);
    }).toThrow('duplicate id "read"');
  });

  it('fails the install on the reserved mcp__ prefix', async () => {
    const { install } = await fresh();

    expect(() => {
      install([tool('mcp__x__y')]);
    }).toThrow(/reserved.*mcp__/);
  });

  it('fails the install on an id outside the provider-safe grammar', async () => {
    const { install } = await fresh();

    expect(() => {
      install([tool('search.docs')]);
    }).toThrow('invalid id "search.docs"');
  });

  it('throws from the readers before install', async () => {
    const { registry } = await fresh();

    expect(() => registry.registeredTools()).toThrow('not installed');
    expect(() => registry.registeredTool('read')).toThrow('not installed');
  });
});
