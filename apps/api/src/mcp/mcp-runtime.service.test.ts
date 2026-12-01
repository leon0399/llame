import { drizzle } from 'drizzle-orm/postgres-js';

import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  McpRuntimeService,
  STDIO_MAX_FAST_ATTEMPTS,
  STDIO_STABLE_AFTER_MS,
  type McpRuntimeClient,
  type McpRuntimeClientFactory,
  type McpRuntimeServerDefinition,
} from './mcp-runtime.service';
import {
  McpProtocolUnsupportedError,
  type McpDiscoveredTool,
  type McpDiscoveryResult,
  type McpMachineRuntimeDefinition,
  type McpMachineServerClientConfig,
  type McpNativePathCapability,
  type McpServerClientConfig,
  type McpStdioServerClientConfig,
} from './mcp-server-client';
import { hashToolDeclaration } from '../tools/turn-tool-catalog';
import { type Db, type TenantRunner } from '../db/tenant-db.service';
import { type ToolContext } from '../tools/types';
import { type AdmittedExecutionPath } from '../execution-paths/execution-path-admission.service';
import { asDouble } from '../testing/support';

import { NativeFilesRepository } from '../runs/native-files-repository';
import { RunEventsRepository } from '../runs/runs-repository';
import { ArtifactsRepository } from '../tools/artifacts/artifacts-repository';
import { compileToolPermissionMap } from '../tools/permissions/compile-permissions';
import { RESULT_TRUNCATE_CHARS, isString } from '@workspace/runtime-safety';

const MINUTE_MS = 60_000;

/** Executor contexts below never reach `.runAs` — every case resolves before executing. */
const fakeTenantDb: TenantRunner = {
  runAs: () => {
    throw new Error('runAs should not be called by these executor contexts');
  },
};

const fakeDispatchDb: Db = drizzle.mock();

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;

  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
}

const emptyDiscovery = (): McpDiscoveryResult => ({ tools: [], refused: [] });

function discoveredTool(
  serverId: string,
  remoteName: string,
): McpDiscoveredTool {
  return {
    definition: {
      id: `mcp__${serverId}__${remoteName}`,
      remoteName,
      description: `Use ${remoteName}.`,
      inputSchema: { type: 'object', properties: {} },
    },
    execute: vi.fn(() =>
      Promise.resolve({
        disposition: 'none' as const,
        result: { status: 'success' as const, output: remoteName },
      }),
    ),
  };
}

function discovery(...tools: Array<McpDiscoveredTool>): McpDiscoveryResult {
  return { tools, refused: [] };
}

function fakeClient(
  discover: McpRuntimeClient['discover'] = vi.fn(() =>
    Promise.resolve(emptyDiscovery()),
  ),
): McpRuntimeClient & {
  readonly discover: ReturnType<typeof vi.fn<McpRuntimeClient['discover']>>;
  readonly close: ReturnType<typeof vi.fn<McpRuntimeClient['close']>>;
} {
  return {
    discover: vi.fn(discover),
    close: vi.fn(() => Promise.resolve()),
  };
}

const servers = (
  ...ids: Array<string>
): Readonly<Record<string, McpRuntimeServerDefinition>> =>
  Object.fromEntries(
    ids.map((id) => [id, { url: `https://${id}.example.test/mcp` }]),
  );

