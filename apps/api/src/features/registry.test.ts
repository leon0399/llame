import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Tool } from '../tools/types';
import { defineFeature } from './feature';

function tool(id: string): Tool {
  return {
    id,
    description: id,
    classification: 'read_only',
    inputSchema: { type: 'object' },
    execute: () => ({ status: 'success' }),
  };
}

// The setup file installs the built-ins into the shared registry module, so
// each test loads a fresh one.
async function freshRegistry() {
  vi.resetModules();

  return import('./registry.js');
}

describe('installFeatures', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('lists tools in feature order, then tool order', async () => {
    const { installFeatures, registeredTools, registeredTool } =
      await freshRegistry();

    installFeatures([
      defineFeature({ id: 'a', tools: [tool('one'), tool('two')] }),
      defineFeature({ id: 'none' }),
      defineFeature({ id: 'b', tools: [tool('three')] }),
    ]);

    expect(registeredTools().map(({ id }) => id)).toEqual([
      'one',
      'two',
      'three',
    ]);
    expect(registeredTool('two')?.id).toBe('two');
    expect(registeredTool('missing')).toBeUndefined();
  });

  it('rejects a duplicate feature id', async () => {
    const { installFeatures } = await freshRegistry();

    expect(() =>
      installFeatures([defineFeature({ id: 'a' }), defineFeature({ id: 'a' })]),
    ).toThrow('duplicate id "a"');
  });

  it('rejects a duplicate tool id across features', async () => {
    const { installFeatures } = await freshRegistry();

    expect(() =>
      installFeatures([
        defineFeature({ id: 'a', tools: [tool('read')] }),
        defineFeature({ id: 'b', tools: [tool('read')] }),
      ]),
    ).toThrow('duplicate tool id "read"');
  });

  it('rejects the reserved mcp__ prefix', async () => {
    const { installFeatures } = await freshRegistry();

    expect(() =>
      installFeatures([defineFeature({ id: 'a', tools: [tool('mcp__x__y')] })]),
    ).toThrow('reserved mcp__ namespace');
  });

  it('throws from every accessor before install', async () => {
    const { registeredTools, registeredTool } = await freshRegistry();

    expect(() => registeredTools()).toThrow('not installed');
    expect(() => registeredTool('read')).toThrow('not installed');
  });

  it('refuses a second install and freezes the list', async () => {
    const { installFeatures, registeredTools } = await freshRegistry();

    installFeatures([defineFeature({ id: 'a', tools: [tool('one')] })]);

    expect(() => installFeatures([])).toThrow('already installed');
    expect(Object.isFrozen(registeredTools())).toBe(true);
  });

  it('keeps a failed install uninstalled', async () => {
    const { installFeatures, registeredTools } = await freshRegistry();

    expect(() =>
      installFeatures([defineFeature({ id: 'a', tools: [tool('mcp__x')] })]),
    ).toThrow('reserved mcp__ namespace');
    expect(() => registeredTools()).toThrow('not installed');
  });
});
