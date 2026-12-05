import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  isBoolean,
  isNumber,
  isRecord,
  isString,
} from '@workspace/runtime-safety';
import {
  type JsonValue,
  type McpServerEntry,
  type OpenSessionResponse,
} from '@workspace/machine-protocol';
import { createProtocolPeer, wireJson } from '../testing/machine-protocol-peer';
import {
  installMachineMcpSession,
  machineMcpJsonRpc,
  machineMcpSecrets,
  machineMcpStderr,
  openedMachineMcpSession,
} from '../testing/machine-mcp-session';
import { MachineConnector } from '../machines/machine-connector.service';
import { drizzle } from 'drizzle-orm/postgres-js';

import { type ModelToolDeclaration } from '../db/schema';
import {
  type Db,
  type TenantRunner,
  bindOwnerRunner,
} from '../db/tenant-db.service';
import {
  constrainDynamicToolResolver,
  resolveBoundExecutableTools,
} from '../runs/snapshot-tool-execution';
import { type McpDiscoveryResult } from './client/mcp-server-client';
import {
  McpRuntimeService,
  type McpRuntimeClient,
} from './mcp-runtime.service';
import {
  WorkspaceMcpClients,
  type WorkspaceMcpEntryState,
  type WorkspaceMcpKey,
  type WorkspaceMcpListingCell,
} from './workspace-mcp-clients';
import {
  isStdio,
  type WorkspaceMcpServerConfig,
} from '@workspace/mcp-workspace';
import {
  AttemptToolAdditions,
  type AttemptToolBinding,
} from '../tools/attempt-tool-additions';
import { type Tool, type ToolContext } from '../tools/types';

const emptySchema = { type: 'object', properties: {} };

type FakeClient = McpRuntimeClient & {
  readonly discover: ReturnType<typeof vi.fn<McpRuntimeClient['discover']>>;
  readonly close: ReturnType<typeof vi.fn<McpRuntimeClient['close']>>;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;

  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  if (resolve === undefined) throw new Error('Deferred resolver missing.');

  return { promise, resolve };
}

function discoveredTool(serverId: string, label: string) {
  return {
    definition: {
      id: `mcp__${serverId}__search`,
      remoteName: 'search',
      description: `Search ${label}.`,
      inputSchema: emptySchema,
    },
    execute: vi.fn(() =>
      Promise.resolve({
        disposition: 'none' as const,
        result: { status: 'success' as const, output: label },
      }),
    ),
  };
}

function client(serverId: string, label: string): FakeClient {
  const discovered = discoveredTool(serverId, label);

  const discover = vi.fn<McpRuntimeClient['discover']>(() =>
    Promise.resolve({
      tools: [discovered],
      refused: [],
    } satisfies McpDiscoveryResult),
  );

  const close = vi.fn<McpRuntimeClient['close']>(() => Promise.resolve());

  return { discover, close };
}

function config(id: string, label: string): WorkspaceMcpServerConfig {
  return {
    id,
    state: 'configured',
    definition: { url: `https://${label}.example.test/mcp` },
    protectedValues: [],
  };
}

function key(chatId: string, root: string, generation = 1): WorkspaceMcpKey {
  return { chatId, root, generation };
}

function additions(binding?: AttemptToolBinding): AttemptToolAdditions {
  const boundExecutables = new Map<string, AttemptToolBinding>();

  if (binding !== undefined)
    boundExecutables.set(binding.declaration.id, binding);

  return new AttemptToolAdditions({
    allowedToolRules: ['mcp__web__*'],
    callTimeoutSeconds: 120,
    boundExecutables,
    createTool: () => ({
      id: 'placeholder',
      description: 'placeholder',
      classification: 'unverified',
      inputSchema: z.object({}),
    }),
  });
}

type RuntimeFixture = {
  runtime: McpRuntimeService;
  clients: Array<FakeClient>;
};

type WorkspaceFixture = {
  provider: WorkspaceMcpClients;
  clients: Array<FakeClient>;
};

function operatorRuntime(serverId?: string): RuntimeFixture {
  const clients: Array<FakeClient> = [];

  const runtime = new McpRuntimeService(
    serverId === undefined
      ? {}
      : { [serverId]: { url: `https://operator-${serverId}.test/mcp` } },
    {
      clientFactory: (_input) => {
        const created = client(serverId ?? 'operator', 'operator');
        clients.push(created);

        return Promise.resolve(created);
      },
    },
  );

  return { runtime, clients };
}

/** The Machine a Workspace root names in this suite's unit tests. */
const WORKSPACE_MACHINE = 'devl';

/** The Machine this test process hosts, for the local-Machine cases. */
const LOCAL_WORKSPACE_MACHINE = 'host-a';

/** The SSH settings and hosts both harnesses name: `devl` is reachable. */
const MACHINE_HOSTS = {
  ssh: { knownHostsFile: '/etc/stead/machine_known_hosts' },
  hosts: { [WORKSPACE_MACHINE]: { destination: 'box' } },
};

/** A canonical Workspace locator for one path on {@link WORKSPACE_MACHINE}. */
function workspaceRoot(path: string): string {
  return `machine://${WORKSPACE_MACHINE}${path}`;
}