const stdioServers = (
  ...ids: Array<string>
): Readonly<Record<string, McpRuntimeServerDefinition>> =>
  Object.fromEntries(
    ids.map((id) => [id, { transport: 'stdio' as const, command: 'node' }]),
  );

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('McpRuntimeService', () => {
  it('initializes once even when lifecycle hooks are repeated', async () => {
    const client = fakeClient();

    const clientFactory = vi.fn<McpRuntimeClientFactory>(() =>
      Promise.resolve(client),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    runtime.onModuleInit();
    expect(clientFactory).toHaveBeenCalledOnce();

    await runtime.onModuleDestroy();
    runtime.onModuleInit();
    expect(clientFactory).toHaveBeenCalledOnce();
  });
  it('waits for initial discovery when start is awaited', async () => {
    const pending = deferred<McpDiscoveryResult>();
    const client = fakeClient(vi.fn(() => pending.promise));

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0.5,
    });

    const starting = runtime.start();
    await flushAsync();
    expect(client.discover).toHaveBeenCalledOnce();
    let settled = false;
    void starting.then(() => {
      settled = true;
    });
    await flushAsync();
    expect(settled).toBe(false);

    pending.resolve(discovery(discoveredTool('web', 'lookup')));
    await starting;
    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({
        source: { type: 'mcp', serverId: 'web' },
        state: 'available',
      }),
    ]);
    await runtime.onModuleDestroy();
  });

  it('clamps a non-finite refresh jitter to the earliest refresh', async () => {
    vi.useFakeTimers();
    const client = fakeClient(vi.fn(() => Promise.resolve(emptyDiscovery())));

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => Number.POSITIVE_INFINITY,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(client.discover).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    await flushAsync();
    expect(client.discover).toHaveBeenCalledTimes(2);

    await runtime.onModuleDestroy();
  });

  it('reconnects when a tool executor reports a reconnect disposition', async () => {
    vi.useFakeTimers();

    const discovered: McpDiscoveredTool = {
      ...discoveredTool('web', 'reconnect'),
      execute: vi.fn(() =>
        Promise.resolve({
          disposition: 'reconnect' as const,
          result: {
            status: 'error' as const,
            type: 'execution_failed',
            message: 'remote session ended',
          },
        }),
      ),
    };

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const replacement = fakeClient();

    const clientFactory = vi
      .fn<McpRuntimeClientFactory>()
      .mockResolvedValueOnce(client)
      .mockResolvedValueOnce(replacement);

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();
    const resolution = runtime.resolveDynamicTool('mcp__web__reconnect');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb: fakeTenantDb,
          toolCallId: 'call-1',
        },
        { query: 'evidence' },
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'execution_failed',
      message: 'remote session ended',
    });
    expect(client.close).toHaveBeenCalledOnce();
    expect(runtime.resolveDynamicTool('mcp__web__reconnect')).toEqual({
      state: 'unavailable',
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushAsync();
    expect(clientFactory).toHaveBeenCalledTimes(2);

    await runtime.onModuleDestroy();
  });
  it('records an MCP dispatch before invoking and persists its result', async () => {
    const order: Array<string> = [];

    const begin = vi
      .spyOn(NativeFilesRepository.prototype, 'begin')
      .mockImplementation(() => {
        order.push('record');

        return Promise.resolve(undefined);
      });

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockImplementation((runId, eventType, payload) => {
        order.push('result');

        return Promise.resolve({
          sequence: 0,
          runId,
          eventType,
          payload: payload ?? null,
          createdAt: new Date(),
        });
      });

    const discovered: McpDiscoveredTool = {
      ...discoveredTool('web', 'recorded'),
      execute: vi.fn(() => {
        order.push('invoke');

        return Promise.resolve({
          disposition: 'none' as const,
          result: { status: 'success' as const, value: 'done' },
        });
      }),
    };

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__recorded');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const tenantDb: TenantRunner = {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    };

    const recorded = vi.fn();

    const result = await resolution.executor.execute(
      {
        configuredCredentials: [],
        runId: 'run-1',
        nativeDeliverySequence: 1,
        userId: 'user-1',
        chatId: 'chat-1',
        tenantDb,
        toolCallId: 'call-1',
        onMcpDispatchRecorded: recorded,
      },
      {},
    );

    expect(result).toEqual({ status: 'success', value: 'done' });
    expect(order).toEqual(['record', 'invoke', 'result']);
    expect(recorded).toHaveBeenCalledOnce();
    expect(begin).toHaveBeenCalledWith({
      runId: 'run-1',
      userId: 'user-1',
      fence: { bound: false },
      deliverySequence: 1,
      toolCallId: 'call-1',
      operation: 'mcp',
      path: 'mcp__web__recorded',
    });
    expect(append).toHaveBeenCalledWith(
      'run-1',
      'native.result',
      expect.objectContaining({
        toolCallId: 'call-1',
        result: { status: 'success', value: 'done' },
      }),
    );

    await runtime.onModuleDestroy();
  });

  it('returns outcome_unknown when result persistence fails and still reconnects', async () => {
    const begin = vi
      .spyOn(NativeFilesRepository.prototype, 'begin')
      .mockResolvedValue(undefined);

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockRejectedValue(new Error('event log unavailable'));

    const unknown = vi.fn();

    const discovered: McpDiscoveredTool = {
      ...discoveredTool('web', 'persist-failure'),
      execute: vi.fn(() =>
        Promise.resolve({
          disposition: 'reconnect' as const,
          result: { status: 'success' as const, value: 'remote-result' },
        }),
      ),
    };

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__persist-failure');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const tenantDb: TenantRunner = {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    };

    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          runId: 'run-persist-failure',
          nativeDeliverySequence: 1,
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb,
          toolCallId: 'call-persist-failure',
          onNativeMutationUnknown: unknown,
        },
        {},
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'The MCP operation may have executed; inspect the current state before retrying. It will not be repeated automatically.',
    });
    expect(begin).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
    expect(unknown).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
    expect(runtime.resolveDynamicTool('mcp__web__persist-failure')).toEqual({
      state: 'unavailable',
    });
    await runtime.onModuleDestroy();
  });

  it('persists the truncated result observed by the Run loop', async () => {
    const huge = 'x'.repeat(RESULT_TRUNCATE_CHARS * 2);

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockImplementation((runId, eventType, payload) =>
        Promise.resolve({
          sequence: 0,
          runId,
          eventType,
          payload: payload ?? null,
          createdAt: new Date(),
        }),
      );

    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(
      undefined,
    );

    const discovered: McpDiscoveredTool = {
      ...discoveredTool('web', 'truncated'),
      execute: vi.fn(() =>
        Promise.resolve({
          disposition: 'none' as const,
          result: { status: 'success' as const, output: huge },
        }),
      ),
    };

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__truncated');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const tenantDb: TenantRunner = {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    };

    const result = await resolution.executor.execute(
      {
        configuredCredentials: [],
        runId: 'run-truncated',
        nativeDeliverySequence: 1,
        userId: 'user-1',
        chatId: 'chat-1',
        tenantDb,
        toolCallId: 'call-truncated',
      },
      {},
    );

    expect(result).toMatchObject({ status: 'success', truncated: true });

    if (result.status !== 'success' || !isString(result.output)) {
      throw new Error('Expected a capped success result.');
    }

    // MCP tools declare no spill shape, so the inline text keeps the head.
    expect(result.output.startsWith('x'.repeat(1000))).toBe(true);
    expect(result.output.length).toBeLessThan(huge.length);

    const persistedResult: unknown = expect.objectContaining({
      status: 'success',
      truncated: true,
    });

    expect(append).toHaveBeenCalledWith(
      'run-truncated',
      'native.result',
      expect.objectContaining({ result: persistedResult }),
    );
    await runtime.onModuleDestroy();
  });

  /** A context the MCP runtime can spill from: the Run can read artifacts. */
  const spillingContext = (runId: string): ToolContext => ({
    configuredCredentials: [],
    runId,
    nativeDeliverySequence: 1,
    userId: 'user-1',
    chatId: 'chat-1',
    artifactReadable: true,
    permissionPolicy: compileToolPermissionMap(
      { read: { allow: true } },
      'test-policy',
    ),
    tenantDb: {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    },
    toolCallId: 'call-spill',
  });

  it('spills an oversized MCP result and names its artifact', async () => {
    const huge = 'x'.repeat(RESULT_TRUNCATE_CHARS * 2);

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockImplementation((runId, eventType, payload) =>
        Promise.resolve({
          sequence: 0,
          runId,
          eventType,
          payload: payload ?? null,
          createdAt: new Date(),
        }),
      );

    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(
      undefined,
    );
    vi.spyOn(ArtifactsRepository.prototype, 'nextSeq').mockResolvedValue(4);
    vi.spyOn(ArtifactsRepository.prototype, 'insertArtifact').mockResolvedValue(
      { id: 'artifact-id', createdAt: new Date('2026-11-02T12:00:00.000Z') },
    );
    vi.spyOn(ArtifactsRepository.prototype, 'insertParts').mockResolvedValue(
      undefined,
    );

    const discovered: McpDiscoveredTool = {
      ...discoveredTool('docs', 'fetch'),
      execute: vi.fn(() =>
        Promise.resolve({
          disposition: 'none' as const,
          result: { status: 'success' as const, output: huge },
        }),
      ),
    };

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('docs'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__docs__fetch');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const result = await resolution.executor.execute(
      spillingContext('run-spill'),
      {},
    );

    const locator = 'artifact://mcp__docs__fetch-4';
    expect(result).toMatchObject({ status: 'success', artifact: locator });

    if (result.status !== 'success' || !isString(result.truncationNotice)) {
      throw new Error('Expected a spilled success result.');
    }

    expect(result.truncationNotice).toContain(locator);
    expect(result.truncationNotice).toContain(`${locator}:L1-`);
    expect(append.mock.calls[0]?.[2]).toMatchObject({
      result: { artifact: locator },
    });
    await runtime.onModuleDestroy();
  });

  it('does not store an MCP result above the artifact bound', async () => {
    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockImplementation((runId, eventType, payload) =>
        Promise.resolve({
          sequence: 0,
          runId,
          eventType,
          payload: payload ?? null,
          createdAt: new Date(),
        }),
      );

    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(
      undefined,
    );

    const insertArtifact = vi.spyOn(
      ArtifactsRepository.prototype,
      'insertArtifact',
    );

    const discovered: McpDiscoveredTool = {
      ...discoveredTool('docs', 'big'),
      execute: vi.fn(() =>
        Promise.resolve({
          disposition: 'none' as const,
          result: {
            status: 'success' as const,
            output: 'x'.repeat(400_000),
          },
        }),
      ),
    };

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('docs'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__docs__big');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const result = await resolution.executor.execute(
      { ...spillingContext('run-bound'), artifactMaxBytes: 131_072 },
      {},
    );

    expect(insertArtifact).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('artifact');

    if (result.status !== 'success' || !isString(result.truncationNotice)) {
      throw new Error('Expected a capped success result.');
    }

    expect(result.truncationNotice).toContain('[full result not stored]');
    expect(append).toHaveBeenCalledOnce();
    await runtime.onModuleDestroy();
  });

  it('returns a prior unknown MCP outcome on retry without invoking twice', async () => {
    const prior = {
      status: 'error' as const,
      type: 'outcome_unknown',
      message: 'A prior MCP dispatch may have executed.',
    };

    const begin = vi
      .spyOn(NativeFilesRepository.prototype, 'begin')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(prior);

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockImplementation((runId, eventType, payload) =>
        Promise.resolve({
          sequence: 0,
          runId,
          eventType,
          payload: payload ?? null,
          createdAt: new Date(),
        }),
      );

    const discovered = discoveredTool('web', 'retry');
    const invoke = discovered.execute;

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__retry');

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const tenantDb: TenantRunner = {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    };

    const context = {
      configuredCredentials: [],
      runId: 'run-2',
      nativeDeliverySequence: 2,
      userId: 'user-1',
      chatId: 'chat-1',
      tenantDb,
      toolCallId: 'call-2',
    };

    await expect(
      resolution.executor.execute(context, {}),
    ).resolves.toMatchObject({ status: 'success' });
    await expect(resolution.executor.execute(context, {})).resolves.toEqual(
      prior,
    );
    expect(begin).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledOnce();
    await runtime.onModuleDestroy();
  });

  it('does not record or invoke an MCP call when the Run is already aborted', async () => {
    const begin = vi.spyOn(NativeFilesRepository.prototype, 'begin');
    const discovered = discoveredTool('web', 'aborted-before-record');
    const invoke = discovered.execute;

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool(
      'mcp__web__aborted-before-record',
    );

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const controller = new AbortController();
    controller.abort();

    const tenantDb: TenantRunner = {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    };

    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          runId: 'run-aborted-before-record',
          nativeDeliverySequence: 1,
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb,
          toolCallId: 'call-aborted-before-record',
          abortSignal: controller.signal,
        },
        {},
      ),
    ).rejects.toThrow(/aborted/i);
    expect(begin).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    await runtime.onModuleDestroy();
  });

  it('does not invoke an MCP call when abort lands after durable recording', async () => {
    const controller = new AbortController();

    const begin = vi
      .spyOn(NativeFilesRepository.prototype, 'begin')
      .mockImplementation(() => {
        controller.abort();

        return Promise.resolve(undefined);
      });

    const discovered = discoveredTool('web', 'aborted-after-record');
    const invoke = discovered.execute;

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool(
      'mcp__web__aborted-after-record',
    );

    if (resolution.state !== 'available') {
      throw new Error('expected the dynamic tool to be available');
    }

    const tenantDb: TenantRunner = {
      runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
    };

    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          runId: 'run-aborted-after-record',
          nativeDeliverySequence: 1,
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb,
          toolCallId: 'call-aborted-after-record',
          abortSignal: controller.signal,
        },
        {},
      ),
    ).rejects.toThrow(/aborted/i);
    expect(begin).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    await runtime.onModuleDestroy();
  });

  it('returns unavailable for a canonical tool removed by refresh', async () => {
    vi.useFakeTimers();

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(discoveredTool('web', 'lookup')))
        .mockResolvedValueOnce(emptyDiscovery()),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__lookup').state).toBe(
      'available',
    );

    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    expect(runtime.resolveDynamicTool('mcp__web__lookup')).toEqual({
      state: 'unavailable',
    });

    await runtime.onModuleDestroy();
  });

  it('projects the complete admitted inventory without permission input or synthetic offline identities', async () => {
    const client = fakeClient(
      vi.fn(() =>
        Promise.resolve(
          discovery(
            discoveredTool('web', 'zebra'),
            discoveredTool('web', 'alpha'),
          ),
        ),
      ),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    const snapshot = runtime.snapshotCandidates();
    expect(
      snapshot.map((candidate) =>
        candidate.state === 'available' ? candidate.tool.id : undefined,
      ),
    ).toEqual(['mcp__web__alpha', 'mcp__web__zebra']);

    const offline = new McpRuntimeService(servers('web'));
    expect(offline.snapshotCandidates()).toEqual([]);

    await runtime.onModuleDestroy();
  });
  it('filters candidates to the requested MCP server', async () => {
    const runtime = new McpRuntimeService(servers('web', 'docs'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>(({ serverId }) =>
        Promise.resolve(
          fakeClient(
            vi.fn(() =>
              Promise.resolve(discovery(discoveredTool(serverId, 'lookup'))),
            ),
          ),
        ),
      ),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(runtime.snapshotCandidatesForServer('web')).toEqual([
      expect.objectContaining({
        source: { type: 'mcp', serverId: 'web' },
        state: 'available',
      }),
    ]);
    expect(runtime.snapshotCandidatesForServer('docs')).toEqual([
      expect.objectContaining({
        source: { type: 'mcp', serverId: 'docs' },
        state: 'available',
      }),
    ]);
    expect(runtime.snapshotCandidatesForServer('missing')).toEqual([]);

    await runtime.onModuleDestroy();
  });

  it('omits refused identities and retains only the last admitted ids while unavailable', async () => {
    vi.useFakeTimers();
    const first = discoveredTool('web', 'first');
    const second = discoveredTool('web', 'second');
    const replacement = discoveredTool('web', 'replacement');

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce({
          tools: [first, second],
          refused: [
            {
              index: 2,
              id: 'mcp__web__refused',
              reason: 'invalid_schema' as const,
            },
          ],
        })
        .mockResolvedValueOnce(discovery(replacement)),
    );

    let disconnect: (() => void) | undefined;

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((config) => {
        disconnect = config.onDisconnect;

        return Promise.resolve(client);
      }),
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(runtime.snapshotCandidates()).toHaveLength(2);

    disconnect?.();
    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({
        id: 'mcp__web__first',
        state: 'unavailable',
        classification: 'unverified',
        reason: 'source_disconnected',
      }),
      expect.objectContaining({
        id: 'mcp__web__second',
        state: 'unavailable',
        classification: 'unverified',
        reason: 'source_disconnected',
      }),
    ]);

    for (const candidate of runtime.snapshotCandidates()) {
      expect(candidate).not.toHaveProperty('tool');
    }

    expect(runtime.snapshotCandidates()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'mcp__web__refused' }),
      ]),
    );

    await vi.advanceTimersByTimeAsync(0);
    await flushAsync();
    const replacementCandidates = runtime.snapshotCandidates();
    expect(replacementCandidates).toHaveLength(1);

    if (replacementCandidates[0]?.state !== 'available') {
      throw new Error('expected replacement tool to be available');
    }

    expect(replacementCandidates[0].tool.id).toBe('mcp__web__replacement');

    await runtime.onModuleDestroy();
  });

  it('projects an empty immutable snapshot without starting network work', () => {
    const runtime = new McpRuntimeService(servers('web'));

    const candidates = runtime.snapshotCandidates();

    expect(candidates).toEqual([]);
    expect(Object.isFrozen(candidates)).toBe(true);
    expect(runtime.resolveDynamicTool('search_conversations')).toEqual({
      state: 'not_dynamic',
    });

    for (const malformed of [
      'mcp__web__',
      'mcp__web___edge',
      'mcp__web__edge_',
      'mcp__web__Find／Docs',
      `mcp__web__${'x'.repeat(64)}`,
    ]) {
      expect(runtime.resolveDynamicTool(malformed)).toEqual({
        state: 'not_dynamic',
      });
    }

    expect(runtime.snapshotCandidates()).toEqual([]);
  });

  it('starts every server independently without awaiting an offline sibling', async () => {
    vi.useFakeTimers();
    const webConnection = deferred<McpRuntimeClient>();

    const docsClient = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('docs', 'lookup')))),
    );

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) =>
      config.serverId === 'web'
        ? webConnection.promise
        : Promise.resolve(docsClient),
    );

    const runtime = new McpRuntimeService(servers('web', 'docs'), {
      clientFactory,
      random: () => 0.5,
    });

    expect(runtime.onModuleInit()).toBeUndefined();
    expect(clientFactory).toHaveBeenCalledTimes(2);
    expect(runtime.snapshotCandidates()).toEqual([]);

    await flushAsync();

    expect(runtime.resolveDynamicTool('mcp__docs__lookup').state).toBe(
      'available',
    );
    expect(runtime.resolveDynamicTool('mcp__web__search')).toEqual({
      state: 'unavailable',
    });
    webConnection.reject(new Error('offline'));
    await flushAsync();
    const docsCandidates = runtime.snapshotCandidates();
    expect(docsCandidates).toHaveLength(1);

    if (docsCandidates[0]?.state !== 'available') {
      throw new Error('expected docs tool to remain available');
    }

    expect(docsCandidates[0].tool.id).toBe('mcp__docs__lookup');

    await runtime.onModuleDestroy();
  });

  it('samples the 48-72 minute refresh independently per server and never refreshes from a turn read', async () => {
    vi.useFakeTimers();
    const webClient = fakeClient();
    const docsClient = fakeClient();

    const random = vi
      .fn<() => number>()
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1)
      .mockReturnValue(0.5);

    const runtime = new McpRuntimeService(servers('web', 'docs'), {
      random,
      clientFactory: vi.fn(({ serverId }) =>
        Promise.resolve(serverId === 'web' ? webClient : docsClient),
      ),
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(webClient.discover).toHaveBeenCalledTimes(1);
    expect(docsClient.discover).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 20; index += 1) {
      runtime.snapshotCandidates();
    }

    expect(webClient.discover).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    expect(webClient.discover).toHaveBeenCalledTimes(2);
    expect(docsClient.discover).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(24 * MINUTE_MS);
    expect(docsClient.discover).toHaveBeenCalledTimes(2);

    await runtime.onModuleDestroy();
  });

  it('keeps the last complete immutable catalog during one single-flight refresh and publishes the replacement atomically', async () => {
    vi.useFakeTimers();
    const refresh = deferred<McpDiscoveryResult>();

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(discoveredTool('web', 'old')))
        .mockImplementationOnce(() => refresh.promise),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();

    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    expect(client.discover).toHaveBeenCalledTimes(2);
    const duringRefresh = runtime.snapshotCandidates();
    expect(duringRefresh).toHaveLength(1);

    if (duringRefresh[0]?.state !== 'available') {
      throw new Error('expected old tool to remain available during refresh');
    }

    expect(duringRefresh[0].tool.id).toBe('mcp__web__old');

    await vi.advanceTimersByTimeAsync(72 * MINUTE_MS);
    expect(client.discover).toHaveBeenCalledTimes(2);

    refresh.resolve(discovery(discoveredTool('web', 'new')));
    await flushAsync();
    const candidates = runtime.snapshotCandidates();
    expect(candidates[0]?.state).toBe('available');

    if (candidates[0]?.state !== 'available') {
      throw new Error('expected the replacement tool to be available');
    }

    expect(candidates[0].tool.id).toBe('mcp__web__new');
    expect(candidates).toHaveLength(1);
    expect(Object.isFrozen(candidates)).toBe(true);

    await runtime.onModuleDestroy();
  });

  it('withdraws the complete old catalog on refresh failure before reconnecting', async () => {
    vi.useFakeTimers();
    const refresh = deferred<McpDiscoveryResult>();

    const first = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(discoveredTool('web', 'old')))
        .mockImplementationOnce(() => refresh.promise),
    );

    const second = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'new')))),
    );

    const factory = vi
      .fn<McpRuntimeClientFactory>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    const random = vi
      .fn<() => number>()
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.5)
      .mockReturnValue(0);

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random,
    });

    runtime.onModuleInit();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);

    refresh.reject(new Error('refresh failed'));
    await flushAsync();
    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({
        state: 'unavailable',
        reason: 'discovery_failed',
      }),
    ]);
    expect(first.close).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    await flushAsync();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(runtime.resolveDynamicTool('mcp__web__new').state).toBe('available');

    await runtime.onModuleDestroy();
  });

  it('keeps protocol-unsupported and discovery-failed reasons closed and isolated per server', async () => {
    vi.useFakeTimers();

    const docs = fakeClient(
      vi.fn(() => Promise.reject(new Error('bad catalog'))),
    );

    const runtime = new McpRuntimeService(servers('web', 'docs'), {
      clientFactory: vi.fn(({ serverId }) => {
        if (serverId === 'web') {
          return Promise.reject(new McpProtocolUnsupportedError());
        }

        return Promise.resolve(docs);
      }),
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(runtime.snapshotCandidates()).toEqual([]);

    await runtime.onModuleDestroy();
  });

  it('publishes valid admitted siblings when discovery reports an isolated refusal', async () => {
    vi.useFakeTimers();
    const admitted = discoveredTool('web', 'valid');

    const client = fakeClient(
      vi.fn(() =>
        Promise.resolve({
          tools: [admitted],
          refused: [
            {
              index: 1,
              id: 'mcp__web__collision',
              reason: 'name_collision' as const,
            },
            {
              index: 2,
              id: 'mcp__web__refused',
              reason: 'invalid_schema' as const,
            },
            { index: 3, reason: 'invalid_schema' as const },
          ],
        }),
      ),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__valid');
    expect(resolution.state).toBe('available');

    if (resolution.state !== 'available') {
      throw new Error('expected an available dynamic tool');
    }

    expect(resolution.declarationHash).toBe(
      hashToolDeclaration({
        id: admitted.definition.id,
        description: admitted.definition.description,
        inputSchema: admitted.definition.inputSchema,
      }),
    );
    expect(resolution.executor.id).toBe('mcp__web__valid');
    expect(resolution.executor.classification).toBe('unverified');
    const abortController = new AbortController();
    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb: fakeTenantDb,
          toolCallId: 'call-1',
          abortSignal: abortController.signal,
        },
        { query: 'evidence' },
      ),
    ).resolves.toMatchObject({ status: 'success' });
    expect(admitted.execute).toHaveBeenCalledTimes(1);
    expect(admitted.execute).toHaveBeenCalledWith(
      { query: 'evidence' },
      expect.objectContaining({
        toolCallId: 'call-1',
        abortSignal: abortController.signal,
      }),
    );
    const candidates = runtime.snapshotCandidates();
    expect(candidates).toHaveLength(1);

    if (candidates[0]?.state !== 'available') {
      throw new Error('expected valid tool to be available');
    }

    expect(candidates[0].tool.id).toBe('mcp__web__valid');
    expect(runtime.snapshotCandidates()).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'mcp__web__refused' }),
        expect.objectContaining({ id: 'mcp__web__collision' }),
        expect.objectContaining({ id: 'mcp__web__unknown' }),
      ]),
    );

    await runtime.onModuleDestroy();
  });

  it('does not retain refused identities across refresh or withdrawal', async () => {
    vi.useFakeTimers();
    const refresh = deferred<McpDiscoveryResult>();
    let disconnect: (() => void) | undefined;
    const refusedId = 'mcp__web__search';

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce({
          tools: [],
          refused: [
            { index: 0, id: refusedId, reason: 'invalid_schema' as const },
          ],
        })
        .mockImplementationOnce(() => refresh.promise),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((config) => {
        disconnect = config.onDisconnect;

        return Promise.resolve(client);
      }),
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(runtime.snapshotCandidates()).toEqual([]);
    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    expect(runtime.snapshotCandidates()).toEqual([]);

    refresh.resolve({
      tools: [],
      refused: [{ index: 0, id: refusedId, reason: 'name_collision' as const }],
    });
    await flushAsync();
    expect(runtime.snapshotCandidates()).toEqual([]);

    disconnect?.();
    expect(runtime.snapshotCandidates()).toEqual([]);

    await runtime.onModuleDestroy();
  });

  it('withdraws synchronously on disconnect and reconnects with a fresh client after AWS Full Jitter', async () => {
    vi.useFakeTimers();

    const clients = [
      fakeClient(
        vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'first')))),
      ),
      fakeClient(
        vi.fn(() =>
          Promise.resolve(discovery(discoveredTool('web', 'second'))),
        ),
      ),
    ];

    const disconnects: Array<() => void> = [];
    let connectionIndex = 0;

    const createClient: McpRuntimeClientFactory = (config) => {
      if (config.onDisconnect !== undefined) {
        disconnects.push(config.onDisconnect);
      }

      const client = clients[connectionIndex];
      connectionIndex += 1;

      return client === undefined
        ? Promise.reject(new Error('unexpected connection'))
        : Promise.resolve(client);
    };

    const clientFactory = vi.fn(createClient);

    const random = vi
      .fn<() => number>()
      .mockReturnValueOnce(0.25) // first periodic refresh
      .mockReturnValueOnce(0.5) // attempt 0: 500 ms
      .mockReturnValue(0.25);

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__first').state).toBe(
      'available',
    );

    disconnects[0]?.();
    expect(runtime.resolveDynamicTool('mcp__web__first')).toEqual({
      state: 'unavailable',
    });
    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({
        state: 'unavailable',
        reason: 'source_disconnected',
      }),
    ]);
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
    expect(clientFactory).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(499);
    expect(clientFactory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(clientFactory).toHaveBeenCalledTimes(2);
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__first')).toEqual({
      state: 'unavailable',
    });
    expect(runtime.resolveDynamicTool('mcp__web__second').state).toBe(
      'available',
    );

    await runtime.onModuleDestroy();
  });

  it('fails a previously resolved executor closed after its client disconnects', async () => {
    vi.useFakeTimers();
    const discovered = discoveredTool('web', 'search');

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discovered))),
    );

    let disconnect: (() => void) | undefined;

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((config) => {
        disconnect = config.onDisconnect;

        return Promise.resolve(client);
      }),
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__search');
    expect(resolution.state).toBe('available');

    if (resolution.state !== 'available') {
      throw new Error('expected an available dynamic tool');
    }

    disconnect?.();
    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb: fakeTenantDb,
          toolCallId: 'call-1',
        },
        { query: 'evidence' },
      ),
    ).resolves.toEqual({
      status: 'error',
      type: 'not_available',
      message: 'Tool "mcp__web__search" is not available.',
    });
    expect(discovered.execute).not.toHaveBeenCalled();

    await runtime.onModuleDestroy();
  });

  it.each(['declaration drift', 'removal'] as const)(
    'fails a previously resolved executor closed after a successful refresh with %s',
    async (change) => {
      vi.useFakeTimers();
      const original = discoveredTool('web', 'search');
      const unchangedReplacement = discoveredTool('web', 'search');

      const replacement: McpDiscoveredTool = {
        ...unchangedReplacement,
        definition: {
          ...unchangedReplacement.definition,
          description: 'Changed declaration.',
        },
      };

      const client = fakeClient(
        vi
          .fn<McpRuntimeClient['discover']>()
          .mockResolvedValueOnce(discovery(original))
          .mockResolvedValueOnce(
            change === 'declaration drift'
              ? discovery(replacement)
              : emptyDiscovery(),
          ),
      );

      const runtime = new McpRuntimeService(servers('web'), {
        clientFactory: vi.fn(() => Promise.resolve(client)),
        random: () => 0,
      });

      runtime.onModuleInit();
      await flushAsync();

      const resolution = runtime.resolveDynamicTool('mcp__web__search');
      expect(resolution.state).toBe('available');

      if (resolution.state !== 'available') {
        throw new Error('expected an available dynamic tool');
      }

      await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
      const candidates = runtime.snapshotCandidates();
      expect(
        candidates.map((candidate) =>
          candidate.state === 'available' ? candidate.tool.id : candidate.id,
        ),
      ).toEqual(change === 'removal' ? [] : ['mcp__web__search']);
      await expect(
        resolution.executor.execute(
          {
            configuredCredentials: [],
            userId: 'user-1',
            chatId: 'chat-1',
            tenantDb: fakeTenantDb,
            toolCallId: 'call-1',
          },
          { query: 'evidence' },
        ),
      ).resolves.toEqual({
        status: 'error',
        type: 'not_available',
        message: 'Tool "mcp__web__search" is not available.',
      });
      expect(original.execute).not.toHaveBeenCalled();

      await runtime.onModuleDestroy();
    },
  );

  it('keeps a resolved executor callable across a same-client refresh with an unchanged declaration', async () => {
    vi.useFakeTimers();
    const original = discoveredTool('web', 'search');
    const replacement = discoveredTool('web', 'search');

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(original))
        .mockResolvedValueOnce(discovery(replacement)),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();

    const resolution = runtime.resolveDynamicTool('mcp__web__search');
    expect(resolution.state).toBe('available');

    if (resolution.state !== 'available') {
      throw new Error('expected an available dynamic tool');
    }

    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    await expect(
      resolution.executor.execute(
        {
          configuredCredentials: [],
          userId: 'user-1',
          chatId: 'chat-1',
          tenantDb: fakeTenantDb,
          toolCallId: 'call-1',
        },
        { query: 'evidence' },
      ),
    ).resolves.toMatchObject({ status: 'success' });
    expect(original.execute).toHaveBeenCalledTimes(1);
    expect(replacement.execute).not.toHaveBeenCalled();

    await runtime.onModuleDestroy();
  });

  it('treats a disconnect raised before the client factory resolves as pending and never publishes that client', async () => {
    vi.useFakeTimers();

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'unsafe')))),
    );

    const createClient: McpRuntimeClientFactory = (config) => {
      config.onDisconnect?.();

      return Promise.resolve(client);
    };

    const factory = vi.fn(createClient);

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(client.discover).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(runtime.snapshotCandidates()).toEqual([]);
    expect(factory).toHaveBeenCalledTimes(1);

    await runtime.onModuleDestroy();
  });

  it('ignores a stale timer callback by exact handle without losing the current reconnect timer', async () => {
    const createRealTimerHandle: typeof setTimeout = setTimeout;

    const scheduled: Array<{
      readonly callback: () => void;
      readonly handle: ReturnType<typeof setTimeout>;
    }> = [];

    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback) => {
        const handle = createRealTimerHandle(() => undefined, 0);
        scheduled.push({ callback: () => callback(), handle });

        return handle;
      });

    const clearTimeoutSpy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation(() => undefined);

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'ready')))),
    );

    let disconnect: (() => void) | undefined;

    const createClient: McpRuntimeClientFactory = (config) => {
      disconnect = config.onDisconnect;

      return Promise.resolve(client);
    };

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(createClient),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    const staleRefreshTimer = scheduled[0];
    expect(staleRefreshTimer).toBeDefined();

    disconnect?.();
    const reconnectTimer = scheduled[1];
    expect(reconnectTimer).toBeDefined();
    clearTimeoutSpy.mockClear();
    staleRefreshTimer?.callback();

    await runtime.onModuleDestroy();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(reconnectTimer?.handle);
    expect(setTimeoutSpy).toHaveBeenCalled();
  });

  it('increments Full Jitter after complete-discovery failures and resets only after a complete success', async () => {
    vi.useFakeTimers();

    const clients = [
      fakeClient(vi.fn(() => Promise.reject(new Error('bad page')))),
      fakeClient(vi.fn(() => Promise.reject(new Error('still bad')))),
      fakeClient(
        vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'ready')))),
      ),
      fakeClient(
        vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'fresh')))),
      ),
    ];

    const disconnects: Array<() => void> = [];
    let connectionIndex = 0;

    const createClient: McpRuntimeClientFactory = (config) => {
      if (config.onDisconnect !== undefined) {
        disconnects.push(config.onDisconnect);
      }

      const client = clients[connectionIndex];
      connectionIndex += 1;

      return client === undefined
        ? Promise.reject(new Error('unexpected connection'))
        : Promise.resolve(client);
    };

    const factory = vi.fn(createClient);

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    await vi.advanceTimersByTimeAsync(499);
    expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(factory).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(factory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(factory).toHaveBeenCalledTimes(3);
    expect(runtime.resolveDynamicTool('mcp__web__ready').state).toBe(
      'available',
    );

    disconnects[2]?.();
    await vi.advanceTimersByTimeAsync(499);
    expect(factory).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(factory).toHaveBeenCalledTimes(4);
    expect(runtime.resolveDynamicTool('mcp__web__fresh').state).toBe(
      'available',
    );

    await runtime.onModuleDestroy();
  });

  it('fences late refresh and disconnect callbacks by generation and exact client identity', async () => {
    vi.useFakeTimers();
    const staleRefresh = deferred<McpDiscoveryResult>();
    const staleClose = deferred<void>();

    const first = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(discoveredTool('web', 'old')))
        .mockImplementationOnce(() => staleRefresh.promise),
    );

    first.close.mockImplementation(() => staleClose.promise);

    const second = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'current')))),
    );

    const disconnects: Array<() => void> = [];
    let connectionIndex = 0;

    const createClient: McpRuntimeClientFactory = (config) => {
      if (config.onDisconnect !== undefined) {
        disconnects.push(config.onDisconnect);
      }

      const client = connectionIndex === 0 ? first : second;
      connectionIndex += 1;

      return Promise.resolve(client);
    };

    const factory = vi.fn(createClient);

    const random = vi
      .fn<() => number>()
      .mockReturnValueOnce(0) // first refresh at 48 minutes
      .mockReturnValueOnce(0) // reconnect immediately
      .mockReturnValue(0.5);

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random,
    });

    runtime.onModuleInit();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    expect(first.discover).toHaveBeenCalledTimes(2);

    disconnects[0]?.();
    await vi.advanceTimersByTimeAsync(0);
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__current').state).toBe(
      'available',
    );

    staleRefresh.resolve(discovery(discoveredTool('web', 'stale')));
    staleClose.resolve();
    disconnects[0]?.();
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__current').state).toBe(
      'available',
    );
    expect(runtime.resolveDynamicTool('mcp__web__stale')).toEqual({
      state: 'unavailable',
    });
    expect(second.close).not.toHaveBeenCalled();

    await runtime.onModuleDestroy();
  });

  it('cancels timers, withdraws catalogs, and closes idempotently within one aggregate shutdown bound', async () => {
    vi.useFakeTimers();
    const neverClosed = deferred<void>();

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'lookup')))),
    );

    client.close.mockImplementation(() => neverClosed.promise);

    const factory = vi.fn<McpRuntimeClientFactory>(() =>
      Promise.resolve(client),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();

    const first = runtime.onModuleDestroy();
    const second = runtime.onModuleDestroy();
    expect(first).toBe(second);
    expect(runtime.resolveDynamicTool('mcp__web__lookup')).toEqual({
      state: 'unavailable',
    });
    expect(client.close).toHaveBeenCalledTimes(1);

    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toBeUndefined();

    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE_MS);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight refresh and includes it in the aggregate shutdown bound', async () => {
    vi.useFakeTimers();
    const refresh = deferred<McpDiscoveryResult>();
    let refreshSignal: AbortSignal | undefined;

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(discoveredTool('web', 'lookup')))
        .mockImplementationOnce((options) => {
          refreshSignal = options?.signal;

          return refresh.promise;
        }),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);

    const shutdown = runtime.onModuleDestroy();
    expect(refreshSignal?.aborted).toBe(true);
    let settled = false;
    void shutdown.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(shutdown).resolves.toBeUndefined();

    refresh.resolve(emptyDiscovery());
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__lookup')).toEqual({
      state: 'unavailable',
    });
  });

  it('does not re-close a formerly current client when disconnect arrives after shutdown starts', async () => {
    vi.useFakeTimers();
    const refresh = deferred<McpDiscoveryResult>();
    let disconnect: (() => void) | undefined;

    const client = fakeClient(
      vi
        .fn<McpRuntimeClient['discover']>()
        .mockResolvedValueOnce(discovery(discoveredTool('web', 'lookup')))
        .mockImplementationOnce(() => refresh.promise),
    );

    const neverClosed = deferred<void>();
    client.close.mockImplementation(() => neverClosed.promise);

    const factory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnect = config.onDisconnect;

      return Promise.resolve(client);
    });

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS);
    expect(client.discover).toHaveBeenCalledTimes(2);

    const shutdown = runtime.onModuleDestroy();
    expect(client.close).toHaveBeenCalledTimes(1);

    refresh.resolve(emptyDiscovery());
    disconnect?.();
    await flushAsync();
    expect(runtime.resolveDynamicTool('mcp__web__lookup')).toEqual({
      state: 'unavailable',
    });
    expect(client.close).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    await expect(shutdown).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(client.discover).toHaveBeenCalledTimes(2);
  });

  it('aborts a pending connection and bounds shutdown when its factory ignores cancellation', async () => {
    vi.useFakeTimers();
    const connection = deferred<McpRuntimeClient>();

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'late')))),
    );

    let connectSignal: AbortSignal | undefined;

    const factory = vi.fn<McpRuntimeClientFactory>((config) => {
      connectSignal = config.signal;

      return connection.promise;
    });

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: factory,
      random: () => 0,
    });

    runtime.onModuleInit();

    const shutdown = runtime.onModuleDestroy();
    expect(connectSignal?.aborted).toBe(true);
    let settled = false;
    void shutdown.then(() => {
      settled = true;
    });
    await flushAsync();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(shutdown).resolves.toBeUndefined();

    connection.resolve(client);
    await flushAsync();
    expect(client.discover).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledTimes(1);
    expect(runtime.resolveDynamicTool('mcp__web__late')).toEqual({
      state: 'unavailable',
    });

    await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
  });
});

