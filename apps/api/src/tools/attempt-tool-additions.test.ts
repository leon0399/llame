import { tool, type ToolSet } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { toFlexibleSchema } from './schema-utils';
import {
  AttemptToolAdditions,
  type AttemptToolBinding,
} from './attempt-tool-additions';
import { type ModelToolDeclaration } from '../db/schema';
import { type Tool } from './types';
import { bindOwnerRunner } from '../db/tenant-db.service';

const SERVER = 'workspace';
const TOOL_ID = 'mcp__workspace__lookup';

function makeTool(
  id = TOOL_ID,
  description = 'Look up a value.',
  execute: Tool['execute'] = () => ({ status: 'success', value: 'ok' }),
): Tool {
  return {
    id,
    description,
    classification: 'unverified',
    inputSchema: z.object({ value: z.string().optional() }),
    execute,
  };
}

function modelTool(declaration: ModelToolDeclaration): ToolSet[string] {
  const inputSchema = toFlexibleSchema(declaration.inputSchema);

  if (inputSchema === null) throw new Error('invalid test schema');

  return tool({
    description: declaration.description,
    inputSchema,
    execute: () => ({ status: 'success', value: 'model' }),
  });
}

function setup(
  boundExecutables = new Map<string, AttemptToolBinding>(),
  record: ToolSet = {},
  allowedToolRules: ReadonlyArray<string> = [`mcp__${SERVER}__*`],
) {
  const additions = new AttemptToolAdditions({
    allowedToolRules,
    callTimeoutSeconds: 15,
    boundExecutables,
    createTool: modelTool,
  });

  additions.bindToolRecord(record);

  return { additions, boundExecutables, record };
}

function operatorFixture() {
  const id = 'mcp__web__lookup';

  const declaration: ModelToolDeclaration = {
    id,
    description: 'Look up a value.',
    inputSchema: { type: 'object', properties: {} },
  };

  const execute = vi.fn(() => ({
    status: 'success' as const,
    value: 'operator',
  }));

  const operator: Tool = {
    ...declaration,
    classification: 'unverified',
    execute,
  };

  return {
    id,
    operator,
    state: setup(new Map([[id, { declaration, executor: operator }]]), {}, [
      'mcp__web__*',
    ]),
  };
}

it('distinguishes available and retained Workspace declarations', () => {
  const declaration: ModelToolDeclaration = {
    id: TOOL_ID,
    description: 'Look up a value.',
    inputSchema: { type: 'object', properties: {} },
  };

  const binding: AttemptToolBinding = {
    declaration,
    executor: makeTool(),
    server: SERVER,
  };

  const available = setup(new Map([[TOOL_ID, binding]]));
  expect(available.additions.hasAvailableWorkspaceDeclaration(SERVER)).toBe(
    true,
  );
  expect(available.additions.hasAvailableWorkspaceDeclaration('other')).toBe(
    false,
  );
  expect(available.additions.hasWorkspaceDeclaration(SERVER)).toBe(true);
  expect(available.additions.hasWorkspaceDeclaration('other')).toBe(false);

  const disabled = setup(
    new Map([[TOOL_ID, { ...binding, available: false }]]),
  );

  expect(disabled.additions.hasAvailableWorkspaceDeclaration(SERVER)).toBe(
    false,
  );
  expect(disabled.additions.hasWorkspaceDeclaration(SERVER)).toBe(true);

  const operatorId = 'mcp__other__lookup';

  const operatorDeclaration: ModelToolDeclaration = {
    id: operatorId,
    description: 'Other lookup.',
    inputSchema: { type: 'object', properties: {} },
  };

  const operator = setup(
    new Map([
      [
        operatorId,
        { declaration: operatorDeclaration, executor: makeTool(operatorId) },
      ],
    ]),
    {},
    ['mcp__*'],
  );

  expect(operator.additions.hasOperatorDeclaration(SERVER)).toBe(false);
  expect(operator.additions.hasOperatorDeclaration('other')).toBe(true);

  const workspaceOnly = setup(new Map([[TOOL_ID, binding]]));
  expect(workspaceOnly.additions.hasOperatorDeclaration(SERVER)).toBe(false);
});