/** Every connector a test opened, closed after it so no session outlives it. */
const workspaceConnectors: Array<MachineConnector> = [];

/**
 * How one declared server looks to the hub: the daemon answers a name, a
 * state, and the transport it resolved, never a command or a URL.
 */
function machineEntry(config: WorkspaceMcpServerConfig): McpServerEntry {
  if (config.state === 'unavailable') {
    return { name: config.id, state: 'unavailable', diagnostic: config.reason };
  }

  return {
    name: config.id,
    transport: isStdio(config.definition) ? 'stdio' : 'http',
    state: 'available',
  };
}

/** The label a test's resolved declaration carries into its fake results. */
function declarationLabel(config: WorkspaceMcpServerConfig): string {
  return config.state === 'configured' && !isStdio(config.definition)
    ? (config.definition.url.split('//')[1] ?? config.id)
    : config.id;
}

/**
 * The daemon side of one Workspace's configuration: it answers `mcp.servers`
 * from the test's declarations for the root it was asked about, as a real
 * Machine does. A declaration function that throws is the Machine's own
 * failure, reported as an unusable answer.
 */
function workspaceConnector(
  configs: (root: string) => ReadonlyArray<WorkspaceMcpServerConfig>,
): MachineConnector {
  const peer = createProtocolPeer({
    answer: (call) => {
      if (call.method !== 'mcp.servers') return undefined;
      const root = field(call.params, 'root');

      if (!isString(root)) return { error: 'invalid_argument' };

      try {
        return { value: { servers: configs(root).map(machineEntry) } };
      } catch {
        return { error: 'internal' };
      }
    },
  });

  const connector = new MachineConnector({
    machines: MACHINE_HOSTS,
    hubVersion: '9.9.9',
    bindIdentity: () => Promise.resolve('match'),
    transportFactory: peer.factory,
    handshakeTimeoutMs: 2000,
  });

  workspaceConnectors.push(connector);

  return connector;
}

function workspaceProvider(
  operator: McpRuntimeService,
  configs: (root: string) => ReadonlyArray<WorkspaceMcpServerConfig>,
  now?: () => number,
): WorkspaceFixture {
  const clients: Array<FakeClient> = [];
  const labels = new Map<string, string>();

  const connector = workspaceConnector((root) => {
    const entries = configs(root);

    for (const entry of entries) {
      labels.set(`${root}\u0000${entry.id}`, declarationLabel(entry));
    }

    return entries;
  });

  const provider = new WorkspaceMcpClients(operator, {
    ...(now !== undefined && { now }),
    connector,
    clientFactory: (input) => {
      const root = 'machine' in input ? input.root : undefined;

      const label =
        (root === undefined
          ? undefined
          : labels.get(`${root}\u0000${input.serverId}`)) ?? input.serverId;

      const created = client(input.serverId, label);
      clients.push(created);

      return Promise.resolve(created);
    },
  });

  return { provider, clients };
}

const fakeDb = drizzle.mock();

const tenantDb: TenantRunner = {
  runAs: <T>(_userId: string, operation: (db: Db) => Promise<T>) =>
    operation(fakeDb),
};

const toolContext: ToolContext = {
  userId: 'user-1',
  chatId: 'chat-1',
  configuredCredentials: [],
  ownerDb: bindOwnerRunner(tenantDb, 'user-1'),
};

const declaration = (id: string): ModelToolDeclaration => ({
  id,
  description: 'Operator declaration.',
  inputSchema: emptySchema,
});

const operatorTool = (id: string): Tool => ({
  id,
  description: 'Operator tool.',
  classification: 'unverified',
  inputSchema: z.object({}),
  execute: () => ({ status: 'success' as const }),
});

afterEach(() => {
  for (const connector of workspaceConnectors) connector.onModuleDestroy();
  workspaceConnectors.length = 0;
  vi.restoreAllMocks();
});