describe('McpRuntimeService stdio lifecycle', () => {
  // Task 2.2 — the attempt budget is bounded, unlike the remote path.
  it('stops the fast retry after the bounded attempt budget', async () => {
    vi.useFakeTimers();

    const clientFactory = vi.fn<McpRuntimeClientFactory>(() =>
      Promise.reject(new Error('spawn failed')),
    );

    const runtime = new McpRuntimeService(stdioServers('local'), {
      clientFactory,
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(clientFactory).toHaveBeenCalledTimes(1);

    // Drive well past the exponential ceiling: only the bounded number of
    // fast attempts may happen, and the budget must not keep doubling.
    await vi.advanceTimersByTimeAsync(12 * MINUTE_MS);
    await flushAsync();

    expect(clientFactory.mock.calls.length).toBeLessThanOrEqual(
      STDIO_MAX_FAST_ATTEMPTS + 1,
    );

    await runtime.onModuleDestroy();
  });

  // Task 2.2 — a settled server keeps a recovery occasion (design.md D5).
  it('retries a settled stdio server on the periodic occasion', async () => {
    vi.useFakeTimers();
    let failing = true;
    const recovered = fakeClient();

    const clientFactory = vi.fn<McpRuntimeClientFactory>(() =>
      failing
        ? Promise.reject(new Error('spawn failed'))
        : Promise.resolve(recovered),
    );

    const runtime = new McpRuntimeService(stdioServers('local'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    // Exhaust the fast budget so the record settles.
    await vi.advanceTimersByTimeAsync(10 * MINUTE_MS);
    await flushAsync();
    const settledCalls = clientFactory.mock.calls.length;

    // Cadence is the distinguishing property, not merely "it retries again":
    // unbounded exponential backoff would keep firing every 5 minutes here.
    // A settled record must be quiet through that window.
    await vi.advanceTimersByTimeAsync(20 * MINUTE_MS);
    await flushAsync();
    expect(clientFactory.mock.calls.length).toBe(settledCalls);

    // The host condition clears; the periodic occasion must still retry it.
    failing = false;
    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
    await flushAsync();

    expect(clientFactory.mock.calls.length).toBeGreaterThan(settledCalls);
    expect(recovered.discover).toHaveBeenCalled();

    await runtime.onModuleDestroy();
  });

  // A child that reaches `ready` and then exits is the shape the plain
  // attempt counter could not settle: every brief success refunded the budget,
  // so the ladder restarted forever and llame respawned the server about once
  // a second for as long as it stayed configured.
  it('settles a child that keeps exiting right after discovery', async () => {
    vi.useFakeTimers();
    const disconnects: Array<() => void> = [];

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(stdioServers('local'), {
      clientFactory,
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();

    // Each spawn serves discovery and then dies immediately — far short of
    // the stability window that earns a fresh budget.
    for (let cycle = 0; cycle < 20; cycle += 1) {
      disconnects.at(-1)?.();
      await flushAsync();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushAsync();
    }

    // Bounded, not unbounded: the count is the budget plus the settled
    // record's occasional periodic recovery, nowhere near one per cycle.
    expect(clientFactory.mock.calls.length).toBeLessThanOrEqual(
      STDIO_MAX_FAST_ATTEMPTS + 2,
    );

    await runtime.onModuleDestroy();
  });

  it('refunds the retry budget to a session that stayed up', async () => {
    vi.useFakeTimers();
    const disconnects: Array<() => void> = [];

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(stdioServers('local'), {
      clientFactory,
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();

    // A long healthy run, then a single blip. This must not be mistaken for a
    // crash loop — the fast ladder is exactly right for it.
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
      disconnects.at(-1)?.();
      await flushAsync();
      await vi.advanceTimersByTimeAsync(5000);
      await flushAsync();
    }

    expect(clientFactory.mock.calls.length).toBe(5);

    await runtime.onModuleDestroy();
  });

  // Task 2.3 — the remote path keeps its unbounded reconnect.
  it('leaves remote reconnect unbounded', async () => {
    vi.useFakeTimers();

    const clientFactory = vi.fn<McpRuntimeClientFactory>(() =>
      Promise.reject(new Error('endpoint down')),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();

    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
    await flushAsync();

    // No ceiling applies to a remote server: it keeps trying.
    expect(clientFactory.mock.calls.length).toBeGreaterThan(
      STDIO_MAX_FAST_ATTEMPTS + 1,
    );

    await runtime.onModuleDestroy();
  });

  // Task 2.4 — the factory receives a transport-appropriate config.
  it('dispatches the client factory on the transport discriminator', async () => {
    const seen: Array<unknown> = [];

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      seen.push(config);

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(
      { ...stdioServers('local'), ...servers('web') },
      { clientFactory, random: () => 0.5 },
    );

    runtime.onModuleInit();
    await flushAsync();

    expect(seen).toHaveLength(2);
    expect(seen).toContainEqual(
      expect.objectContaining({ serverId: 'local', command: 'node' }),
    );
    expect(seen).toContainEqual(
      expect.objectContaining({
        serverId: 'web',
        url: 'https://web.example.test/mcp',
      }),
    );

    await runtime.onModuleDestroy();
  });
});

describe('McpRuntimeService session fencing and cadence', () => {
  it('clamps a negative jitter to the earliest and an oversized one to the latest refresh', async () => {
    vi.useFakeTimers();
    const early = fakeClient();

    const earliest = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(early)),
      random: () => -0.5,
    });

    earliest.onModuleInit();
    await flushAsync();

    await vi.advanceTimersByTimeAsync(48 * MINUTE_MS - 1);
    await flushAsync();
    expect(early.discover).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(early.discover).toHaveBeenCalledTimes(2);
    await earliest.onModuleDestroy();

    const late = fakeClient();

    const latest = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(late)),
      random: () => 2,
    });

    latest.onModuleInit();
    await flushAsync();

    await vi.advanceTimersByTimeAsync(72 * MINUTE_MS - 1);
    await flushAsync();
    expect(late.discover).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(late.discover).toHaveBeenCalledTimes(2);
    await latest.onModuleDestroy();
  });

  it('tags a stdio diagnostic with its server id', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    let diagnostic: ((text: string) => void) | undefined;

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      diagnostic = 'onDiagnostic' in config ? config.onDiagnostic : undefined;

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(stdioServers('local'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(diagnostic).toBeTypeOf('function');
    diagnostic?.('child wrote to stderr');
    expect(warn).toHaveBeenCalledWith('[local] child wrote to stderr');

    await runtime.onModuleDestroy();
  });

  it('cancels an in-flight discovery when the runtime shuts down', async () => {
    vi.useFakeTimers();
    const pending = deferred<McpDiscoveryResult>();
    let signal: AbortSignal | undefined;

    const client = fakeClient(
      vi.fn((options?: { readonly signal?: AbortSignal }) => {
        signal = options?.signal;

        return pending.promise;
      }),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(signal?.aborted).toBe(false);

    const closing = runtime.onModuleDestroy();
    expect(signal?.aborted).toBe(true);
    pending.resolve(emptyDiscovery());
    await vi.advanceTimersByTimeAsync(5000);
    await expect(closing).resolves.toBeUndefined();
  });

  it('withdraws a first discovery that landed after its client was replaced', async () => {
    vi.useFakeTimers();
    const pending = deferred<McpDiscoveryResult>();
    const disconnects: Array<() => void> = [];
    const client = fakeClient(vi.fn(() => pending.promise));

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(client);
    });

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    disconnects[0]?.();
    await flushAsync();

    pending.resolve(discovery(discoveredTool('web', 'late')));
    await flushAsync();

    expect(runtime.snapshotCandidates()).toEqual([]);
    expect(runtime.resolveDynamicTool('mcp__web__late')).toEqual({
      state: 'unavailable',
    });

    await runtime.onModuleDestroy();
  });

  it('discards a refresh that landed after its client was replaced', async () => {
    vi.useFakeTimers();
    const pending = deferred<McpDiscoveryResult>();
    let discovered = false;

    const client = fakeClient(
      vi.fn(() => {
        if (discovered) return pending.promise;
        discovered = true;

        return Promise.resolve(discovery(discoveredTool('web', 'first')));
      }),
    );

    const disconnects: Array<() => void> = [];

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(client);
    });

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
    await flushAsync();
    expect(client.discover).toHaveBeenCalledTimes(2);

    disconnects[0]?.();
    await flushAsync();
    pending.resolve(discovery(discoveredTool('web', 'second')));
    await flushAsync();

    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({
        state: 'unavailable',
        id: 'mcp__web__first',
        reason: 'source_disconnected',
      }),
    ]);

    await runtime.onModuleDestroy();
  });

  it('refreshes again after a completed refresh releases the record', async () => {
    vi.useFakeTimers();

    const client = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'lookup')))),
    );

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(client)),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(client.discover).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
    await flushAsync();
    expect(client.discover).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
    await flushAsync();
    expect(client.discover).toHaveBeenCalledTimes(3);

    await runtime.onModuleDestroy();
  });

  it('rejects a discovery that repeats an admitted tool id', async () => {
    vi.useFakeTimers();

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() =>
        Promise.resolve(
          fakeClient(
            vi.fn(() =>
              Promise.resolve(
                discovery(
                  discoveredTool('web', 'same'),
                  discoveredTool('web', 'same'),
                ),
              ),
            ),
          ),
        ),
      ),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(runtime.snapshotCandidates()).toEqual([]);
    expect(runtime.resolveDynamicTool('mcp__web__same')).toEqual({
      state: 'unavailable',
    });

    await runtime.onModuleDestroy();
  });

  it.each([
    ['discovery', 'discovery_failed'],
    ['connect', 'source_disconnected'],
    ['protocol', 'protocol_unsupported'],
  ] as const)(
    'reports a %s failure of a remembered inventory as %s',
    async (failure, reason) => {
      vi.useFakeTimers();
      const disconnects: Array<() => void> = [];
      let attempt = 0;

      const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
        attempt += 1;

        if (attempt === 1) {
          disconnects.push(config.onDisconnect ?? (() => undefined));

          return Promise.resolve(
            fakeClient(
              vi.fn(() =>
                Promise.resolve(discovery(discoveredTool('web', 'lookup'))),
              ),
            ),
          );
        }

        if (failure === 'connect') {
          return Promise.reject(new Error('endpoint down'));
        }

        if (failure === 'protocol') {
          return Promise.reject(new McpProtocolUnsupportedError());
        }

        return Promise.resolve(
          fakeClient(vi.fn(() => Promise.reject(new Error('bad catalog')))),
        );
      });

      const runtime = new McpRuntimeService(servers('web'), {
        clientFactory,
        random: () => 0,
      });

      runtime.onModuleInit();
      await flushAsync();
      disconnects[0]?.();
      await flushAsync();
      await vi.advanceTimersByTimeAsync(1);
      await flushAsync();

      expect(runtime.snapshotCandidates()).toEqual([
        expect.objectContaining({
          state: 'unavailable',
          id: 'mcp__web__lookup',
          reason,
        }),
      ]);

      await runtime.onModuleDestroy();
    },
  );

  it('refunds the stdio budget at exactly the stability threshold', async () => {
    vi.useFakeTimers();
    const disconnects: Array<() => void> = [];
    let attempt = 0;

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      attempt += 1;

      if (attempt === 1) return Promise.reject(new Error('spawn failed'));
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(stdioServers('local'), {
      clientFactory,
      random: () => 1,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(clientFactory).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    await flushAsync();
    expect(clientFactory).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(STDIO_STABLE_AFTER_MS);
    disconnects.at(-1)?.();
    await flushAsync();

    await vi.advanceTimersByTimeAsync(999);
    await flushAsync();
    expect(clientFactory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(clientFactory).toHaveBeenCalledTimes(3);

    await runtime.onModuleDestroy();
  });

  it('closes a superseded client on its late disconnect and leaves the live session alone', async () => {
    vi.useFakeTimers();
    const disconnects: Array<() => void> = [];

    const shared = fakeClient(
      vi.fn(() => Promise.resolve(discovery(discoveredTool('web', 'lookup')))),
    );

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(shared);
    });

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 0,
    });

    runtime.onModuleInit();
    await flushAsync();
    disconnects[0]?.();
    await flushAsync();
    expect(shared.close).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await flushAsync();
    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({ state: 'available' }),
    ]);

    disconnects[0]?.();
    await flushAsync();
    expect(shared.close).toHaveBeenCalledTimes(2);
    expect(runtime.snapshotCandidates()).toEqual([
      expect.objectContaining({ state: 'available' }),
    ]);

    await runtime.onModuleDestroy();
  });

  it('releases the transport of an operation that went stale mid-discovery', async () => {
    vi.useFakeTimers();
    const pending = deferred<McpDiscoveryResult>();
    const disconnects: Array<() => void> = [];
    const client = fakeClient(vi.fn(() => pending.promise));

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(client);
    });

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    disconnects[0]?.();
    await flushAsync();
    expect(client.close).toHaveBeenCalledTimes(1);

    pending.reject(new Error('discovery aborted'));
    await flushAsync();
    expect(client.close).toHaveBeenCalledTimes(2);

    await runtime.onModuleDestroy();
  });

  it('leaves no timer pending once shutdown completes', async () => {
    vi.useFakeTimers();

    const runtime = new McpRuntimeService(servers('web'), {
      clientFactory: vi.fn(() => Promise.resolve(fakeClient())),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();
    expect(vi.getTimerCount()).toBe(1);

    await runtime.onModuleDestroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});

/**
 * A Machine Workspace server: the hub holds only which server to ask the
 * Machine for, and the transport the Machine resolved for it (design D6).
 */
function machineDefinition(
  kind: 'stdio' | 'http',
  protectedValues?: ReadonlyArray<string>,
): McpMachineRuntimeDefinition {
  const definition: McpMachineRuntimeDefinition = {
    transport: 'machine',
    machine: 'devl',
    root: '/srv/work',
    server: 'one',
    kind,
  };

  return protectedValues === undefined
    ? definition
    : { ...definition, protectedValues };
}

const machineServers = (
  kind: 'stdio' | 'http',
  protectedValues?: ReadonlyArray<string>,
) => ({ 'machine-one': machineDefinition(kind, protectedValues) });

describe('McpRuntimeService Machine definitions', () => {
  it('admits the Machine stdio cwd privately and settles a confirmed call', async () => {
    const handle = {
      useId: 'use-1',
      ownerUserId: 'user-1',
      machineName: 'devl',
      machineInstanceId: 'instance-1',
      ack: { epoch: 'epoch-1', evidenceId: 'evidence-1' },
    } satisfies AdmittedExecutionPath;

    const admit = vi.fn(() => Promise.resolve(handle));

    const settleConfirmed = vi.fn(() => Promise.resolve());

    const markUnknown = vi.fn(() => Promise.resolve());

    const withAck = vi.fn<McpNativePathCapability['withExecutionPathAck']>(
      <T>(_ack, operation: () => Promise<T>) => operation(),
    );

    const discovered = discoveredTool('machine-one', 'write');

    const client = asDouble<McpRuntimeClient>({
      discover: vi.fn(() => Promise.resolve(discovery(discovered))),
      close: vi.fn(() => Promise.resolve()),
      nativePath: () => ({
        canonicalPath: '/srv/work/.mcp-cwd',
        withExecutionPathAck: withAck,
      }),
    });

    const runtime = new McpRuntimeService(machineServers('stdio'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>(() =>
        Promise.resolve(client),
      ),
      random: () => 0.5,
    });

    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(
      undefined,
    );
    vi.spyOn(RunEventsRepository.prototype, 'append').mockResolvedValue(
      asDouble({}),
    );
    runtime.onModuleInit();
    await flushAsync();
    const resolution = runtime.resolveDynamicTool('mcp__machine-one__write');

    if (resolution.state !== 'available') throw new Error('expected tool');

    const result = await resolution.executor.execute(
      {
        configuredCredentials: [],
        runId: 'run-1',
        nativeDeliverySequence: 1,
        userId: 'user-1',
        chatId: 'chat-1',
        tenantDb: {
          runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
        },
        toolCallId: 'call-1',
        executionPaths: { admit, markUnknown, settleConfirmed },
      },
      {},
    );

    expect(result).toEqual({ status: 'success', output: 'write' });
    expect(admit).toHaveBeenCalledWith(
      expect.objectContaining({
        machineName: 'devl',
        canonicalPath: '/srv/work/.mcp-cwd',
        source: { kind: 'native_attempt', toolCallId: 'call-1' },
      }),
    );
    expect(withAck).toHaveBeenCalledWith(handle.ack, expect.any(Function));
    expect(settleConfirmed).toHaveBeenCalledWith(handle);
    expect(markUnknown).not.toHaveBeenCalled();
    await runtime.onModuleDestroy();
  });

  it('retains a native use when the Machine response is unknown', async () => {
    const handle = {
      useId: 'use-unknown',
      ownerUserId: 'user-1',
      machineName: 'devl',
      machineInstanceId: 'instance-1',
      ack: { epoch: 'epoch-1', evidenceId: 'evidence-1' },
    } satisfies AdmittedExecutionPath;

    const admit = vi.fn(() => Promise.resolve(handle));

    const settleConfirmed = vi.fn(() => Promise.resolve());

    const markUnknown = vi.fn(() => Promise.resolve());

    const client = asDouble<McpRuntimeClient>({
      discover: vi.fn(() =>
        Promise.resolve(discovery(discoveredTool('machine-one', 'unknown'))),
      ),
      close: vi.fn(() => Promise.resolve()),
      nativePath: () => ({
        canonicalPath: '/srv/work/.mcp-cwd',
        withExecutionPathAck: vi.fn(() => Promise.reject(new Error('lost'))),
      }),
    });

    const runtime = new McpRuntimeService(machineServers('stdio'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>(() =>
        Promise.resolve(client),
      ),
    });

    vi.spyOn(NativeFilesRepository.prototype, 'begin').mockResolvedValue(
      undefined,
    );
    vi.spyOn(RunEventsRepository.prototype, 'append').mockResolvedValue(
      asDouble({}),
    );
    runtime.onModuleInit();
    await flushAsync();
    const resolution = runtime.resolveDynamicTool('mcp__machine-one__unknown');

    if (resolution.state !== 'available') throw new Error('expected tool');

    const result = await resolution.executor.execute(
      {
        configuredCredentials: [],
        runId: 'run-1',
        nativeDeliverySequence: 1,
        userId: 'user-1',
        chatId: 'chat-1',
        tenantDb: {
          runAs: (_userId, fn) => Promise.resolve(fn(fakeDispatchDb)),
        },
        toolCallId: 'call-unknown',
        executionPaths: { admit, markUnknown, settleConfirmed },
      },
      {},
    );

    expect(result).toMatchObject({ status: 'error', type: 'outcome_unknown' });
    expect(markUnknown).toHaveBeenCalledWith({
      ownerUserId: 'user-1',
      useId: 'use-unknown',
    });
    expect(settleConfirmed).not.toHaveBeenCalled();
    await runtime.onModuleDestroy();
  });

  it('asks the Machine for the server and forwards its own fields', async () => {
    let config: McpMachineServerClientConfig | undefined;

    const runtime = new McpRuntimeService(machineServers('http'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((clientConfig) => {
        if ('transport' in clientConfig && clientConfig.transport === 'machine')
          config = clientConfig;

        return Promise.resolve(fakeClient());
      }),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(config).toMatchObject({
      serverId: 'machine-one',
      transport: 'machine',
      machine: 'devl',
      root: '/srv/work',
      server: 'one',
      kind: 'http',
    });
    expect(Object.keys(config ?? {}).sort()).toEqual([
      'kind',
      'machine',
      'onDiagnostic',
      'onDisconnect',
      'root',
      'server',
      'serverId',
      'signal',
      'transport',
    ]);
    expect(config?.onDiagnostic).toBeTypeOf('function');
    expect(config?.onDisconnect).toBeTypeOf('function');
    expect(config?.signal).toBeInstanceOf(AbortSignal);
    await runtime.onModuleDestroy();
  });

  it('relays a Machine server diagnostic through the runtime log', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);

    let diagnostic: ((text: string) => void) | undefined;

    const runtime = new McpRuntimeService(machineServers('http'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((config) => {
        diagnostic = 'onDiagnostic' in config ? config.onDiagnostic : undefined;

        return Promise.resolve(fakeClient());
      }),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(diagnostic).toBeTypeOf('function');
    diagnostic?.('the Machine relayed a line');
    expect(warn).toHaveBeenCalledWith(
      '[machine-one] the Machine relayed a line',
    );

    await runtime.onModuleDestroy();
  });

  it('wires a diagnostic sink onto a local child but not a server llame dials', async () => {
    let remote: McpServerClientConfig | undefined;
    let child: McpStdioServerClientConfig | undefined;

    const runtime = new McpRuntimeService(
      { ...servers('web'), ...stdioServers('local') },
      {
        clientFactory: vi.fn<McpRuntimeClientFactory>((config) => {
          if ('url' in config) remote = config;
          else if ('command' in config) child = config;

          return Promise.resolve(fakeClient());
        }),
        random: () => 0.5,
      },
    );

    runtime.onModuleInit();
    await flushAsync();

    expect(remote).toBeDefined();
    expect(child).toBeDefined();
    expect(Object.hasOwn(remote ?? {}, 'onDiagnostic')).toBe(false);
    expect(Object.hasOwn(child ?? {}, 'onDiagnostic')).toBe(true);
    await runtime.onModuleDestroy();
  });

  it('copies and freezes a Machine definition protected values at construction', async () => {
    const values: Array<string> = ['token-a', 'token-b'];
    let config: McpMachineServerClientConfig | undefined;

    const runtime = new McpRuntimeService(machineServers('stdio', values), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((clientConfig) => {
        if ('transport' in clientConfig && clientConfig.transport === 'machine')
          config = clientConfig;

        return Promise.resolve(fakeClient());
      }),
      random: () => 0.5,
    });

    values.push('token-later');

    runtime.onModuleInit();
    await flushAsync();

    expect(config?.protectedValues).toEqual(['token-a', 'token-b']);
    expect(config?.protectedValues).not.toBe(values);
    expect(Object.isFrozen(config?.protectedValues)).toBe(true);
    await runtime.onModuleDestroy();
  });

  it('leaves a Machine definition without protected values without the field', async () => {
    const captured: Array<McpMachineServerClientConfig> = [];

    const runtime = new McpRuntimeService(machineServers('stdio'), {
      clientFactory: vi.fn<McpRuntimeClientFactory>((config) => {
        if ('transport' in config && config.transport === 'machine')
          captured.push(config);

        return Promise.resolve(fakeClient());
      }),
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await flushAsync();

    expect(captured).toHaveLength(1);
    expect('protectedValues' in captured[0]).toBe(false);
    await runtime.onModuleDestroy();
  });

  it('refunds the fast-retry budget to a Machine HTTP server that held ready', async () => {
    vi.useFakeTimers();
    const disconnects: Array<() => void> = [];

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      if (clientFactory.mock.calls.length === 1) {
        return Promise.reject(new Error('ssh: connect refused'));
      }

      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(machineServers('http'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await vi.advanceTimersByTimeAsync(0);
    expect(clientFactory).toHaveBeenCalledTimes(1);

    // The first failure's reconnect: 0.5 of the 1s base delay.
    await vi.advanceTimersByTimeAsync(500);
    expect(clientFactory).toHaveBeenCalledTimes(2);

    disconnects[0]?.();
    await vi.advanceTimersByTimeAsync(499);
    expect(clientFactory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(clientFactory).toHaveBeenCalledTimes(3);

    await runtime.onModuleDestroy();
  });

  it('keeps the fast-retry ladder for a Machine stdio server held ready briefly', async () => {
    vi.useFakeTimers();
    const disconnects: Array<() => void> = [];

    const clientFactory = vi.fn<McpRuntimeClientFactory>((config) => {
      if (clientFactory.mock.calls.length === 1) {
        return Promise.reject(new Error('the Machine never answered mcp.open'));
      }

      disconnects.push(config.onDisconnect ?? (() => undefined));

      return Promise.resolve(fakeClient());
    });

    const runtime = new McpRuntimeService(machineServers('stdio'), {
      clientFactory,
      random: () => 0.5,
    });

    runtime.onModuleInit();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(clientFactory).toHaveBeenCalledTimes(2);

    disconnects[0]?.();
    await vi.advanceTimersByTimeAsync(999);
    expect(clientFactory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(clientFactory).toHaveBeenCalledTimes(3);

    await runtime.onModuleDestroy();
  });
});
