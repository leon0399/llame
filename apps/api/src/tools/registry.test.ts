import { searchConversationsTool } from './search-conversations';
import { webSearchTool } from './web-search/tool';
import { knowledgeSearchTool } from '../knowledge/search/knowledge-tools';
import {
  buildRegistry,
  interruptFateOf,
  resolveAdvertisedTools,
  toolRegistry,
} from './registry';
import { matchesAllowedToolId } from './tool-id';
import { type Tool, type ToolContext } from './types';
import { createWorkspaceRootCell } from '../machines/workspace-path';
import { bindOwnerRunner } from '../db/tenant-db.service';

describe('tool registry', () => {
  it('registers all code-owned read-only tools', () => {
    expect(toolRegistry().get('search_conversations')).toBe(
      searchConversationsTool,
    );
    expect(toolRegistry().get('web_search')).toBe(webSearchTool);
    expect(toolRegistry().get('knowledge_search')).toBe(knowledgeSearchTool);
    expect(searchConversationsTool.classification).toBe('read_only');
    expect(webSearchTool.classification).toBe('read_only');
    expect(knowledgeSearchTool.classification).toBe('read_only');
  });
  it('does not register or advertise the retired conversation_read id', () => {
    expect(toolRegistry().has('conversation_read')).toBe(false);
    expect(resolveAdvertisedTools(new Set(['conversation_read']))).toEqual([]);
    expect(resolveAdvertisedTools(['conversation_*'])).toEqual([]);
  });

  it('does not advertise an MCP tool hidden by an exclusion rule', () => {
    const tool = (id: string): Tool => ({
      ...searchConversationsTool,
      id,
      classification: 'unverified',
    });

    expect(
      resolveAdvertisedTools(
        ['mcp__web__*', '!mcp__web__danger'],
        [tool('mcp__web__danger'), tool('mcp__web__safe')],
      ).map(({ id }) => id),
    ).toEqual(['mcp__web__safe']);
  });

  it('keeps the static registry immutable while allowlisting Knowledge ids', () => {
    expect(resolveAdvertisedTools(new Set(['knowledge_search']))).toEqual([
      knowledgeSearchTool,
    ]);
    expect(toolRegistry().get('knowledge_search')).toBe(knowledgeSearchTool);
  });
});

describe('registry startup validation (fail loud, not at call time)', () => {
  // Tests the REAL buildRegistry (exported from registry.ts), not a hand
  // copy — a future edit to the real function's error message/order is
  // caught here, not silently drifted from.
  it('rejects an unclassified tool at startup', () => {
    const unclassified = {
      ...searchConversationsTool,
      id: 'no_classification',
      classification: undefined,
    };

    expect(() => buildRegistry([unclassified])).toThrow(/no classification/);
  });

  it.each([null, '', 'not_a_classification'])(
    'rejects invalid classification %j at startup',
    (classification) => {
      const invalid = {
        ...searchConversationsTool,
        id: 'invalid_classification',
        classification,
      };

      expect(() => buildRegistry([invalid])).toThrow(/classification/);
    },
  );
  it('accepts the unverified classification for a classified tool', () => {
    const mcpAdapter = {
      ...searchConversationsTool,
      id: 'remote_adapter',
      classification: 'unverified' as const,
    };

    expect(buildRegistry([mcpAdapter]).get(mcpAdapter.id)).toBe(mcpAdapter);
  });

  it('rejects a duplicate tool id at startup, naming it', () => {
    const dup = { ...searchConversationsTool };
    expect(() => buildRegistry([searchConversationsTool, dup])).toThrow(
      /duplicate id "search_conversations"/,
    );
  });

  it('rejects an id outside the shared provider-safe grammar', () => {
    const invalid = { ...searchConversationsTool, id: 'search.docs' };
    expect(() => buildRegistry([invalid])).toThrow(/invalid id/);
  });

  it('rejects code-owned ids in the reserved MCP namespace', () => {
    const reserved = {
      ...searchConversationsTool,
      id: 'mcp__web__search',
    };

    expect(() => buildRegistry([reserved])).toThrow(/reserved.*mcp__/i);
  });
});