describe('AttemptToolAdditions', () => {
  it('inserts an admitted declaration into the bound tool record', async () => {
    const first = makeTool();
    const state = setup();

    await expect(state.additions.add(SERVER, [first])).resolves.toEqual({
      added: [TOOL_ID],
      availableFromNextRun: [],
      refused: [],
    });

    expect(state.record[TOOL_ID]).toBeDefined();
    expect(state.boundExecutables.get(TOOL_ID)?.executor).toBe(first);
  });

  it('keeps an operator binding available for an identical Workspace declaration', async () => {
    const { id, operator, state } = operatorFixture();

    await expect(state.additions.add('web', [operator])).resolves.toEqual({
      added: [],
      availableFromNextRun: [id],
      refused: [],
    });
    expect(state.additions.executorFor(id)).toBe(operator);
    state.additions.disableAll();
    expect(state.additions.executorFor(id)).toBe(operator);
    const executor = state.additions.executorFor(id);

    if (executor === undefined) throw new Error('expected operator executor');
    expect(
      executor.execute(
        {
          configuredCredentials: [],
          userId: 'u',
          chatId: 'c',
          ownerDb: bindOwnerRunner({ runAs: vi.fn() }, 'u'),
        },
        {},
      ),
    ).toEqual({ status: 'success', value: 'operator' });
  });

  it('keeps an operator binding callable for a changed Workspace declaration', async () => {
    const { id, operator, state } = operatorFixture();

    const readded: Tool = {
      ...operator,
      description: 'Changed Workspace declaration.',
    };

    await expect(state.additions.add('web', [readded])).resolves.toEqual({
      added: [],
      availableFromNextRun: [id],
      refused: [],
    });
    expect(state.additions.executorFor(id)).toBe(operator);
    state.additions.disableAll();
    expect(state.additions.executorFor(id)).toBe(operator);
    const executor = state.additions.executorFor(id);

    if (executor === undefined) throw new Error('expected operator executor');
    expect(
      executor.execute(
        {
          configuredCredentials: [],
          userId: 'u',
          chatId: 'c',
          ownerDb: bindOwnerRunner({ runAs: vi.fn() }, 'u'),
        },
        {},
      ),
    ).toEqual({ status: 'success', value: 'operator' });
  });

  it('refuses a tool from a different MCP server namespace', async () => {
    const state = setup(new Map(), {}, ['mcp__*']);
    const foreign = makeTool('mcp__other__lookup');

    await expect(state.additions.add(SERVER, [foreign])).resolves.toEqual({
      added: [],
      availableFromNextRun: [],
      refused: [{ id: 'mcp__other__lookup', reason: 'wrong_server_namespace' }],
    });
  });

  it('rebinds an identical retained declaration after its server is disabled', async () => {
    const first = makeTool();
    const second = makeTool();
    const state = setup();

    await state.additions.add(SERVER, [first]);
    state.additions.disableAll();
    expect(state.boundExecutables.get(TOOL_ID)?.executor).not.toBe(first);

    await expect(state.additions.add(SERVER, [second])).resolves.toEqual({
      added: [TOOL_ID],
      availableFromNextRun: [],
      refused: [],
    });
    expect(state.boundExecutables.get(TOOL_ID)?.executor).toBe(second);
  });

  it('defers a changed declaration and retains the unavailable executor', async () => {
    const first = makeTool();
    const changed = makeTool(TOOL_ID, 'A changed declaration.');
    const state = setup();

    await state.additions.add(SERVER, [first]);
    const before = state.boundExecutables.get(TOOL_ID);
    const result = await state.additions.add(SERVER, [changed]);

    expect(result).toEqual({
      added: [],
      availableFromNextRun: [TOOL_ID],
      refused: [],
    });
    const retained = state.boundExecutables.get(TOOL_ID);
    expect(retained?.declaration).toEqual(before?.declaration);
    expect(retained?.executor).not.toBe(before?.executor);
    const executor = state.additions.executorFor(TOOL_ID);

    if (executor === undefined) throw new Error('expected retained executor');
    expect(
      await executor.execute(
        {
          configuredCredentials: [],
          userId: 'u',
          chatId: 'c',
          ownerDb: bindOwnerRunner({ runAs: vi.fn() }, 'u'),
        },
        {},
      ),
    ).toEqual({
      status: 'error',
      type: 'not_available',
      message: `Tool "${TOOL_ID}" is not available.`,
    });
  });

  it('refuses a declaration that collides by ASCII case with a retained id', async () => {
    const state = setup();
    await state.additions.add(SERVER, [makeTool()]);
    const collision = makeTool('mcp__workspace__LOOKUP');

    await expect(state.additions.add(SERVER, [collision])).resolves.toEqual({
      added: [],
      availableFromNextRun: [],
      refused: [
        {
          id: 'mcp__workspace__LOOKUP',
          reason: 'case-only collision with an existing tool id',
        },
      ],
    });
  });

  it('rechecks the allowlist before binding an admitted declaration', async () => {
    const state = setup(new Map(), {}, []);

    await expect(state.additions.add(SERVER, [makeTool()])).resolves.toEqual({
      added: [],
      availableFromNextRun: [],
      refused: [{ id: TOOL_ID, reason: 'not_allowlisted' }],
    });
  });

  it('refuses an invalid id in the server namespace', async () => {
    const state = setup();
    const invalid = makeTool('mcp__workspace__invalid.id');

    await expect(state.additions.add(SERVER, [invalid])).resolves.toEqual({
      added: [],
      availableFromNextRun: [],
      refused: [{ id: invalid.id, reason: 'invalid_tool_id' }],
    });
  });

  it('keeps a disabled declaration callable as a non-fatal unavailable result', async () => {
    const state = setup();
    await state.additions.add(SERVER, [makeTool()]);
    state.additions.disableAll();
    expect(state.boundExecutables.get(TOOL_ID)?.available).toBe(false);

    const executor = state.additions.executorFor(TOOL_ID);

    if (executor === undefined) throw new Error('expected retained executor');
    expect(
      await executor.execute(
        {
          configuredCredentials: [],
          userId: 'u',
          chatId: 'c',
          ownerDb: bindOwnerRunner({ runAs: vi.fn() }, 'u'),
        },
        {},
      ),
    ).toEqual({
      status: 'error',
      type: 'not_available',
      message: `Tool "${TOOL_ID}" is not available.`,
    });
  });
  it('refuses declarations that fail allowlist or schema admission', async () => {
    const state = setup();

    const refused = await state.additions.add(SERVER, [
      makeTool('mcp__other__lookup'),
      {
        ...makeTool(),
        inputSchema: { type: 'not-a-schema' },
      },
    ]);

    expect(refused.added).toEqual([]);
    expect(refused.refused).toEqual([
      { id: 'mcp__other__lookup', reason: 'wrong_server_namespace' },
      { id: TOOL_ID, reason: 'declaration_refused' },
    ]);
  });

  it('admits a Workspace declaration only under an explicit rule', async () => {
    const refused = setup(new Map(), {}, [`operator:mcp__${SERVER}__*`]);

    await expect(refused.additions.add(SERVER, [makeTool()])).resolves.toEqual({
      added: [],
      availableFromNextRun: [],
      refused: [{ id: TOOL_ID, reason: 'not_allowlisted' }],
    });

    const explicit = setup(new Map(), {}, [
      `operator:mcp__${SERVER}__*`,
      TOOL_ID,
    ]);

    await expect(
      explicit.additions.add(SERVER, [makeTool()]),
    ).resolves.toMatchObject({ added: [TOOL_ID] });

    const denied = setup(new Map(), {}, [`mcp__${SERVER}__*`, `!${TOOL_ID}`]);

    await expect(
      denied.additions.add(SERVER, [makeTool()]),
    ).resolves.toMatchObject({ added: [] });
  });
});