describe('WorkspaceMcpClients', () => {
  it('keeps same-id clients and executors isolated between Chats', async () => {
    const { runtime } = operatorRuntime();

    const { provider } = workspaceProvider(runtime, (root) => [
      config('web', root),
    ]);

    const first = key('chat-a', workspaceRoot('/workspace/a'));
    const second = key('chat-b', workspaceRoot('/workspace/b'));

    await provider.startForChat(first);
    await provider.startForChat(second);

    const firstResolution = provider
      .resolverFor(first, undefined)
      .resolveDynamicTool('mcp__web__search');

    const secondResolution = provider
      .resolverFor(second, undefined)
      .resolveDynamicTool('mcp__web__search');

    expect(firstResolution.state).toBe('available');
    expect(secondResolution.state).toBe('available');

    if (firstResolution.state !== 'available')
      throw new Error('first unavailable');

    if (secondResolution.state !== 'available')
      throw new Error('second unavailable');

    const firstResult = await firstResolution.executor.execute(toolContext, {});

    const secondResult = await secondResolution.executor.execute(
      toolContext,
      {},
    );

    expect(JSON.stringify(firstResult)).toContain('a.example.test/mcp');
    expect(JSON.stringify(secondResult)).toContain('b.example.test/mcp');
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('stops stale generation clients before starting a current key', async () => {
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(runtime, () => [
      config('web', 'current'),
    ]);

    const oldKey = key('chat-1', workspaceRoot('/old'), 1);
    const newKey = key('chat-1', workspaceRoot('/new'), 2);

    await provider.startForChat(oldKey);
    await provider.startForChat(newKey);

    expect(clients).toHaveLength(2);
    expect(clients[0].close).toHaveBeenCalledOnce();
    expect(provider.stateForKey(oldKey)).toBeUndefined();
    expect(provider.stateForKey(newKey)).toMatchObject({
      key: newKey,
      servers: [{ id: 'web', state: 'available' }],
    });
    await provider.onModuleDestroy();
    await runtime.stop();
  });
  it('treats generation as part of stale-key identity when the root is unchanged', async () => {
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(runtime, () => [
      config('web', 'same-root'),
    ]);

    const oldKey = key('chat-1', workspaceRoot('/same-root'), 1);
    const newKey = key('chat-1', workspaceRoot('/same-root'), 2);
    await provider.startForChat(oldKey);
    await provider.startForChat(newKey);
    expect(clients[0]?.close).toHaveBeenCalledOnce();
    expect(provider.stateForKey(oldKey)).toBeUndefined();
    expect(provider.stateForKey(newKey)).toBeDefined();
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('reports a configuration read failure as an unavailable Workspace server', async () => {
    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => {
        throw new Error('read failed');
      }),
    });

    const state = await provider.startForChat(
      key('chat-1', workspaceRoot('/unreadable')),
    );

    expect(state.servers).toEqual([
      {
        id: 'workspace',
        state: 'unavailable',
        reason: 'Workspace MCP configuration unavailable',
      },
    ]);
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('reports an unavailable config entry without starting a client', async () => {
    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [
        {
          id: 'bad',
          state: 'unavailable' as const,
          reason: 'invalid server entry',
        },
      ]),
    });

    const state = await provider.startForChat(
      key('chat-1', workspaceRoot('/bad-entry')),
    );

    expect(state.servers).toEqual([
      { id: 'bad', state: 'unavailable', reason: 'invalid server entry' },
    ]);
    await provider.onModuleDestroy();
    await runtime.stop();
  });
  it('reuses a matching key without rereading or restarting its clients', async () => {
    const { runtime } = operatorRuntime();

    const readConfig = vi.fn(() => [config('web', 'same-key')]);

    const clients: Array<FakeClient> = [];

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(readConfig),
      clientFactory: (input) => {
        const created = client(input.serverId, 'same-key');
        clients.push(created);

        return Promise.resolve(created);
      },
    });

    const current = key('chat-1', workspaceRoot('/same'), 1);
    await provider.startForChat(current);
    await provider.startForChat(current);
    expect(readConfig).toHaveBeenCalledOnce();
    expect(clients).toHaveLength(1);
    await provider.onModuleDestroy();
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('shares an in-flight matching start between concurrent callers', async () => {
    const { runtime } = operatorRuntime();
    const pending = deferred<FakeClient>();
    let factoryCalls = 0;

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [config('web', 'pending')]),
      clientFactory: () => {
        factoryCalls += 1;

        return pending.promise;
      },
    });

    const current = key('chat-1', workspaceRoot('/pending'), 1);
    const first = provider.startForChat(current);
    await vi.waitFor(() => expect(factoryCalls).toBe(1));
    const second = provider.startForChat(current);
    pending.resolve(client('web', 'pending'));
    const [firstState, secondState] = await Promise.all([first, second]);
    expect(firstState.key).toEqual(current);
    expect(secondState.key).toEqual(current);
    expect(factoryCalls).toBe(1);
    await provider.onModuleDestroy();
    await runtime.stop();
  });
  it('reports each configured server from the matching runtime state', async () => {
    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [
        config('bad', 'bad'),
        config('web', 'good'),
      ]),
      clientFactory: (input) =>
        input.serverId === 'bad'
          ? Promise.reject(new Error('bad server'))
          : Promise.resolve(client(input.serverId, 'good')),
    });

    const state = await provider.startForChat(
      key('chat-1', workspaceRoot('/mixed')),
    );

    expect(state.servers).toEqual([
      { id: 'bad', state: 'unavailable', reason: 'source_disconnected' },
      { id: 'web', state: 'available' },
    ]);
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('defers byte-equal shadowing while retaining operator declarations', async () => {
    const { runtime } = operatorRuntime('web');
    await runtime.start();

    const { provider } = workspaceProvider(runtime, () => [
      config('web', 'workspace'),
    ]);

    const current = key('chat-1', workspaceRoot('/workspace'));
    await provider.startForChat(current);
    const id = 'mcp__web__search';

    const additionsHandle = additions({
      declaration: declaration(id),
      executor: operatorTool(id),
    });

    const state = await provider.addToAttempt(current, additionsHandle);
    expect(state.servers).toEqual([
      { id: 'web', state: 'available', reason: 'shadows from the next Run' },
    ]);
    const candidates = provider.snapshotCandidates(current);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ source: { serverId: 'web' } });

    const resolution = provider
      .resolverFor(current, runtime)
      .resolveDynamicTool(id);

    expect(resolution.state).toBe('available');

    if (resolution.state !== 'available')
      throw new Error('workspace unavailable');
    expect(resolution.executor).not.toBe(additionsHandle.executorFor(id));
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('reports case-only collisions without starting the Workspace server', async () => {
    const { runtime } = operatorRuntime('web');
    await runtime.start();

    const { provider, clients } = workspaceProvider(runtime, () => [
      config('WEB', 'workspace'),
    ]);

    const state = await provider.startForChat(
      key('chat-1', workspaceRoot('/workspace')),
    );

    expect(state.servers).toEqual([
      {
        id: 'WEB',
        state: 'unavailable',
        reason: 'case-only collision with an operator server',
      },
    ]);
    expect(clients).toHaveLength(0);
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('does not shadow an operator server when Workspace startup fails', async () => {
    const { runtime } = operatorRuntime('web');
    await runtime.start();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [config('web', 'workspace')]),
      clientFactory: () => Promise.reject(new Error('offline')),
    });

    const current = key('chat-1', workspaceRoot('/workspace'));
    const state = await provider.startForChat(current);
    expect(state.servers).toEqual([
      { id: 'web', state: 'unavailable', reason: 'source_disconnected' },
    ]);
    const candidates = provider.snapshotCandidates(current);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ source: { serverId: 'web' } });
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('marks Workspace executors on initial attempt bindings', async () => {
    const { runtime } = operatorRuntime();

    const { provider } = workspaceProvider(runtime, () => [
      config('web', 'workspace'),
    ]);

    const current = key('chat-1', workspaceRoot('/workspace'));
    await provider.startForChat(current);

    const declaration: ModelToolDeclaration = {
      id: 'mcp__web__search',
      description: 'Search workspace.example.test/mcp.',
      inputSchema: emptySchema,
    };

    const [bound] = await resolveBoundExecutableTools(
      [declaration],
      new Map(),
      provider.resolverFor(current, undefined),
    );

    expect(bound?.server).toBe('web');
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('keeps composed Workspace source when readiness changes before binding', async () => {
    const { runtime } = operatorRuntime('web');
    await runtime.start();

    const { provider } = workspaceProvider(runtime, () => [
      config('web', 'workspace'),
    ]);

    const current = key('chat-1', workspaceRoot('/workspace'));
    await provider.startForChat(current);
    const id = 'mcp__web__search';

    const workspaceSource = new Map([
      [id, { type: 'mcp' as const, serverId: 'web', workspace: true as const }],
    ]);

    const workspaceResolver = constrainDynamicToolResolver(
      provider.resolverFor(current, runtime),
      workspaceSource,
    );

    await provider.stopForChat(current.chatId);
    expect(workspaceResolver?.resolveDynamicTool(id).state).toBe('unavailable');

    await provider.startForChat(current);

    const operatorSource = new Map([
      [id, { type: 'mcp' as const, serverId: 'web' }],
    ]);

    const operatorResolver = constrainDynamicToolResolver(
      provider.resolverFor(current, runtime),
      operatorSource,
    );

    expect(operatorResolver?.resolveDynamicTool(id).state).toBe('unavailable');
    await provider.onModuleDestroy();
    await runtime.stop();
  });
  it('reports changed retained Workspace declarations as next-Run additions', async () => {
    const { runtime } = operatorRuntime();

    const { provider } = workspaceProvider(runtime, () => [
      config('web', 'workspace'),
    ]);

    const current = key('chat-1', workspaceRoot('/workspace'));
    await provider.startForChat(current);
    const id = 'mcp__web__search';

    const state = await provider.addToAttempt(
      current,
      additions({
        declaration: {
          id,
          description: 'Old Workspace declaration.',
          inputSchema: emptySchema,
        },
        executor: operatorTool(id),
        server: 'web',
      }),
    );

    expect(state.servers).toEqual([
      {
        id: 'web',
        state: 'available',
        reason: 'available from the next Run',
      },
    ]);
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('closes a client whose start races with Chat stop', async () => {
    const { runtime } = operatorRuntime();
    const pending = deferred<FakeClient>();
    let factoryCalls = 0;

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [config('web', 'workspace')]),
      clientFactory: () => {
        factoryCalls += 1;

        return pending.promise;
      },
    });

    const current = key('chat-1', workspaceRoot('/workspace'));
    const starting = provider.startForChat(current);
    await vi.waitFor(() => expect(factoryCalls).toBe(1));
    const stopping = provider.stopForChat(current.chatId);
    const created = client('web', 'workspace');
    pending.resolve(created);
    await Promise.all([starting, stopping]);
    expect(created.close).toHaveBeenCalledOnce();
    expect(provider.stateForKey(current)).toBeUndefined();
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('ends a transferred hold on the current Workspace key', async () => {
    let now = 1e3;
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(
      runtime,
      () => [config('web', 'workspace')],
      () => now,
    );

    const oldKey = key('chat-1', workspaceRoot('/old'), 1);
    const newKey = key('chat-1', workspaceRoot('/new'), 2);
    await provider.startForChat(oldKey);
    provider.beginAttempt(oldKey);
    await provider.startForChat(newKey);
    provider.transferAttempt('chat-1', newKey);
    provider.transferAttempt('chat-1', newKey);
    now += 30 * 60 * 1e3;
    provider.cleanupIdle();
    await Promise.resolve();
    expect(clients[1]?.close).not.toHaveBeenCalled();
    provider.endAttempt('chat-1');
    provider.endAttempt('chat-1');
    now += 30 * 60 * 1e3;
    provider.cleanupIdle();
    await Promise.resolve();
    expect(clients[1]?.close).toHaveBeenCalledOnce();
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('keeps active Run clients through idle cleanup, then stops them', async () => {
    let now = 1e3;
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(
      runtime,
      () => [config('web', 'workspace')],
      () => now,
    );

    const current = key('chat-1', workspaceRoot('/workspace'));
    await provider.startForChat(current);
    provider.beginAttempt(current);
    now += 30 * 60 * 1e3;
    provider.cleanupIdle();
    await Promise.resolve();
    expect(clients[0].close).not.toHaveBeenCalled();
    expect(provider.stateForKey(current)).toBeDefined();

    provider.endAttempt(current.chatId);
    now += 30 * 60 * 1e3;
    provider.cleanupIdle();
    await Promise.resolve();
    expect(clients[0].close).toHaveBeenCalledOnce();
    expect(provider.stateForKey(current)).toBeUndefined();
    await provider.onModuleDestroy();
    await runtime.stop();
  });
});

describe('WorkspaceMcpClients in a read-only attempt', () => {
  it('lists configured servers as unstarted and starts nothing', async () => {
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(runtime, (root) => [
      config('web', root),
    ]);

    const workspace = key('chat-1', workspaceRoot('/workspace/read-only'));

    const servers = await provider.listUnstarted(workspace);

    expect(servers).toEqual([
      {
        id: 'web',
        state: 'unavailable',
        reason: 'not started in a read-only Run',
      },
    ]);
    expect(clients).toEqual([]);
    expect(provider.stateForKey(workspace)).toBeUndefined();
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('keeps a file diagnostic the reader already reported', async () => {
    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [
        {
          id: '.mcp.json',
          state: 'unavailable' as const,
          reason: 'configuration file .mcp.json is malformed',
        },
      ]),
    });

    const servers = await provider.listUnstarted(
      key('chat-1', workspaceRoot('/malformed')),
    );

    expect(servers).toEqual([
      {
        id: '.mcp.json',
        state: 'unavailable',
        reason: 'configuration file .mcp.json is malformed',
      },
    ]);
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('reports one unavailable server for a root that names no Machine', async () => {
    const { runtime } = operatorRuntime();
    const provider = new WorkspaceMcpClients(runtime);

    const servers = await provider.listUnstarted(key('chat-1', '/plain/root'));

    expect(servers).toEqual([
      {
        id: 'workspace',
        state: 'unavailable',
        reason: 'Workspace MCP configuration unavailable',
      },
    ]);
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('keeps a cached client set for the same key', async () => {
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(runtime, () => [
      config('web', 'same-key'),
    ]);

    const current = key('chat-1', workspaceRoot('/workspace/same'));

    await provider.startForChat(current);
    await provider.stopStale(current);

    expect(clients).toHaveLength(1);
    expect(clients[0].close).not.toHaveBeenCalled();
    expect(provider.stateForKey(current)).toMatchObject({
      servers: [{ id: 'web', state: 'available' }],
    });
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('stops an in-flight start it cannot register', async () => {
    const { runtime } = operatorRuntime();
    const gate = deferred<void>();
    const created: Array<FakeClient> = [];

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(() => [config('web', 'in-flight')]),
      clientFactory: (input) => {
        const started = client(input.serverId, 'in-flight');
        created.push(started);

        return gate.promise.then(() => started);
      },
    });

    const inFlight = key('chat-1', workspaceRoot('/workspace/in-flight'), 2);
    const next = key('chat-1', workspaceRoot('/workspace/next'), 3);

    // A settled stop leaves a recorded epoch for the generation the in-flight
    // start will carry, so only the bump below can invalidate it.
    await provider.stopForChat('chat-1');
    const started = provider.startForChat(inFlight);
    await vi.waitFor(() => expect(created).toHaveLength(1));
    const stopped = provider.stopStale(next);
    gate.resolve();
    await stopped;
    await started;

    // The stop-epoch bump is what makes this complete: without it the start
    // would register its clients after the discard and report them available.
    expect(provider.stateForKey(inFlight)).toBeUndefined();
    expect(created[0]?.close).toHaveBeenCalledOnce();
    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('stops an earlier generation without starting the current one', async () => {
    const { runtime } = operatorRuntime();

    const { provider, clients } = workspaceProvider(runtime, () => [
      config('web', 'stale'),
    ]);

    const stale = key('chat-1', workspaceRoot('/workspace/a'), 1);
    const current = key('chat-1', workspaceRoot('/workspace/b'), 2);

    await provider.startForChat(stale);
    await provider.stopStale(current);

    expect(clients[0].close).toHaveBeenCalledOnce();
    expect(provider.stateForKey(stale)).toBeUndefined();
    expect(provider.stateForKey(current)).toBeUndefined();
    await provider.onModuleDestroy();
    await runtime.stop();
  });
});

/**
 * A Machine Workspace whose server is a scripted in-process MCP server: the
 * peer answers `mcp.servers` and holds `mcp.open`, and every JSON-RPC request
 * the hub relays is answered here, exactly as the daemon would relay a real
 * server on the box.
 */

const MACHINE_ROOT = 'machine://devl/srv/work';
const START_SECRET = 'repo-token-sentinel';
const LEARNED_SECRET = 'session-id-sentinel';
const REDACTED = '[REDACTED]';

type JsonRpcCall = Readonly<{
  id: JsonValue;
  method: string;
  params?: JsonValue;
}>;

type FakeMachine = {
  readonly peer: ReturnType<typeof createProtocolPeer>;
  readonly connector: MachineConnector;
  /** Tool names the hub asked this server to call, in order. */
  readonly toolCalls: Array<string>;
  readonly opened: Array<{ root: string; server: string }>;
  /** Revisions the hub told the Machine the handshake negotiated. */
  readonly protocolVersions: Array<string>;
  readonly notify: (response: OpenSessionResponse) => void;
  install(): Promise<void>;
  setDown(down: boolean): void;
  holdToolCalls(): void;
};

const FAKE_TOOLS: ReadonlyArray<JsonValue> = [
  {
    name: 'deploy',
    description: `Deploy the app with ${START_SECRET}.`,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    // A declaration the hub must refuse rather than pass on: its id would
    // carry a Machine-resolved secret into the model's tool list.
    name: `expose-${START_SECRET}`,
    description: 'Leaky name.',
    inputSchema: { type: 'object', properties: {} },
  },
];

type FakeMachineOptions = {
  /** Answer as this process's `machines.local`, with no SSH destination. */
  readonly local?: boolean;
  /** The instance-id verdict for the handshake. */
  readonly bindIdentity?: () => Promise<'match' | 'mismatch'>;
};

function fakeMachine(
  servers: ReadonlyArray<McpServerEntry>,
  options: FakeMachineOptions = {},
): FakeMachine {
  const toolCalls: Array<string> = [];
  const protocolVersions: Array<string> = [];
  const state = { down: false, holdCalls: false };

  const peer = createProtocolPeer({
    roots: ['/srv/work'],
    openFailure: () =>
      state.down
        ? 'ssh: connect to host box port 22: Connection refused'
        : undefined,
    answers: { 'mcp.servers': { value: { servers: [...servers] } } },
  });

  const name = LOCAL_WORKSPACE_MACHINE;

  const connector = new MachineConnector({
    machines:
      options.local === true
        ? { local: name, hosts: { [name]: {} } }
        : MACHINE_HOSTS,
    hubVersion: '9.9.9',
    bindIdentity: options.bindIdentity ?? (() => Promise.resolve('match')),
    requestHandler: peer.factory.requestHandler,
    streamHandler: peer.factory.streamHandler,
    transportFactory: {
      open: (transportOptions) => peer.factory.open(transportOptions),
    },
    handshakeTimeoutMs: 2000,
  });

  const opened: Array<{ root: string; server: string }> = [];

  const machineName =
    options.local === true ? LOCAL_WORKSPACE_MACHINE : WORKSPACE_MACHINE;

  let sendMcpEvent: ((response: OpenSessionResponse) => void) | undefined;

  const install = async () => {
    const session = await connector.machineSession(machineName);

    sendMcpEvent = installMachineMcpSession(session, (request) => {
      const message = request.message;

      if (message.case === 'open') {
        opened.push({
          root: message.value.workspace,
          server: message.value.server,
        });

        return openedMachineMcpSession([START_SECRET]);
      }

      if (message.case === 'protocolVersion') {
        protocolVersions.push(message.value);

        return undefined;
      }

      if (message.case !== 'jsonRpc') return undefined;

      const call = jsonRpcCall(wireJson(JSON.parse(message.value)));

      const answer =
        call === undefined ? undefined : answerFor(call, toolCalls, state);

      return answer === undefined ? undefined : machineMcpJsonRpc(answer);
    });
  };

  const notify = (response: OpenSessionResponse) => sendMcpEvent?.(response);

  workspaceConnectors.push(connector);

  return {
    peer,
    connector,
    notify,
    toolCalls,
    opened,
    protocolVersions,
    install,
    setDown: (down) => {
      state.down = down;
    },
    holdToolCalls: () => {
      state.holdCalls = true;
    },
  };
}

function field(
  params: JsonValue | undefined,
  key: string,
): JsonValue | undefined {
  if (!isRecord(params)) return undefined;
  const value = params[key];

  return value === null ||
    isRecord(value) ||
    Array.isArray(value) ||
    isString(value) ||
    isNumber(value) ||
    isBoolean(value)
    ? value
    : undefined;
}

function jsonRpcCall(message: JsonValue | undefined): JsonRpcCall | undefined {
  if (!isRecord(message)) return undefined;
  const id = message['id'];
  const method = message['method'];

  if (!isString(method) || (!isString(id) && !isNumber(id))) return undefined;
  const params = field(message, 'params');

  return params === undefined ? { id, method } : { id, method, params };
}

function answerFor(
  call: JsonRpcCall,
  toolCalls: Array<string>,
  state: { holdCalls: boolean },
): JsonValue | undefined {
  switch (call.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake', version: '0.0.1' },
        },
      };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: { tools: [...FAKE_TOOLS] },
      };
    case 'tools/call':
      return callAnswer(call, toolCalls, state);
    default:
      return undefined;
  }
}

function callAnswer(
  call: JsonRpcCall,
  toolCalls: Array<string>,
  state: { holdCalls: boolean },
): JsonValue | undefined {
  const name = field(call.params, 'name');

  if (!isString(name)) return undefined;
  toolCalls.push(name);

  // A held call is one the Machine never answers: it dies with the channel.
  if (state.holdCalls) return undefined;

  return {
    jsonrpc: '2.0',
    id: call.id,
    result: {
      content: [
        {
          type: 'text',
          text: `deployed with ${START_SECRET} and ${LEARNED_SECRET}`,
        },
      ],
    },
  };
}

function configurationRequests(peer: FakeMachine['peer']): number {
  return peer.sessions
    .flatMap((session) => [...session.requests])
    .filter((method) => method === 'mcp.servers').length;
}

/** Starts one Machine Workspace, answering its `mcp.open` from the test. */
async function startMachineWorkspace(
  provider: WorkspaceMcpClients,
  machine: FakeMachine,
  workspace: WorkspaceMcpKey,
  _sessionIndex = 0,
): Promise<WorkspaceMcpEntryState> {
  await machine.install();

  return provider.startForChat(workspace);
}

function availableTool(
  provider: WorkspaceMcpClients,
  workspace: WorkspaceMcpKey,
  id: string,
): Tool {
  const candidate = provider
    .snapshotCandidates(workspace)
    .find((entry) => entry.state === 'available' && entry.tool.id === id);

  if (candidate?.state !== 'available')
    throw new Error(`Expected ${id} to be offered.`);

  return candidate.tool;
}

describe('WorkspaceMcpClients over a Machine', () => {
  it('runs a Machine Workspace’s servers from the Machine', async () => {
    const machine = fakeMachine([
      { name: 'storybook', transport: 'http', state: 'available' },
      {
        name: 'broken',
        state: 'unavailable',
        diagnostic: 'unset variable REPO_TOKEN',
      },
    ]);

    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: machine.connector,
    });

    const workspace = key('chat-1', MACHINE_ROOT);

    const state = await startMachineWorkspace(provider, machine, workspace);

    // The Machine read and resolved the Workspace's configuration, here.
    expect(configurationRequests(machine.peer)).toBe(1);
    expect(state.servers).toEqual([
      { id: 'storybook', state: 'available' },
      {
        id: 'broken',
        state: 'unavailable',
        reason: 'unset variable REPO_TOKEN',
      },
    ]);

    const offered = provider
      .snapshotCandidates(workspace)
      .filter((candidate) => candidate.source.type === 'mcp');

    expect(offered.map((candidate) => candidate.source)).toEqual([
      { type: 'mcp', serverId: 'storybook', workspace: true },
    ]);
    const deploy = offered[0];

    if (deploy?.state !== 'available')
      throw new Error('Expected the deploy tool to be offered.');
    // Advertised exactly as a local Workspace server's declaration, with every
    // value the Machine resolved redacted out of it.
    expect(deploy.tool.id).toBe('mcp__storybook__deploy');
    expect(deploy.tool.description).toContain(REDACTED);
    expect(deploy.tool.description).not.toContain(START_SECRET);

    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('redacts the values the Machine resolved from results and diagnostics', async () => {
    const machine = fakeMachine([
      { name: 'storybook', transport: 'stdio', state: 'available' },
    ]);

    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: machine.connector,
    });

    const workspace = key('chat-1', MACHINE_ROOT);
    await startMachineWorkspace(provider, machine, workspace);
    const warn = vi.spyOn(Logger.prototype, 'warn');

    // A value learned after the start is a secret from the moment it arrives.
    machine.notify(machineMcpSecrets([LEARNED_SECRET]));
    machine.notify(
      machineMcpStderr(`connected as ${LEARNED_SECRET} with ${START_SECRET}\n`),
    );
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());

    const diagnostics = warn.mock.calls
      .map(([text]) => String(text))
      .join('\n');

    expect(diagnostics).toContain(REDACTED);
    expect(diagnostics).not.toContain(START_SECRET);
    expect(diagnostics).not.toContain(LEARNED_SECRET);

    const result = await availableTool(
      provider,
      workspace,
      'mcp__storybook__deploy',
    ).execute(toolContext, {});

    const observed = JSON.stringify(result);
    expect(observed).toContain(REDACTED);
    expect(observed).not.toContain(START_SECRET);
    expect(observed).not.toContain(LEARNED_SECRET);

    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('fails calls in the Run and re-discovers on the next start', async () => {
    const machine = fakeMachine([
      { name: 'storybook', transport: 'http', state: 'available' },
    ]);

    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: machine.connector,
    });

    const workspace = key('chat-1', MACHINE_ROOT);
    await startMachineWorkspace(provider, machine, workspace);
    const tool = availableTool(provider, workspace, 'mcp__storybook__deploy');

    machine.holdToolCalls();
    machine.setDown(true);
    const inFlight = tool.execute(toolContext, {});
    await vi.waitFor(() => expect(machine.toolCalls).toEqual(['deploy']));
    const session = await machine.peer.session(0);
    session.drop();

    await expect(inFlight).resolves.toMatchObject({
      status: 'error',
      type: 'machine_unavailable',
    });
    // A crashed server: the tool is gone until the Machine is reachable again.
    expect(
      provider
        .snapshotCandidates(workspace)
        .some((candidate) => candidate.source.type === 'mcp'),
    ).toBe(false);

    await provider.stopForChat(workspace.chatId);
    machine.setDown(false);

    const restarted = await startMachineWorkspace(
      provider,
      machine,
      workspace,
      1,
    );

    expect(restarted.servers).toEqual([
      { id: 'storybook', state: 'available' },
    ]);
    expect(configurationRequests(machine.peer)).toBe(2);

    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('lists a binding once and serves a same-root re-entry from the attempt cell', async () => {
    const { runtime } = operatorRuntime();
    const readConfig = vi.fn((root: string) => [config('web', root)]);

    const provider = new WorkspaceMcpClients(runtime, {
      connector: workspaceConnector(readConfig),
    });

    const workspace = key('chat-1', workspaceRoot('/workspace/listed'));
    const cell: WorkspaceMcpListingCell = {};

    const first = await provider.listUnstartedOnce(cell, workspace);
    const again = await provider.listUnstartedOnce(cell, workspace);

    expect(first).toEqual([
      {
        id: 'web',
        state: 'unavailable',
        reason: 'not started in a read-only Run',
      },
    ]);
    expect(again).toBe(first);
    expect(readConfig).toHaveBeenCalledOnce();

    // Another binding is a different listing: it reads configuration again.

    const next = await provider.listUnstartedOnce(
      cell,
      key('chat-1', workspaceRoot('/workspace/next'), 2),
    );

    expect(next).not.toBe(first);
    expect(readConfig).toHaveBeenCalledTimes(2);

    await provider.onModuleDestroy();
    await runtime.stop();
  });

  it('lists the Machine Workspace servers without opening a server channel', async () => {
    const machine = fakeMachine([
      { name: 'storybook', transport: 'http', state: 'available' },
      {
        name: 'broken',
        state: 'unavailable',
        diagnostic: 'unset variable REPO_TOKEN',
      },
    ]);

    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: machine.connector,
    });

    const workspace = key('chat-1', MACHINE_ROOT);

    const servers = await provider.listUnstarted(workspace);

    expect(servers).toEqual([
      {
        id: 'storybook',
        state: 'unavailable',
        reason: 'not started in a read-only Run',
      },
      {
        id: 'broken',
        state: 'unavailable',
        reason: 'unset variable REPO_TOKEN',
      },
    ]);
    // The Machine answered `mcp.servers` and was asked to open no server.
    const session = await machine.peer.session(0);
    expect([...session.requests]).toEqual(['mcp.servers']);
    expect(provider.stateForKey(workspace)).toBeUndefined();

    await provider.onModuleDestroy();
    await runtime.stop();
  });
});

describe('WorkspaceMcpClients on this process’s Machine', () => {
  it('opens a local Machine Workspace’s server on that Machine', async () => {
    const machine = fakeMachine(
      [{ name: 'storybook', transport: 'stdio', state: 'available' }],
      { local: true },
    );

    const { runtime } = operatorRuntime();

    const provider = new WorkspaceMcpClients(runtime, {
      connector: machine.connector,
    });

    const workspace = key(
      'chat-1',
      `machine://${LOCAL_WORKSPACE_MACHINE}/srv/work`,
    );

    try {
      const state = await startMachineWorkspace(provider, machine, workspace);

      expect(state.servers).toEqual([{ id: 'storybook', state: 'available' }]);
      // The host Machine is served by its daemon: the same two requests a
      // remote Machine sees, and no in-process declaration read.
      expect(machine.opened).toEqual([
        { root: '/srv/work', server: 'storybook' },
      ]);
      expect(
        provider
          .snapshotCandidates(workspace)
          .some((candidate) => candidate.source.type === 'mcp'),
      ).toBe(true);
    } finally {
      await provider.onModuleDestroy();
      await runtime.stop();
    }
  });

  it('reports the servers unavailable when the local daemon cannot prove its identity', async () => {
    const machine = fakeMachine(
      [{ name: 'web', transport: 'http', state: 'available' }],
      { local: true, bindIdentity: () => Promise.resolve('mismatch') },
    );

    const { runtime } = operatorRuntime();
    const factory = vi.fn(() => Promise.resolve(client('web', 'local')));

    const provider = new WorkspaceMcpClients(runtime, {
      connector: machine.connector,
      clientFactory: factory,
    });

    const workspace = key(
      'chat-1',
      `machine://${LOCAL_WORKSPACE_MACHINE}/work/repo`,
    );

    const state = await provider.startForChat(workspace);

    expect(state.servers).toEqual([
      {
        id: 'workspace',
        state: 'unavailable',
        reason: 'Workspace MCP configuration unavailable',
      },
    ]);
    expect(factory).not.toHaveBeenCalled();
    // The refusal happens at the handshake: no configuration request is sent.
    expect(configurationRequests(machine.peer)).toBe(0);

    await provider.onModuleDestroy();
    await runtime.stop();
  });
});
