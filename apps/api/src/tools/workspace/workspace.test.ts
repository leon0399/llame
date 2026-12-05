import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { drizzle } from 'drizzle-orm/postgres-js';

import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import type * as NodeFsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Db, TenantRunner } from '../../db/tenant-db.service';
import { bindOwnerRunner } from '../../db/tenant-db.service';
import { Code, ConnectError } from '@connectrpc/connect';
import { PATH_NOT_REGISTERED_MESSAGE } from '@workspace/machine-protocol';
import { WorkspaceBindingRepository } from '../../chats/workspace-binding.repository';
import {
  MachineConnector,
  type MachineConnectorDeps,
} from '../../machines/machine-connector.service';
import { formatMachineLocator } from '../../locators/machine-locator';
import {
  createProtocolPeer,
  type ProtocolPeerOptions,
} from '../../testing/machine-protocol-peer';
import {
  DEFAULT_LOCAL_MACHINE_NAME,
  localMachineConnector,
} from '../../testing/local-machine';
import {
  machineFilesConnector,
  type MachineFilesConnector,
  type MachineFilesPeerOptions,
} from '../../testing/machine-files-peer';
import { snapshotMachineSkillSources } from '../../skills/machine-skill-sources';
import { SkillCatalog } from '../../skills/skill-catalog';
import { McpRuntimeService } from '../../mcp/mcp-runtime.service';
import {
  WorkspaceMcpClients,
  type WorkspaceMcpEntryState,
  type WorkspaceMcpListingCell,
} from '../../mcp/workspace-mcp-clients';
import { compileToolPermissionMap } from '../permissions/compile-permissions';
import { resolveAdvertisedTools, toolRegistry } from '../registry';
import { runTool } from '../runner';
import { AttemptToolAdditions } from '../attempt-tool-additions';
import type { ToolContext } from '../types';
import { MACHINE_WORKSPACE_AUTHORITY } from './workspace-binding';
import { enterWorkspaceTool, exitWorkspaceTool } from '../workspace';
import { createWorkspaceRootCell } from '../../machines/workspace-path';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();

  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    stat: vi.fn(actual.stat),
  };
});

/** The Machine this process hosts in every context of this suite. */
const LOCAL = DEFAULT_LOCAL_MACHINE_NAME;

/** The canonical locator of one absolute path on the local Machine. */
function onLocal(path: string): string {
  return `machine://${LOCAL}${path}`;
}

const connectors: Array<MachineConnector> = [];

afterEach(() => {
  for (const connector of connectors.splice(0)) connector.onModuleDestroy();
});

function localConnector(
  options: MachineFilesPeerOptions = {},
): MachineFilesConnector {
  const connector = machineFilesConnector({ roots: ['/'], ...options });
  connectors.push(connector);

  return connector;
}

/**
 * A catalog whose Workspace sources were snapshotted from the host Machine's
 * daemon, exactly as Run preparation installs one: operator directories stay
 * host paths, and every `machine://` source reads the in-memory snapshot.
 */
async function machineCatalog(
  connector: MachineFilesConnector,
  rootPath: string,
  operatorDirectories: ReadonlyArray<string> = [],
): Promise<SkillCatalog> {
  const sources = await snapshotMachineSkillSources({
    root: onLocal(rootPath),
    request: (method, params, options) =>
      connector.request(LOCAL, method, params, options),
  });

  if (sources === undefined) throw new Error('the root names no Machine path');

  return new SkillCatalog(operatorDirectories, sources.fileSystem);
}

function permissivePolicy() {
  return compileToolPermissionMap(
    { enter_workspace: { allow: true }, exit_workspace: { allow: true } },
    'workspace-test',
  );
}

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  const db: Db = drizzle.mock();

  const tenantDb: TenantRunner = {
    runAs: async <T>(_userId: string, operation: (db: Db) => Promise<T>) =>
      operation(db),
  };

  return {
    runId: 'run-1',
    localMachine: LOCAL,
    defaultMachine: LOCAL,
    ...(overrides.machines === undefined && { machines: localConnector() }),
    nativeDeliverySequence: 4,
    toolCallId: 'call-1',
    userId: 'owner-1',
    chatId: 'chat-1',
    ownerDb: bindOwnerRunner(tenantDb, 'owner-1'),
    permissionPolicy: permissivePolicy(),
    ...overrides,
    configuredCredentials: overrides.configuredCredentials ?? [],
  };
}

function seededAdditions() {
  const id = 'mcp__workspace__added';

  const executor = {
    id,
    description: 'Added tool.',
    classification: 'unverified' as const,
    inputSchema: z.strictObject({}),
    execute: () => ({ status: 'success' as const }),
  };

  const record: ToolSet = {};

  const additions = new AttemptToolAdditions({
    allowedToolRules: ['mcp__workspace__*'],
    callTimeoutSeconds: 15,
    boundExecutables: new Map([
      [
        id,
        {
          declaration: {
            id,
            description: executor.description,
            inputSchema: { type: 'object', properties: {} },
          },
          executor,
          server: 'workspace',
        },
      ],
    ]),
    createTool: (declaration) =>
      tool({
        description: declaration.description,
        inputSchema: z.strictObject({}),
        execute: () => ({ status: 'success' as const }),
      }),
  });

  additions.bindToolRecord(record);
  record[id] = tool({
    description: executor.description,
    inputSchema: z.strictObject({}),
    execute: () => ({ status: 'success' as const }),
  });

  return { additions, id, record };
}

function expectUnavailableAddition(
  additions: AttemptToolAdditions,
  record: ToolSet,
  id: string,
  toolContext: ToolContext,
): void {
  expect(record[id]).toBeDefined();
  const executor = additions.executorFor(id);

  if (executor === undefined) throw new Error('Missing retained executor.');
  const result = executor.execute(toolContext, {});
  expect(result).toMatchObject({
    status: 'error',
    type: 'not_available',
  });
}

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return { promise, resolve };
}