describe('resolveAdvertisedTools (fail-closed source and allowlist gate)', () => {
  it('default (empty allowlist) advertises nothing', () => {
    expect(resolveAdvertisedTools(new Set())).toEqual([]);
  });

  it('advertises an allowlisted read_only tool', () => {
    const available = resolveAdvertisedTools(new Set(['search_conversations']));
    expect(available.map((t) => t.id)).toEqual(['search_conversations']);
  });

  it('does not advertise a non-read_only tool even if allowlisted', () => {
    const writeTool: Tool = {
      ...searchConversationsTool,
      id: 'write_something',
      classification: 'write_low_risk',
    };

    expect(
      resolveAdvertisedTools(new Set(['write_something']), [writeTool]),
    ).toEqual([]);
  });
  it('does not advertise an unverified non-MCP id without a host capability', () => {
    const unverifiedTool: Tool = {
      ...searchConversationsTool,
      id: 'remote_adapter',
      classification: 'unverified',
    };

    expect(
      resolveAdvertisedTools(new Set(['remote_adapter']), [unverifiedTool]),
    ).toEqual([]);
  });
  it('uses the MCP namespace before accepting unverified tools', () => {
    const mcpTool: Tool = {
      ...searchConversationsTool,
      id: 'mcp__web__search',
      classification: 'unverified',
    };

    const otherTool: Tool = {
      ...searchConversationsTool,
      id: 'remote_adapter',
      classification: 'unverified',
    };

    const wrongMcpTool: Tool = {
      ...searchConversationsTool,
      id: 'mcp__web__wrong',
      classification: 'read_only',
    };

    expect(
      resolveAdvertisedTools(
        [mcpTool.id, otherTool.id, wrongMcpTool.id],
        [mcpTool, otherTool, wrongMcpTool],
      ).map((tool) => tool.id),
    ).toEqual([mcpTool.id]);
  });

  it('does not advertise a registered tool absent from the allowlist', () => {
    expect(resolveAdvertisedTools(new Set(['something_else']))).toEqual([]);
  });

  it('matches a namespace wildcard by exact, case-sensitive id prefix without crossing server boundaries', () => {
    const webTool = {
      ...searchConversationsTool,
      id: 'mcp__web__search',
      classification: 'unverified' as const,
    };

    const webExtraTool = {
      ...searchConversationsTool,
      id: 'mcp__webExtra__search',
      classification: 'unverified' as const,
    };

    expect(
      resolveAdvertisedTools(new Set(['mcp__web__*']), [
        webTool,
        webExtraTool,
      ]).map((tool) => tool.id),
    ).toEqual(['mcp__web__search']);
  });
  it('retains a candidate once when exact and namespace permissions overlap', () => {
    const tool = {
      ...searchConversationsTool,
      id: 'mcp__web__search',
      classification: 'unverified' as const,
    };

    expect(
      resolveAdvertisedTools(new Set(['mcp__web__*', tool.id]), [tool]),
    ).toEqual([tool]);
  });

  it('matches the raw allowlist array without parsing candidate ids or folding case', () => {
    expect(
      matchesAllowedToolId('mcp__web__search', ['mcp__web__*'], false),
    ).toBe(true);
    expect(
      matchesAllowedToolId('mcp__webExtra__search', ['mcp__web__*'], false),
    ).toBe(false);
    expect(
      matchesAllowedToolId('mcp__Web__search', ['mcp__web__*'], false),
    ).toBe(false);
    expect(
      matchesAllowedToolId(
        'search_conversations',
        ['search_conversations'],
        false,
      ),
    ).toBe(true);
  });
});

describe('interrupt fate (run-steering D7)', () => {
  const context: ToolContext = {
    userId: 'owner',
    chatId: 'chat',
    configuredCredentials: [],
    ownerDb: bindOwnerRunner(
      {
        runAs: () => {
          throw new Error('Fate selection must not access the database');
        },
      },
      'owner',
    ),
  };

  /** The Machine this process hosts is also `machines.default`. */
  const hostContext: ToolContext = {
    ...context,
    localMachine: 'host-a',
    defaultMachine: 'host-a',
  };

  const fateOfId = (id: string, target: ToolContext = hostContext) => {
    const tool = toolRegistry().get(id);

    if (tool === undefined) throw new Error(`Tool "${id}" is not registered.`);

    return interruptFateOf(tool, { command: 'true' }, target);
  };

  it('backgrounds host bash and cancels read-only tools on interrupt', () => {
    expect(fateOfId('bash')).toBe('background');
    expect(fateOfId('read')).toBe('cancel');
    expect(fateOfId('grep')).toBe('cancel');
    expect(fateOfId('web_search')).toBe('cancel');
  });

  it('cancels bash when no Machine is configured to run it', () => {
    // No Workspace, no `machines.default`, no `machines.local`: the call has no
    // Machine to run on, so it never becomes a job.
    expect(fateOfId('bash', context)).toBe('cancel');
  });

  it.each([
    { cwd: 'ssh://build/work', root: undefined },
    { cwd: 'machine://build/work', root: undefined },
    { cwd: undefined, root: 'machine://build/work' },
  ])('cancels remote bash at $cwd with Workspace $root', ({ cwd, root }) => {
    const bash = toolRegistry().get('bash');

    if (bash === undefined) throw new Error('Bash is not registered');
    expect(
      interruptFateOf(
        bash,
        { command: 'sleep 30', cwd },
        { ...context, workspaceRoot: createWorkspaceRootCell(root) },
      ),
    ).toBe('cancel');
  });

  it('A write finishes before the interrupt applies', () => {
    expect(fateOfId('write')).toBe('finish');
    expect(fateOfId('edit')).toBe('finish');
  });

  it('Workspace entry finishes', () => {
    expect(fateOfId('enter_workspace')).toBe('finish');
    expect(fateOfId('exit_workspace')).toBe('finish');
  });

  it('every MCP binding is cancelled', () => {
    const binding: Tool = {
      ...searchConversationsTool,
      id: 'mcp__docs__search',
      classification: 'unverified',
    };

    expect(interruptFateOf(binding, {}, context)).toBe('cancel');
  });
});
