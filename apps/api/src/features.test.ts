import { describe, expect, it } from 'vitest';

import { BUILT_IN_FEATURES } from './features';
import { registeredTools } from './features/registry';

describe('BUILT_IN_FEATURES', () => {
  it('advertises the built-in tools in the order the harness always has', () => {
    expect(registeredTools().map(({ id }) => id)).toEqual([
      'read',
      'edit',
      'write',
      'grep',
      'bash',
      'stop',
      'wait',
      'enter_workspace',
      'exit_workspace',
      'search_conversations',
      'knowledge_search',
      'web_search',
    ]);
  });

  it('lists each feature once', () => {
    const ids = BUILT_IN_FEATURES.map(({ id }) => id);

    expect(new Set(ids).size).toBe(ids.length);
  });
});