function fakeWorkspaceMcp(state: WorkspaceMcpEntryState) {
  const operator = new McpRuntimeService({});

  const clients = new WorkspaceMcpClients(operator, {
    connector: localConnector(),
  });

  const startForChat = vi
    .spyOn(clients, 'startForChat')
    .mockResolvedValue(state);

  const stateForKey = vi.spyOn(clients, 'stateForKey').mockReturnValue(state);
  const transferAttempt = vi.spyOn(clients, 'transferAttempt');

  const addToAttempt = vi
    .spyOn(clients, 'addToAttempt')
    .mockResolvedValue(state);

  return {
    clients,
    operator,
    startForChat,
    stateForKey,
    transferAttempt,
    addToAttempt,
  };
}

describe('Workspace host tools', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'workspace-tool-'));
    vi.spyOn(
      WorkspaceBindingRepository.prototype,
      'isCurrentDelivery',
    ).mockResolvedValue(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  it.each([null, undefined])(
    'keeps ordinary Workspace entry and exit without a pin (%s)',
    async (workspacePin) => {
      vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue(
        { status: 'bound', previousRoot: null, generation: 1 },
      );
      vi.spyOn(WorkspaceBindingRepository.prototype, 'exit').mockResolvedValue({
        status: 'cleared',
        previousRoot: onLocal(root),
        generation: 2,
      });
      const connector = localConnector();
      const cell = createWorkspaceRootCell(undefined);

      const entry = context({
        workspace: { root: null, pin: workspacePin ?? null },
        workspaceRoot: cell,
        machines: connector,
      });

      await expect(
        runTool(enterWorkspaceTool, { path: root }, entry, 5),
      ).resolves.toMatchObject({ status: 'success' });
      cell.beginStep();
      expect(cell.current()).toBe(onLocal(root));

      // A later model step has its own transition slot.
      const later = context({
        workspace: { root: null, pin: workspacePin ?? null },
        workspaceRoot: cell,
        machines: connector,
      });

      await expect(
        runTool(exitWorkspaceTool, {}, later, 5),
      ).resolves.toMatchObject({ status: 'success' });
      cell.beginStep();
      expect(cell.current()).toBeUndefined();
    },
  );

  it('lists proactively eligible Workspace skills from the selected source', async () => {
    const operatorSource = join(root, 'operator-skills');
    const operatorPackage = join(operatorSource, 'shared');
    const workspacePackage = join(root, '.stead', 'skills', 'shared');

    const workspaceOnlyPackage = join(
      root,
      '.agents',
      'skills',
      'workspace-only',
    );

    await mkdir(operatorPackage, { recursive: true });
    await mkdir(workspacePackage, { recursive: true });
    await mkdir(workspaceOnlyPackage, { recursive: true });
    await writeFile(
      join(operatorPackage, 'SKILL.md'),
      '---\nname: shared\ndescription: Operator description\n---\n',
    );
    await writeFile(
      join(workspacePackage, 'SKILL.md'),
      '---\nname: shared\ndescription: Workspace description\n---\n',
    );
    await writeFile(
      join(workspaceOnlyPackage, 'SKILL.md'),
      '---\nname: workspace-only\ndescription: Workspace-only description\n---\n',
    );
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    const connector = localConnector();
    const catalog = await machineCatalog(connector, root, [operatorSource]);

    const result = await enterWorkspaceTool.execute(
      context({
        skillCatalog: catalog,
        machines: connector,
      }),
      { path: root },
    );

    expect(result).toMatchObject({
      status: 'success',
      skills: [
        { name: 'shared', description: 'Workspace description' },
        {
          name: 'workspace-only',
          description: 'Workspace-only description',
        },
      ],
      skillsOmitted: 0,
    });
  });

  it('asks the attempt for the catalog when it enters an unprepared root', async () => {
    const operatorSource = join(root, 'operator-skills');
    const workspace = join(root, 'entered-later');
    const workspacePackage = join(workspace, '.agents', 'skills', 'late');

    await mkdir(workspacePackage, { recursive: true });
    await writeFile(
      join(workspacePackage, 'SKILL.md'),
      '---\nname: late\ndescription: Entered mid-Run\n---\n',
    );
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    const connector = localConnector();
    const prepared = await machineCatalog(connector, workspace);
    const skillCatalogFor = vi.fn().mockResolvedValue(prepared);

    const result = await enterWorkspaceTool.execute(
      context({
        machines: connector,
        skillCatalog: new SkillCatalog([operatorSource]),
        skillCatalogFor,
      }),
      { path: workspace },
    );

    expect(skillCatalogFor).toHaveBeenCalledWith(onLocal(workspace));
    expect(result).toMatchObject({
      status: 'success',
      skills: [{ name: 'late', description: 'Entered mid-Run' }],
    });
  });

  it('omits Workspace skills when the effective catalog is unavailable', async () => {
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    const result = await enterWorkspaceTool.execute(
      context({
        skillCatalog: {
          getSnapshot: () => ({
            available: false,
            directories: [],
            entries: [
              {
                name: 'unavailable-catalog-entry',
                description: 'Should not leak',
                proactive: true,
                sourceDirectory: join(root, '.stead', 'skills'),
                skillDirectory: join(
                  root,
                  '.stead',
                  'skills',
                  'unavailable-catalog-entry',
                ),
                available: true,
                diagnostics: [],
              },
            ],
            diagnostics: ['unavailable'],
          }),
        },
      }),
      { path: root },
    );

    expect(result).toMatchObject({
      status: 'success',
      root: onLocal(root),
      skills: [],
      skillsOmitted: 0,
    });
  });

  it('returns only available proactive Workspace entries from the selected sources', async () => {
    const sources = [
      onLocal(join(root, '.claude', 'skills')),
      onLocal(join(root, '.agents', 'skills')),
      onLocal(join(root, '.stead', 'skills')),
    ];

    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    const entry = (
      name: string,
      overrides: Partial<{
        readonly available: boolean;
        readonly proactive: boolean;
        readonly description: string | null;
        readonly sourceDirectory: string | null;
      }> = {},
    ) => ({
      name,
      description: 'Workspace description',
      proactive: true,
      sourceDirectory: sources[2],
      skillDirectory: onLocal(join(root, '.stead', 'skills', name)),
      available: true,
      diagnostics: [],
      ...overrides,
    });

    const result = await enterWorkspaceTool.execute(
      context({
        skillCatalog: {
          getSnapshot: () => ({
            available: true,
            directories: sources,
            entries: [
              entry('valid'),
              entry('unavailable', { available: false }),
              entry('manual', { proactive: false }),
              entry('missing-description', { description: null }),
              entry('missing-source', { sourceDirectory: null }),
              entry('operator', { sourceDirectory: '/operator/skills' }),
            ],
            diagnostics: [],
          }),
        },
      }),
      { path: root },
    );

    expect(result).toMatchObject({
      status: 'success',
      skills: [{ name: 'valid', description: 'Workspace description' }],
      skillsOmitted: 0,
    });
  });

  it('bounds the Workspace skill list', async () => {
    const source = onLocal(join(root, '.stead', 'skills'));

    const entries = Array.from({ length: 257 }, (_unused, index) => {
      const name = `workspace-${String(index).padStart(3, '0')}`;

      return {
        name,
        description: `Workspace skill ${index}`,
        proactive: true,
        sourceDirectory: source,
        skillDirectory: onLocal(join(root, '.stead', 'skills', name)),
        available: true,
        diagnostics: [],
      };
    });

    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    const result = await enterWorkspaceTool.execute(
      context({
        skillCatalog: {
          getSnapshot: () => ({
            available: true,
            directories: [source],
            entries,
            diagnostics: [],
          }),
        },
      }),
      { path: root },
    );

    expect(result).toMatchObject({
      status: 'success',
      skillsOmitted: 1,
    });

    if (!('skills' in result) || !Array.isArray(result.skills)) {
      throw new Error('Workspace entry must return its skill list.');
    }

    expect(result.skills).toHaveLength(256);
  });

  it('registers and advertises both host-capability tools by exact id', () => {
    expect(toolRegistry().get('enter_workspace')).toBe(enterWorkspaceTool);
    expect(toolRegistry().get('exit_workspace')).toBe(exitWorkspaceTool);
    expect(resolveAdvertisedTools(['enter_workspace'])).toContain(
      enterWorkspaceTool,
    );
    expect(resolveAdvertisedTools(['exit_workspace'])).toContain(
      exitWorkspaceTool,
    );
  });

  it('rejects a relative path before any binding call', async () => {
    const base = context();
    const runAs = vi.spyOn(base.ownerDb, 'run');
    const result = await enterWorkspaceTool.execute(base, { path: 'relative' });

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_path',
      message: 'Workspace path must be absolute and contain no NUL bytes.',
    });
    expect(runAs).not.toHaveBeenCalled();
  });

  it('rejects an absolute path containing NUL before any binding call', async () => {
    const base = context();
    const runAs = vi.spyOn(base.ownerDb, 'run');

    const result = await enterWorkspaceTool.execute(base, {
      path: `${root}\0nul`,
    });

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_path',
      message: 'Workspace path must be absolute and contain no NUL bytes.',
    });
    expect(runAs).not.toHaveBeenCalled();
  });

  it('rejects an invalid worktree request before any binding call', async () => {
    const base = context();
    const runAs = vi.spyOn(base.ownerDb, 'run');

    const result = await enterWorkspaceTool.execute(base, {
      path: root,
      worktree: { baseRef: '-x' },
    });

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_input',
      message: 'A base ref must not start with `-`.',
    });
    expect(runAs).not.toHaveBeenCalled();
  });

  it('refuses a non-directory target without entering it', async () => {
    const file = join(root, 'file.txt');
    await writeFile(file, 'content');

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const result = await enterWorkspaceTool.execute(context(), { path: file });

    expect(result).toEqual({
      status: 'error',
      type: 'not_directory',
      message: 'The Workspace path is not a directory.',
    });
    expect(enter).not.toHaveBeenCalled();
  });
  it('reports a missing Workspace directory with a not_found result', async () => {
    const missing = join(root, 'missing');
    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const result = await enterWorkspaceTool.execute(context(), {
      path: missing,
    });

    expect(result).toEqual({
      status: 'error',
      type: 'not_found',
      message: 'The Workspace directory was not found.',
    });
    expect(enter).not.toHaveBeenCalled();
  });

  it('does not bind after cancellation during the canonical path probe', async () => {
    const probe = deferred<string>();
    vi.mocked(realpath).mockImplementationOnce(() => probe.promise);
    const controller = new AbortController();
    const cell = createWorkspaceRootCell(undefined);

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const resultPromise = enterWorkspaceTool.execute(
      context({
        abortSignal: controller.signal,
        workspaceRoot: cell,
      }),
      { path: root },
    );

    await vi.waitFor(() => expect(realpath).toHaveBeenCalledWith(root));
    controller.abort();
    probe.resolve(root);

    await expect(resultPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(enter).not.toHaveBeenCalled();
    cell.beginStep();
    expect(cell.current()).toBeUndefined();
  });

  it('rejects the submitted path before probing it', async () => {
    const base = context();
    const runAs = vi.spyOn(base.ownerDb, 'run');

    const permissionPolicy = compileToolPermissionMap(
      {
        enter_workspace: {
          allow: true,
          reject: [{ field: 'path', literal: join(root, 'missing') }],
        },
      },
      'workspace-test',
    );

    const result = await runTool(
      enterWorkspaceTool,
      { path: join(root, 'missing') },
      context({ permissionPolicy, ownerDb: base.ownerDb }),
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'permission_denied',
    });
    expect(runAs).not.toHaveBeenCalled();
  });

  it('requires exit_workspace to have its own permission group', async () => {
    const exit = vi.spyOn(WorkspaceBindingRepository.prototype, 'exit');

    const permissionPolicy = compileToolPermissionMap(
      { enter_workspace: { allow: true } },
      'workspace-test',
    );

    const result = await runTool(
      exitWorkspaceTool,
      {},
      context({ permissionPolicy }),
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'permission_denied',
    });
    expect(exit).not.toHaveBeenCalled();
  });

  it('rejects a superseded delivery before probing the submitted path', async () => {
    vi.spyOn(
      WorkspaceBindingRepository.prototype,
      'isCurrentDelivery',
    ).mockResolvedValueOnce(false);
    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const result = await enterWorkspaceTool.execute(context(), {
      path: join(root, 'missing'),
    });

    expect(result).toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'This Run cannot use this native executor.',
    });
    expect(enter).not.toHaveBeenCalled();
  });

  it('rejects a second Workspace transition in the same model step', async () => {
    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => false),
    };

    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const result = await enterWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      { path: root },
    );

    expect(result).toEqual({
      status: 'error',
      type: 'workspace_transition_conflict',
      message: 'Only one Workspace transition may run in a model step.',
    });
    expect(enter).not.toHaveBeenCalled();
    expect(cell.commit).not.toHaveBeenCalled();
  });

  it('rejects an exit after another Workspace transition in the same step', async () => {
    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => false),
    };

    const exit = vi.spyOn(WorkspaceBindingRepository.prototype, 'exit');

    const result = await exitWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      {},
    );

    expect(result).toEqual({
      status: 'error',
      type: 'workspace_transition_conflict',
      message: 'Only one Workspace transition may run in a model step.',
    });
    expect(exit).not.toHaveBeenCalled();
  });

  it('lets the first enter own a slower fence before a same-step exit', async () => {
    const firstFence = deferred<boolean>();
    const secondFence = deferred<boolean>();
    secondFence.resolve(true);

    const delivery = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'isCurrentDelivery')
      .mockImplementationOnce(() => firstFence.promise)
      .mockImplementationOnce(() => secondFence.promise);

    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });
    const cell = createWorkspaceRootCell(undefined);

    const first = enterWorkspaceTool.execute(context({ workspaceRoot: cell }), {
      path: root,
    });

    const second = exitWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      {},
    );

    await expect(second).resolves.toMatchObject({
      status: 'error',
      type: 'workspace_transition_conflict',
    });
    expect(delivery).toHaveBeenCalledTimes(1);
    firstFence.resolve(true);
    await expect(first).resolves.toMatchObject({
      status: 'success',
      root: onLocal(root),
      state: 'bound',
    });
    cell.beginStep();
    expect(cell.current()).toBe(onLocal(root));
  });

  it('lets the first enter own a slower fence before a same-step second enter', async () => {
    const nextRoot = join(root, 'next');
    await mkdir(nextRoot);
    const firstFence = deferred<boolean>();
    const secondFence = deferred<boolean>();
    secondFence.resolve(true);

    const delivery = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'isCurrentDelivery')
      .mockImplementationOnce(() => firstFence.promise)
      .mockImplementationOnce(() => secondFence.promise);

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const cell = createWorkspaceRootCell(undefined);

    const first = enterWorkspaceTool.execute(context({ workspaceRoot: cell }), {
      path: root,
    });

    const second = enterWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      { path: nextRoot },
    );

    await expect(second).resolves.toMatchObject({
      status: 'error',
      type: 'workspace_transition_conflict',
    });
    expect(delivery).toHaveBeenCalledTimes(1);
    expect(enter).toHaveBeenCalledTimes(0);
    firstFence.resolve(true);
    await expect(first).resolves.toMatchObject({
      status: 'success',
      root: onLocal(root),
      state: 'bound',
    });
    cell.beginStep();
    expect(cell.current()).toBe(onLocal(root));
  });

  it('records a canonical-path no_allow decision and does not bind', async () => {
    const alias = join(root, 'alias');
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'file.txt'), 'content');
    await symlink(target, alias);
    const decisions: Array<unknown> = [];

    const permissionPolicy = compileToolPermissionMap(
      {
        enter_workspace: {
          allow: [{ field: 'path', literal: alias }],
        },
      },
      'workspace-test',
    );

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const result = await runTool(
      enterWorkspaceTool,
      { path: alias },
      context({
        permissionPolicy,
        onDerivedDecision: (decision) => decisions.push(decision),
      }),
      5,
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'permission_denied',
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      kind: 'canonical',
      url: onLocal(target),
      decision: { decision: 'reject', reason: 'no_allow' },
    });
    expect(enter).not.toHaveBeenCalled();
  });

  it('admits submitted and canonical paths under bypass with recorded provenance', async () => {
    const alias = join(root, 'alias');
    const target = join(root, 'target');
    await mkdir(target);
    await symlink(target, alias);
    const decisions: Array<unknown> = [];
    const admitted: Array<unknown> = [];

    const permissionPolicy = compileToolPermissionMap(
      {
        enter_workspace: {
          allow: true,
          reject: true,
        },
      },
      'workspace-test',
    );

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const result = await runTool(
      enterWorkspaceTool,
      { path: alias },
      context({
        permissionPolicy,
        permissionMode: 'bypass' as const,
        onDerivedDecision: (decision) => decisions.push(decision),
      }),
      5,
      (decision) => {
        admitted.push(decision);
      },
    );

    expect(result).toMatchObject({
      status: 'success',
      root: onLocal(target),
      state: 'bound',
    });
    expect(admitted).toEqual([
      {
        policyId: 'workspace-test',
        decision: 'allow',
        reason: 'permission_mode_bypass',
        reference: null,
      },
    ]);
    expect(decisions).toEqual([
      {
        kind: 'canonical',
        url: onLocal(target),
        decision: {
          policyId: 'workspace-test',
          decision: 'allow',
          reason: 'permission_mode_bypass',
          reference: null,
        },
      },
    ]);
    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({ root: onLocal(target), executorId: LOCAL }),
    );
  });

  it('binds when both submitted and canonical paths are allowed', async () => {
    const alias = join(root, 'alias');
    const target = join(root, 'target');
    await mkdir(target);
    await symlink(target, alias);
    const decisions: Array<unknown> = [];

    const permissionPolicy = compileToolPermissionMap(
      {
        enter_workspace: {
          allow: [
            { field: 'path', literal: onLocal(alias) },
            { field: 'path', literal: onLocal(target) },
          ],
        },
      },
      'workspace-test',
    );

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const result = await runTool(
      enterWorkspaceTool,
      { path: alias },
      context({
        permissionPolicy,
        onDerivedDecision: (decision) => decisions.push(decision),
      }),
      5,
    );

    expect(result).toMatchObject({
      status: 'success',
      root: onLocal(target),
      state: 'bound',
    });
    expect(decisions[0]).toMatchObject({
      kind: 'canonical',
      url: onLocal(target),
      decision: { decision: 'allow' },
    });
    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({
        root: onLocal(target),
        executorId: LOCAL,
      }),
    );
  });

  it('enters a local directory whose name ends in a selector-shaped suffix', async () => {
    const directory = join(root, 'build:2');
    await mkdir(directory);

    // The canonical locator re-encodes the trailing colon, so the directory's
    // own name round-trips through the locator grammar.
    const canonical = formatMachineLocator(LOCAL, await realpath(directory));

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const result = await runTool(
      enterWorkspaceTool,
      { path: directory },
      context(),
      5,
    );

    // The literal directory, never the selector-free `/build` the locator
    // grammar would split off.
    expect(result).toMatchObject({
      status: 'success',
      root: canonical,
      state: 'bound',
    });
    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({ root: canonical }),
    );
  });

  it('binds a root, switches it, and makes same-root entry a no-op', async () => {
    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => true),
    };

    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');
    enter
      .mockResolvedValueOnce({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      })
      .mockResolvedValueOnce({
        status: 'unchanged',
        previousRoot: root,
        generation: 1,
      })
      .mockResolvedValueOnce({
        status: 'switched',
        previousRoot: root,
        generation: 2,
      });

    const first = await enterWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      { path: root },
    );

    const same = await enterWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      { path: root },
    );

    const nextRoot = join(root, 'next');
    await mkdir(nextRoot);

    const switched = await enterWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      { path: nextRoot },
    );

    expect(first).toMatchObject({
      status: 'success',
      root: onLocal(root),
      state: 'bound',
      authority: MACHINE_WORKSPACE_AUTHORITY,
    });
    expect(same).toMatchObject({
      status: 'success',
      root: onLocal(root),
      state: 'unchanged',
    });
    expect(switched).toMatchObject({
      status: 'success',
      root: onLocal(nextRoot),
      state: 'switched',
    });
    expect(cell.commit).toHaveBeenCalledTimes(2);
    expect(cell.commit).toHaveBeenNthCalledWith(1, onLocal(root));
    expect(cell.commit).toHaveBeenNthCalledWith(2, onLocal(nextRoot));
  });
  it('keeps Workspace MCP state and transfers only a started attempt', async () => {
    const { additions } = seededAdditions();
    additions.disableAll();

    const state: WorkspaceMcpEntryState = {
      key: { chatId: 'chat-1', root: onLocal(root), generation: 1 },
      servers: [
        { id: 'workspace', state: 'available' },
        { id: 'other', state: 'available' },
      ],
    };

    const mcp = fakeWorkspaceMcp(state);

    const cell = {
      current: vi.fn(() => undefined),
      commit: vi.fn(),
      claimTransition: vi.fn(() => true),
    };

    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');
    enter
      .mockResolvedValueOnce({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      })
      .mockResolvedValueOnce({
        status: 'unchanged',
        previousRoot: root,
        generation: 1,
      });

    const first = await enterWorkspaceTool.execute(
      context({
        workspaceRoot: cell,
        workspaceMcp: mcp.clients,
        toolAdditions: additions,
      }),
      { path: root },
    );

    const same = await enterWorkspaceTool.execute(
      context({
        workspaceRoot: cell,
        workspaceMcp: mcp.clients,
        toolAdditions: additions,
      }),
      { path: root },
    );

    expect(first).toMatchObject({
      status: 'success',
      state: 'bound',
      mcpServers: state.servers,
    });
    expect(same).toMatchObject({
      status: 'success',
      state: 'unchanged',
      mcpServers: [
        {
          id: 'workspace',
          state: 'available',
          reason: 'shadows from the next Run',
        },
        { id: 'other', state: 'available' },
      ],
    });
    expect(mcp.startForChat).toHaveBeenCalledOnce();
    expect(mcp.stateForKey).toHaveBeenCalledOnce();
    expect(mcp.addToAttempt).toHaveBeenCalledOnce();
    expect(mcp.transferAttempt).toHaveBeenCalledOnce();
    await mcp.clients.onModuleDestroy();
    await mcp.operator.stop();
  });

  it('reports a read-only entry from the binding configuration and starts nothing', async () => {
    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');
    enter
      .mockResolvedValueOnce({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      })
      .mockResolvedValueOnce({
        status: 'unchanged',
        previousRoot: root,
        generation: 1,
      });
    const operator = new McpRuntimeService({});

    // The daemon resolves the declaration from the bound root's own config,
    // exactly as every Machine does (host-as-machine MCP).
    await writeFile(
      join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          web: { type: 'http', url: 'https://workspace.example.test/mcp' },
        },
      }),
    );

    const clients = new WorkspaceMcpClients(operator, {
      connector: localConnector(),
    });

    // A start would report the server as available; a read-only entry never
    // asks for one.
    const startForChat = vi.spyOn(clients, 'startForChat').mockResolvedValue({
      key: { chatId: 'chat-1', root: onLocal(root), generation: 1 },
      servers: [{ id: 'web', state: 'available' }],
    });

    const listing: WorkspaceMcpListingCell = {};

    const readOnly = () =>
      context({
        workspaceRoot: createWorkspaceRootCell(undefined),
        workspaceMcp: clients,
        workspaceMcpListing: listing,
        permissionMode: 'read-only',
      });

    try {
      const first = await enterWorkspaceTool.execute(readOnly(), {
        path: root,
      });

      const same = await enterWorkspaceTool.execute(readOnly(), {
        path: root,
      });

      const servers = [
        {
          id: 'web',
          state: 'unavailable',
          reason: 'not started in a read-only Run',
        },
      ];

      expect(first).toMatchObject({
        status: 'success',
        root: onLocal(root),
        mcpServers: servers,
      });
      expect(same).toMatchObject({
        status: 'success',
        root: onLocal(root),
        state: 'unchanged',
        mcpServers: servers,
      });
      expect(startForChat).not.toHaveBeenCalled();
      expect(listing.listing?.servers).toEqual(servers);
      expect(
        clients.stateForKey({
          chatId: 'chat-1',
          root: onLocal(root),
          generation: 1,
        }),
      ).toBeUndefined();
    } finally {
      await clients.onModuleDestroy();
      await operator.stop();
    }
  });

  it('does not disable retained Workspace tools on an initial bind', async () => {
    const { additions, id } = seededAdditions();
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    await enterWorkspaceTool.execute(
      context({
        workspaceRoot: createWorkspaceRootCell(undefined),
        toolAdditions: additions,
      }),
      { path: root },
    );

    const executor = additions.executorFor(id);

    if (executor === undefined) throw new Error('expected retained executor');
    expect(executor.execute(context(), {})).toEqual({
      status: 'success',
    });
  });

  it('refuses an entry when no current Machine is configured', async () => {
    const runAs = vi.fn();

    const result = await enterWorkspaceTool.execute(
      context({
        ownerDb: { run: runAs },
        defaultMachine: undefined,
        localMachine: undefined,
        machines: undefined,
      }),
      { path: root },
    );

    expect(result).toEqual({
      status: 'error',
      type: 'invalid_path',
      message:
        'No current Machine: configure machines.default or enter a Workspace.',
    });
    expect(runAs).not.toHaveBeenCalled();
  });

  it('reports a local entry unavailable when its daemon cannot answer', async () => {
    // The handshake succeeds, but fs.stat cannot reach the local daemon.
    const silent = localMachineConnector({
      answer: (call) => {
        if (call.method === 'fs.stat') {
          throw new ConnectError(
            'The local Machine is unreachable.',
            Code.Unavailable,
          );
        }

        return undefined;
      },
    });

    connectors.push(silent);
    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const result = await enterWorkspaceTool.execute(
      context({ machines: silent }),
      { path: root },
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'machine_unavailable',
    });
    expect(enter).not.toHaveBeenCalled();
  });

  it('refuses a submitted path a reject names before any filesystem probe', async () => {
    const secret = join(root, 'secret');
    await mkdir(secret);

    const permissionPolicy = compileToolPermissionMap(
      {
        enter_workspace: {
          allow: [{ field: 'path', regex: '^machine://[^/]+/' }],
          reject: [{ field: 'path', regex: '^\\/.*\\/secret$' }],
        },
      },
      'workspace-test',
    );

    vi.mocked(realpath).mockClear();
    vi.mocked(stat).mockClear();

    const result = await enterWorkspaceTool.execute(
      context({ permissionPolicy }),
      { path: secret },
    );

    expect(result).toMatchObject({
      status: 'error',
      type: 'permission_denied',
    });
    expect(realpath).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
  });

  it('admits a bare path through a canonical allow', async () => {
    const repo = join(root, 'repo');
    await mkdir(repo);

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const permissionPolicy = compileToolPermissionMap(
      {
        enter_workspace: {
          allow: [{ field: 'path', regex: `^machine://${LOCAL}/` }],
        },
      },
      'workspace-test',
    );

    const result = await enterWorkspaceTool.execute(
      context({ permissionPolicy }),
      { path: repo },
    );

    expect(result).toMatchObject({
      status: 'success',
      root: onLocal(repo),
      state: 'bound',
    });
    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({ root: onLocal(repo), executorId: LOCAL }),
    );
  });

  it('enters the same binding through a locator of this process Machine', async () => {
    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const connector = localConnector();

    const result = await enterWorkspaceTool.execute(
      context({ machines: connector }),
      { path: onLocal(root) },
    );

    expect(result).toMatchObject({
      status: 'success',
      root: onLocal(await realpath(root)),
      state: 'bound',
      authority: MACHINE_WORKSPACE_AUTHORITY,
    });
    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({
        root: onLocal(await realpath(root)),
        executorId: LOCAL,
      }),
    );

    // The host Machine is an ordinary Machine: the session's identity check
    // passed and the directory was read through the daemon, so the handshake
    // and one `fs.stat` are all it sent.
    const session = await connector.peer.session(0);

    expect(session.requests.filter((method) => method !== 'hello')).toEqual([
      'fs.stat',
    ]);
  });

  it('exits a Machine this process does not host, fencing on the delivery alone', async () => {
    // A remote Machine Workspace's Chat may live on a worker that hosts no
    // other Machine, and exit must clear the binding while the Machine is
    // offline, so the exit fence binds the delivered attempt and no executor.
    const exit = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'exit')
      .mockResolvedValue({
        status: 'cleared',
        previousRoot: 'machine://build-1/home/operator/app',
        generation: 2,
      });

    const result = await exitWorkspaceTool.execute(
      context({
        workspaceRoot: createWorkspaceRootCell(
          'machine://build-1/home/operator/app',
        ),
      }),
      {},
    );

    expect(result).toEqual({
      status: 'success',
      root: null,
      state: 'exited',
      previousRoot: 'machine://build-1/home/operator/app',
    });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit.mock.calls[0]?.[0]).toMatchObject({
      runId: 'run-1',
      deliverySequence: 4,
    });
    expect(exit.mock.calls[0]?.[0]).not.toHaveProperty('bindExecutorId');
  });

  it('does not commit a superseded entry attempt', async () => {
    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => true),
    };

    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'fence_lost',
    });

    const result = await enterWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      { path: root },
    );

    expect(result).toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'This Run cannot use this native executor.',
    });
    expect(cell.commit).not.toHaveBeenCalled();
  });

  it('does not commit a superseded exit attempt', async () => {
    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => true),
    };

    vi.spyOn(WorkspaceBindingRepository.prototype, 'exit').mockResolvedValue({
      status: 'fence_lost',
    });

    const result = await exitWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      {},
    );

    expect(result).toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'This Run cannot use this native executor.',
    });
    expect(cell.commit).not.toHaveBeenCalled();
  });

  it('rejects a stale exit delivery before updating the binding', async () => {
    vi.spyOn(
      WorkspaceBindingRepository.prototype,
      'isCurrentDelivery',
    ).mockResolvedValueOnce(false);

    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => true),
    };

    const exit = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'exit')
      .mockResolvedValue({
        status: 'cleared',
        previousRoot: root,
        generation: 2,
      });

    const result = await exitWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      {},
    );

    expect(result).toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'This Run cannot use this native executor.',
    });
    expect(exit).not.toHaveBeenCalled();
    expect(cell.commit).not.toHaveBeenCalled();
  });

  it('exits a binding and reports an unbound exit as harmless', async () => {
    const cell = {
      current: vi.fn(() => root),
      commit: vi.fn(),
      claimTransition: vi.fn(() => true),
    };

    const exit = vi.spyOn(WorkspaceBindingRepository.prototype, 'exit');
    exit
      .mockResolvedValueOnce({
        status: 'cleared',
        previousRoot: root,
        generation: 2,
      })
      .mockResolvedValueOnce({ status: 'unbound' });

    const cleared = await exitWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      {},
    );

    const unbound = await exitWorkspaceTool.execute(
      context({ workspaceRoot: cell }),
      {},
    );

    expect(cleared).toEqual({
      status: 'success',
      root: null,
      state: 'exited',
      previousRoot: root,
    });
    expect(unbound).toEqual({
      status: 'success',
      root: null,
      state: 'unbound',
    });
    expect(cell.commit).toHaveBeenCalledTimes(1);
    expect(cell.commit).toHaveBeenCalledWith(undefined);
  });
  it('disables retained additions after exit and root switch', async () => {
    const exitFixture = seededAdditions();
    vi.spyOn(WorkspaceBindingRepository.prototype, 'exit').mockResolvedValue({
      status: 'cleared',
      previousRoot: root,
      generation: 2,
    });

    const exitContext = context({
      workspaceRoot: createWorkspaceRootCell(root),
      toolAdditions: exitFixture.additions,
    });

    await expect(
      exitWorkspaceTool.execute(exitContext, {}),
    ).resolves.toMatchObject({
      state: 'exited',
    });
    expectUnavailableAddition(
      exitFixture.additions,
      exitFixture.record,
      exitFixture.id,
      exitContext,
    );

    const switchFixture = seededAdditions();
    const nextRoot = join(root, 'next');
    await mkdir(nextRoot);
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'switched',
      previousRoot: root,
      generation: 2,
    });

    const switchContext = context({
      workspaceRoot: createWorkspaceRootCell(root),
      toolAdditions: switchFixture.additions,
    });

    await expect(
      enterWorkspaceTool.execute(switchContext, { path: nextRoot }),
    ).resolves.toMatchObject({ state: 'switched' });
    expectUnavailableAddition(
      switchFixture.additions,
      switchFixture.record,
      switchFixture.id,
      switchContext,
    );
  });
});

const MACHINE_HOSTS = {
  ssh: { knownHostsFile: '/etc/stead/machine_known_hosts' },
  hosts: { devl: { destination: 'box' } },
};

function machineConnectorFor(
  options: ProtocolPeerOptions & {
    readonly bindIdentity?: MachineConnectorDeps['bindIdentity'];
  } = {},
) {
  const peer = createProtocolPeer(options);

  return {
    peer,
    connector: new MachineConnector({
      machines: MACHINE_HOSTS,
      hubVersion: '9.9.9',
      bindIdentity: options.bindIdentity ?? (() => Promise.resolve('match')),
      transportFactory: peer.factory,
      handshakeTimeoutMs: 2000,
    }),
  };
}

describe('Machine Workspace entry', () => {
  beforeEach(() => {
    vi.spyOn(
      WorkspaceBindingRepository.prototype,
      'isCurrentDelivery',
    ).mockResolvedValue(true);
  });

  afterEach(() => vi.restoreAllMocks());

  const STAT_DIRECTORY = {
    value: { kind: 'directory', isLink: false, realPath: '/srv/app' },
  };

  it('binds the directory the daemon resolved and leaves the Run unpinned', async () => {
    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    const { connector } = machineConnectorFor({
      answers: { 'fs.stat': STAT_DIRECTORY },
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'success',
      root: 'machine://devl/srv/app',
      state: 'bound',
      authority: MACHINE_WORKSPACE_AUTHORITY,
      skills: [],
      skillsOmitted: 0,
      mcpServers: [],
    });

    const input = enter.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      chatId: 'chat-1',
      ownerUserId: 'owner-1',
      executorId: 'devl',
      root: 'machine://devl/srv/app',
      runId: 'run-1',
      deliverySequence: 4,
    });
    expect(Object.hasOwn(input ?? {}, 'bindExecutorId')).toBe(false);
  });

  it('carries the call deadline to the stat and refuses a missing directory', async () => {
    const request = vi.spyOn(MachineConnector.prototype, 'request');
    const enter = vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const { connector } = machineConnectorFor({
      answers: { 'fs.stat': { value: { kind: 'missing', isLink: false } } },
    });

    const controller = new AbortController();

    await expect(
      enterWorkspaceTool.execute(
        context({ machines: connector, abortSignal: controller.signal }),
        { path: 'machine://devl/srv/app' },
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_found',
      message: 'The Workspace directory was not found.',
    });
    expect(request).toHaveBeenCalledWith('devl', 'fs.stat', expect.anything(), {
      signal: controller.signal,
    });
    expect(enter).not.toHaveBeenCalled();
  });

  it('refuses a Machine path that is not a directory', async () => {
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const { connector } = machineConnectorFor({
      answers: { 'fs.stat': { value: { kind: 'file', isLink: false } } },
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app/a.ts',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_directory',
      message: 'The Workspace path is not a directory.',
    });
  });

  it('refuses a directory stat that reports no real path', async () => {
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const { connector } = machineConnectorFor({
      answers: { 'fs.stat': { value: { kind: 'directory', isLink: false } } },
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_directory',
      message: 'The Workspace path is not a directory.',
    });
  });

  it('refuses a stat whose real path cannot be a locator', async () => {
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const { connector } = machineConnectorFor({
      answers: {
        'fs.stat': {
          value: {
            kind: 'directory',
            isLink: false,
            realPath: '/srv/nu\u0000ll',
          },
        },
      },
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'machine_protocol_error',
      message: 'The Machine "devl" answered an unusable result.',
    });
  });

  it('reports the Machine refusal of the stat as its own result', async () => {
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter');

    const { connector } = machineConnectorFor({
      answers: { 'fs.stat': { error: 'path_not_registered' } },
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'path_not_registered',
      message: PATH_NOT_REGISTERED_MESSAGE,
    });
  });

  it('refuses a Machine entry without a Run identity', async () => {
    const { connector } = machineConnectorFor();

    await expect(
      enterWorkspaceTool.execute(
        context({ machines: connector, runId: undefined }),
        { path: 'machine://devl/srv/app' },
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'This Run cannot bind a Workspace.',
    });
  });

  it('refuses an unconfigured Machine without opening a link', async () => {
    const { peer, connector } = machineConnectorFor();

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://nope/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'machine_not_found',
      message: 'No Machine named "nope" is configured.',
    });
    expect(peer.sessions).toHaveLength(0);
  });

  it('requires a Machine locator that names an absolute directory', async () => {
    const { peer, connector } = machineConnectorFor();

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'invalid_path',
      message:
        'A Workspace Machine locator must name a Machine and an absolute directory path.',
    });
    expect(peer.sessions).toHaveLength(0);
  });

  it('keeps the machine scheme unknown without a machines section', async () => {
    await expect(
      enterWorkspaceTool.execute(context({ machines: undefined }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'invalid_path',
      message: 'This path scheme is not available.',
    });
  });

  it('refuses a Machine entry this delivery may not bind', async () => {
    vi.spyOn(
      WorkspaceBindingRepository.prototype,
      'isCurrentDelivery',
    ).mockResolvedValue(false);
    const { peer, connector } = machineConnectorFor();

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'executor_unavailable',
      message: 'This Run cannot use this native executor.',
    });
    expect(peer.sessions).toHaveLength(0);
  });

  it('refuses an unreachable Machine', async () => {
    const { connector } = machineConnectorFor({
      openFailure: () => 'ssh: connect to host box port 22: Connection refused',
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'machine_unavailable',
      message: 'The Machine "devl" is unavailable.',
    });
  });

  it('reports a mismatched Machine identity as its own result', async () => {
    const { peer, connector } = machineConnectorFor({
      bindIdentity: () => Promise.resolve('mismatch'),
    });

    await expect(
      enterWorkspaceTool.execute(context({ machines: connector }), {
        path: 'machine://devl/srv/app',
      }),
    ).resolves.toEqual({
      status: 'error',
      type: 'machine_identity_mismatch',
      message:
        'The Machine "devl" answered with a different identity than the one bound to its name; an operator must check it, then run machines:forget if the change is legitimate.',
    });
    // The refusal happens before any request: only the handshake reached the
    // daemon, and the session was closed rather than left usable.
    expect((await peer.session(0)).requests).toEqual([]);
  });

  it('allows one Workspace transition per model step', async () => {
    vi.spyOn(WorkspaceBindingRepository.prototype, 'enter').mockResolvedValue({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });

    const { connector } = machineConnectorFor({
      answers: { 'fs.stat': STAT_DIRECTORY },
    });

    const entering = context({
      machines: connector,
      workspaceRoot: createWorkspaceRootCell('machine://devl/srv/app'),
    });

    await expect(
      enterWorkspaceTool.execute(entering, { path: 'machine://devl/srv/app' }),
    ).resolves.toMatchObject({ status: 'success' });
    await expect(
      enterWorkspaceTool.execute(entering, { path: 'machine://devl/srv/app' }),
    ).resolves.toEqual({
      status: 'error',
      type: 'workspace_transition_conflict',
      message: 'Only one Workspace transition may run in a model step.',
    });
  });

  it('leaves the Run unpinned on a local entry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'workspace-pin-'));

    const enter = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'enter')
      .mockResolvedValue({
        status: 'bound',
        previousRoot: null,
        generation: 1,
      });

    try {
      await enterWorkspaceTool.execute(context(), { path: directory });
      // A Machine root names its Machine, so any worker that reaches it can
      // serve the next attempt: the entry fences on the delivery alone and
      // never pins the Run (design D15).
      const input = enter.mock.calls[0]?.[0];

      expect(input).toMatchObject({
        executorId: LOCAL,
        root: onLocal(directory),
      });
      expect(Object.hasOwn(input ?? {}, 'bindExecutorId')).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves the Run unpinned on exit, even when the bound root is local', async () => {
    const exit = vi
      .spyOn(WorkspaceBindingRepository.prototype, 'exit')
      .mockResolvedValue({ status: 'unbound' });

    await expect(
      exitWorkspaceTool.execute(
        context({
          workspaceRoot: createWorkspaceRootCell(onLocal('/work/repo')),
        }),
        {},
      ),
    ).resolves.toEqual({
      status: 'success',
      root: null,
      state: 'unbound',
    });

    const input = exit.mock.calls[0]?.[0];

    expect(input).toMatchObject({ runId: 'run-1' });
    expect(Object.hasOwn(input ?? {}, 'bindExecutorId')).toBe(false);
  });
});
