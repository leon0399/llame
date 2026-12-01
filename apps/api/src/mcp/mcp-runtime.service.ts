import {
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import {
  McpProtocolUnsupportedError,
  McpServerClient,
  type McpNativePathCapability,
  type McpCallOutcome,
  type McpDiscoveredTool,
  type McpDiscoveryResult,
  type McpMachineRuntimeDefinition,
  type McpMachineServerClientConfig,
  type McpServerClientConfig,
  type McpStdioServerClientConfig,
  type McpToolExecutor,
} from './mcp-server-client';
import { parseMcpToolId } from '@workspace/mcp-workspace';
import {
  type DynamicToolExecutorResolver,
  type DynamicToolResolution,
} from '../runs/snapshot-tool-execution';
import {
  hashToolDeclaration,
  type ToolUnavailableReason,
  type TurnToolCandidate,
} from '../tools/turn-tool-catalog';
import { capHeadResult } from '../tools/artifacts/spill';
import { NativeFilesRepository } from '../runs/native-files-repository';
import { RunEventsRepository } from '../runs/runs-repository';
import { type AdmittedExecutionPath } from '../execution-paths/execution-path-admission.service';
import { type Tool, type ToolContext, type ToolResult } from '../tools/types';
import { type UnknownRecord } from '@workspace/runtime-safety';
import {
  frozenRuntimeDefinition,
  isStdio,
  type McpRuntimeServerDefinition,
} from '@workspace/mcp-workspace';

export { type McpRuntimeServerDefinition } from '@workspace/mcp-workspace';

export type { McpMachineRuntimeDefinition } from './mcp-server-client';

const REFRESH_BASE_MS = 60 * 60 * 1000;
const REFRESH_JITTER_MS = REFRESH_BASE_MS * 0.2;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_CAP_MS = 5 * 60 * 1000;
const SHUTDOWN_DEADLINE_MS = 5000;

/**
 * Fast-retry budget for a stdio server (design.md D5). A remote server retries
 * indefinitely because reopening a socket is cheap and the usual cause is a
 * transient network fault; respawning a child process is neither, and the usual
 * cause there is a configuration error no number of attempts resolves. Once the
 * budget is spent the record settles, and recovery moves to the periodic
 * occasion below so a host condition that outlives the budget still clears
 * without a restart.
 */
export const STDIO_MAX_FAST_ATTEMPTS = 5;

/**
 * How long a session must hold `ready` before its end refunds the fast-retry
 * budget. Comfortably longer than the ladder itself (1+2+4+8+16s), so a server
 * cycling through the ladder cannot keep earning a fresh one.
 */
export const STDIO_STABLE_AFTER_MS = 60_000;

export type McpRuntimeClient = Pick<McpServerClient, 'discover' | 'close'> & {
  readonly nativePath?: () => McpNativePathCapability | undefined;
};

export type McpRuntimeServerState = Readonly<{
  serverId: string;
  state: 'available' | 'unavailable';
  reason?: ToolUnavailableReason;
}>;

/**
 * Everything a runtime record may be built from: a local definition from the
 * operator or Workspace configuration, or one that lives on a Machine.
 */
export type McpRuntimeDefinition =
  | McpRuntimeServerDefinition
  | McpMachineRuntimeDefinition;

export type McpRuntimeClientFactory = (
  config:
    | McpServerClientConfig
    | McpStdioServerClientConfig
    | McpMachineServerClientConfig,
) => Promise<McpRuntimeClient>;

export type McpRuntimeOptions = Readonly<{
  clientFactory?: McpRuntimeClientFactory;
  /** How a Machine server's client is built; absent means no Machine support. */
  machineClientFactory?: (
    config: McpMachineServerClientConfig,
  ) => Promise<McpRuntimeClient>;
  random?: () => number;
  now?: () => number;
}>;

export type McpDynamicToolResolution = DynamicToolResolution;

type LifecycleState = 'connecting' | 'ready' | 'reconnecting' | 'closing';

type RuntimeCatalogEntry = Readonly<{
  declarationHash: string;
  executor: Tool;
}>;

type RuntimeCatalog = Readonly<{
  entries: ReadonlyMap<string, RuntimeCatalogEntry>;
}>;

type RuntimeOperation = {
  readonly generation: number;
  readonly controller: AbortController;
  client?: McpRuntimeClient;
};

type ServerRecord = {
  readonly serverId: string;
  readonly definition: McpRuntimeDefinition;
  generation: number;
  state: LifecycleState;
  unavailableReason: ToolUnavailableReason;
  reconnectAttempt: number;
  /** When the current session reached `ready`; undefined when it never did. */
  readyAt?: number;
  catalog: RuntimeCatalog;
  rememberedIds: ReadonlySet<string>;
  client?: McpRuntimeClient;
  operation?: RuntimeOperation;
  timer?: ReturnType<typeof setTimeout>;
};

const EMPTY_CATALOG: RuntimeCatalog = Object.freeze({
  entries: new Map(),
});

/** The connected session `buildCatalog`/`createExecutor` build a catalog
 * entry's executor against — the three facts an in-flight tool call
 * re-checks are still current before it runs. */
type ConnectionContext = Readonly<{
  record: ServerRecord;
  generation: number;
  client: McpRuntimeClient;
}>;

type McpDispatchInput = {
  readonly context: ToolContext;
  readonly args: UnknownRecord;
  readonly toolId: string;
  readonly execute: McpToolExecutor;
  readonly nativePath?: McpNativePathCapability;
  readonly machineName?: string;
};

function unknownMcpOutcome(): McpCallOutcome {
  return {
    disposition: 'reconnect',
    result: {
      status: 'error',
      type: 'outcome_unknown',
      message:
        'The MCP operation may have executed; inspect the current state before retrying. It will not be repeated automatically.',
    },
  };
}

/** Whether this server is a child process — on this host, or on a Machine —
 *  which is what the fast-retry budget below is sized for. */
function restartsProcess(definition: McpRuntimeDefinition): boolean {
  if (definition.transport === 'machine') return definition.kind === 'stdio';

  return isStdio(definition);
}

/** Whether this server reports diagnostics the operator should see: a local
 *  child's stderr, or anything the Machine relays for it. */
function reportsDiagnostics(definition: McpRuntimeDefinition): boolean {
  return definition.transport === 'machine' || isStdio(definition);
}

/** A Machine definition's own fields, frozen; every other definition is the
 *  shared shape's to freeze. */
function frozenDefinition(
  definition: McpRuntimeDefinition,
): McpRuntimeDefinition {
  if (definition.transport !== 'machine') {
    return frozenRuntimeDefinition(definition);
  }

  const frozen: McpMachineRuntimeDefinition = {
    transport: 'machine',
    machine: definition.machine,
    root: definition.root,
    server: definition.server,
    kind: definition.kind,
    ...(definition.protectedValues !== undefined && {
      protectedValues: Object.freeze([...definition.protectedValues]),
    }),
  };

  return Object.freeze(frozen);
}

function defaultClientFactory(
  machineClientFactory: McpRuntimeOptions['machineClientFactory'],
): McpRuntimeClientFactory {
  return (config) => {
    if ('machine' in config) {
      if (machineClientFactory === undefined) {
        return Promise.reject(
          new Error(
            'This MCP server runs on a Machine, which is not configured.',
          ),
        );
      }

      return machineClientFactory(config);
    }

    return 'command' in config
      ? McpServerClient.connectStdio(config)
      : McpServerClient.connect(config);
  };
}

function clampRandom(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;

  if (value >= 1) return 1;

  return value;
}

function closeWithoutWaiting(client: McpRuntimeClient): void {
  void client.close().catch(() => undefined);
}

export class McpRuntimeService
  implements OnModuleInit, OnModuleDestroy, DynamicToolExecutorResolver
{
  private readonly records: ReadonlyArray<ServerRecord>;
  private readonly clientFactory: McpRuntimeClientFactory;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly inFlightOperations = new Set<Promise<void>>();
  private readonly logger = new Logger(McpRuntimeService.name);

  private startPromise: Promise<void> | undefined;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;

  constructor(
    servers: Readonly<Record<string, McpRuntimeDefinition>>,
    options: McpRuntimeOptions = {},
  ) {
    this.clientFactory =
      options.clientFactory ??
      defaultClientFactory(options.machineClientFactory);
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.records = Object.entries(servers).map(([serverId, definition]) => ({
      serverId,
      definition: frozenDefinition(definition),
      generation: 0,
      state: 'connecting',
      unavailableReason: 'source_connecting',
      reconnectAttempt: 0,
      catalog: EMPTY_CATALOG,
      rememberedIds: new Set(),
    }));
  }
  onModuleInit(): void {
    void this.start();
  }

  async start(): Promise<void> {
    if (this.startPromise !== undefined) return this.startPromise;

    if (this.shuttingDown) return;

    const operations = this.records.flatMap((record) => {
      const operation = this.beginConnect(record);

      return operation === undefined ? [] : [operation];
    });

    this.startPromise = Promise.allSettled(operations).then(() => undefined);
    await this.startPromise;
  }

  snapshotServerStates(): ReadonlyArray<McpRuntimeServerState> {
    return Object.freeze(
      this.records.map((record) =>
        record.state === 'ready'
          ? { serverId: record.serverId, state: 'available' as const }
          : {
              serverId: record.serverId,
              state: 'unavailable' as const,
              reason: record.unavailableReason,
            },
      ),
    );
  }

  snapshotServerIds(): ReadonlyArray<string> {
    return this.records.map(({ serverId }) => serverId);
  }

  snapshotCandidatesForServer(
    serverId: string,
  ): ReadonlyArray<TurnToolCandidate> {
    return this.snapshotCandidates().filter(
      (candidate) =>
        candidate.source.type === 'mcp' &&
        candidate.source.serverId === serverId,
    );
  }

  snapshotCandidates(): ReadonlyArray<TurnToolCandidate> {
    const candidates: Array<TurnToolCandidate> = [];

    for (const record of this.records) {
      if (record.state === 'ready') {
        for (const entry of record.catalog.entries.values()) {
          candidates.push(
            Object.freeze({
              source: Object.freeze({
                type: 'mcp' as const,
                serverId: record.serverId,
              }),
              state: 'available' as const,
              tool: entry.executor,
            }),
          );
        }
      } else {
        for (const id of record.rememberedIds) {
          candidates.push(
            Object.freeze({
              source: Object.freeze({
                type: 'mcp' as const,
                serverId: record.serverId,
              }),
              state: 'unavailable' as const,
              id,
              classification: 'unverified' as const,
              reason: record.unavailableReason,
            }),
          );
        }
      }
    }

    candidates.sort((left, right) => {
      const leftId = left.state === 'available' ? left.tool.id : left.id;
      const rightId = right.state === 'available' ? right.tool.id : right.id;

      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    });

    return Object.freeze(candidates);
  }

  resolveDynamicTool(id: string): McpDynamicToolResolution {
    const record = this.recordForToolId(id);

    if (record === undefined) return { state: 'not_dynamic' };

    if (record.state !== 'ready') return { state: 'unavailable' };
    const entry = record.catalog.entries.get(id);

    return entry === undefined
      ? { state: 'unavailable' }
      : {
          state: 'available',
          declarationHash: entry.declarationHash,
          executor: entry.executor,
        };
  }

  stop(): Promise<void> {
    this.shutdownPromise ??= this.shutdown();

    return this.shutdownPromise;
  }

  onModuleDestroy(): Promise<void> {
    return this.stop();
  }

  private recordForToolId(id: string): ServerRecord | undefined {
    return this.records.find((record) => this.isCanonicalToolId(record, id));
  }

  private isCanonicalToolId(record: ServerRecord, id: string): boolean {
    const parsed = parseMcpToolId(id);

    return parsed.success && parsed.serverId === record.serverId;
  }

  private beginConnect(record: ServerRecord): Promise<void> | undefined {
    if (this.shuttingDown || record.operation !== undefined) return undefined;

    if (record.timer !== undefined) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }

    record.generation += 1;
    record.state = record.generation === 1 ? 'connecting' : 'reconnecting';

    const operation: RuntimeOperation = {
      generation: record.generation,
      controller: new AbortController(),
    };

    record.operation = operation;
    const connection = this.connectAndDiscover(record, operation);
    this.trackOperation(connection);

    return connection;
  }

  /**
   * Connects `operation`'s client, or resolves `undefined` when it was
   * already fully handled (the operation went stale, or the disconnect
   * callback fired before this client was assigned) — never itself throws
   * after a client is assigned, so the caller's `client` stays accurate for
   * its own catch-block cleanup.
   */
  private async establishConnection(
    record: ServerRecord,
    operation: RuntimeOperation,
  ): Promise<McpRuntimeClient | undefined> {
    let callbackClient: McpRuntimeClient | undefined;
    let pendingDisconnect = false;

    const config:
      | McpServerClientConfig
      | McpStdioServerClientConfig
      | McpMachineServerClientConfig = {
      serverId: record.serverId,
      ...record.definition,
      ...(reportsDiagnostics(record.definition) && {
        onDiagnostic: (text: string) =>
          this.logger.warn(`[${record.serverId}] ${text}`),
      }),
      signal: operation.controller.signal,
      onDisconnect: () => {
        if (callbackClient !== undefined) {
          this.handleDisconnect(record, operation.generation, callbackClient);
        } else {
          pendingDisconnect = true;
        }
      },
    };

    const client = await this.clientFactory(config);
    callbackClient = client;
    operation.client = client;

    if (!this.isCurrentOperation(record, operation)) {
      closeWithoutWaiting(client);

      return undefined;
    }

    record.client = client;

    if (pendingDisconnect) {
      this.handleDisconnect(record, operation.generation, client);

      return undefined;
    }

    return client;
  }

  private async connectAndDiscover(
    record: ServerRecord,
    operation: RuntimeOperation,
  ): Promise<void> {
    let client: McpRuntimeClient | undefined;

    try {
      client = await this.establishConnection(record, operation);

      if (client === undefined) return;

      const result = await client.discover({
        signal: operation.controller.signal,
      });

      if (!this.isCurrentClient(record, operation.generation, client)) {
        closeWithoutWaiting(client);

        return;
      }

      const catalog = this.buildCatalog(
        { record, generation: operation.generation, client },
        result,
      );

      record.catalog = catalog;
      record.rememberedIds = new Set(catalog.entries.keys());
      record.state = 'ready';
      record.unavailableReason = 'source_disconnected';
      // Reaching `ready` starts the clock rather than refunding the budget.
      // A child that initializes, serves discovery, and then exits would
      // otherwise restart the count on every cycle and respawn forever; the
      // refund is decided when the session ends, by how long it lasted.
      record.readyAt = this.now();
      this.scheduleRefresh(record, operation.generation, client);
    } catch (error) {
      if (this.isCurrentOperation(record, operation)) {
        this.failCurrentOperation(
          record,
          operation,
          client,
          this.failureReason(error, client === undefined),
        );
      } else if (client !== undefined) {
        closeWithoutWaiting(client);
      }
    } finally {
      if (record.operation === operation) record.operation = undefined;
    }
  }

  private beginRefresh(
    record: ServerRecord,
    generation: number,
    client: McpRuntimeClient,
  ): void {
    if (
      this.shuttingDown ||
      record.operation !== undefined ||
      !this.isCurrentClient(record, generation, client)
    ) {
      return;
    }

    const operation: RuntimeOperation = {
      generation,
      controller: new AbortController(),
      client,
    };

    record.operation = operation;
    this.trackOperation(this.refresh(record, operation, client));
  }

  private trackOperation(operation: Promise<void>): void {
    this.inFlightOperations.add(operation);
    void operation.then(
      () => this.inFlightOperations.delete(operation),
      () => this.inFlightOperations.delete(operation),
    );
  }

  private async refresh(
    record: ServerRecord,
    operation: RuntimeOperation,
    client: McpRuntimeClient,
  ): Promise<void> {
    try {
      const result = await client.discover({
        signal: operation.controller.signal,
      });

      if (!this.isCurrentClient(record, operation.generation, client)) return;

      const catalog = this.buildCatalog(
        { record, generation: operation.generation, client },
        result,
      );

      if (!this.isCurrentClient(record, operation.generation, client)) return;
      record.catalog = catalog;
      record.rememberedIds = new Set(catalog.entries.keys());
      this.scheduleRefresh(record, operation.generation, client);
    } catch {
      if (this.isCurrentClient(record, operation.generation, client)) {
        this.transitionToReconnect(
          record,
          operation.generation,
          client,
          'discovery_failed',
        );
      }
    } finally {
      if (record.operation === operation) record.operation = undefined;
    }
  }

  private buildCatalog(
    connection: ConnectionContext,
    result: McpDiscoveryResult,
  ): RuntimeCatalog {
    const entries = new Map<string, RuntimeCatalogEntry>();

    for (const discovered of result.tools) {
      if (entries.has(discovered.definition.id)) {
        throw new Error('MCP discovery returned a duplicate admitted tool id.');
      }

      const declaration = {
        id: discovered.definition.id,
        description: discovered.definition.description,
        inputSchema: discovered.definition.inputSchema,
      };

      const declarationHash = hashToolDeclaration(declaration);
      entries.set(
        discovered.definition.id,
        Object.freeze({
          declarationHash,
          executor: this.createExecutor(
            connection,
            discovered,
            declarationHash,
          ),
        }),
      );
    }

    return Object.freeze({ entries });
  }

  /** Records MCP dispatches before invocation for Run recovery. */
  private async executeMcpDispatch(
    input: McpDispatchInput,
  ): Promise<McpCallOutcome> {
    const { context, toolId, nativePath, machineName } = input;
    const runId = context.runId;
    const toolCallId = context.toolCallId ?? toolId;

    if (runId === undefined) {
      return this.invokeMcp(input, undefined);
    }

    context.abortSignal?.throwIfAborted();

    const prior = await this.recordMcpAttempt({
      context,
      runId,
      toolCallId,
      toolId,
    });

    if (prior !== undefined) return { disposition: 'none', result: prior };

    this.afterMcpAttempt(context);

    const admission = await this.admitNativeMcpUse({
      context,
      runId,
      toolCallId,
      nativePath,
      machineName,
    });

    if (admission !== undefined && 'result' in admission) {
      return this.persistMcpResult(context, runId, toolCallId, admission);
    }

    const nativeHandle = admission;

    const observed = await this.invokeMcp(input, nativeHandle);

    const persisted = await this.persistMcpResult(
      context,
      runId,
      toolCallId,
      observed,
    );

    if (nativeHandle !== undefined)
      await this.settleNativeMcpUse(context, nativeHandle, persisted);

    return persisted;
  }

  private afterMcpAttempt(context: ToolContext): void {
    context.onMcpDispatchRecorded?.();
    context.abortSignal?.throwIfAborted();
  }

  private recordMcpAttempt(input: {
    context: ToolContext;
    runId: string;
    toolCallId: string;
    toolId: string;
  }): Promise<ToolResult | undefined> {
    return input.context.tenantDb.runAs(input.context.userId, (db) =>
      new NativeFilesRepository(db).begin({
        runId: input.runId,
        userId: input.context.userId,
        fence: { bound: false },
        deliverySequence: input.context.nativeDeliverySequence,
        attemptId: input.context.attemptId,
        toolCallId: input.toolCallId,
        operation: 'mcp',
        path: input.toolId,
      }),
    );
  }

  private async admitNativeMcpUse(input: {
    context: ToolContext;
    runId: string;
    toolCallId: string;
    nativePath: McpNativePathCapability | undefined;
    machineName: string | undefined;
  }): Promise<AdmittedExecutionPath | McpCallOutcome | undefined> {
    const { context, runId, toolCallId, nativePath, machineName } = input;

    if (nativePath === undefined) return undefined;

    if (context.executionPaths === undefined || machineName === undefined) {
      return {
        disposition: 'call_local',
        result: {
          status: 'error',
          type: 'executor_unavailable',
          message: 'The MCP tool is unavailable.',
        },
      };
    }

    try {
      return await context.executionPaths.admit({
        ownerUserId: context.userId,
        chatId: context.chatId,
        runId,
        source: { kind: 'native_attempt', toolCallId },
        machineName,
        canonicalPath: nativePath.canonicalPath,
        fileOperation: false,
      });
    } catch {
      return {
        disposition: 'call_local',
        result: {
          status: 'error',
          type: 'executor_unavailable',
          message: 'The MCP tool is unavailable.',
        },
      };
    }
  }

  private async invokeMcp(
    input: McpDispatchInput,
    nativeHandle: AdmittedExecutionPath | undefined,
  ): Promise<McpCallOutcome> {
    const { context, args, toolId, execute, nativePath } = input;
    const toolCallId = context.toolCallId ?? toolId;

    try {
      const invoke = () =>
        execute(args, {
          toolCallId,
          messages: [],
          abortSignal: context.abortSignal,
        });

      const outcome =
        nativeHandle === undefined || nativePath === undefined
          ? await invoke()
          : await nativePath.withExecutionPathAck(nativeHandle.ack, invoke);

      return {
        ...outcome,
        result: await capHeadResult(context, toolId, outcome.result),
      };
    } catch {
      if (nativeHandle !== undefined && context.executionPaths !== undefined) {
        await context.executionPaths
          .markUnknown({
            ownerUserId: context.userId,
            useId: nativeHandle.useId,
          })
          .catch(() => undefined);
      }

      return unknownMcpOutcome();
    }
  }

  private async settleNativeMcpUse(
    context: ToolContext,
    handle: AdmittedExecutionPath,
    outcome: McpCallOutcome,
  ): Promise<void> {
    const executionPaths = context.executionPaths;

    if (executionPaths === undefined) return;

    const known =
      outcome.disposition !== 'reconnect' &&
      (outcome.result.status === 'success' ||
        (outcome.result.status === 'error' &&
          (outcome.result.type === 'remote_error' ||
            outcome.result.type === 'invalid_input')));

    if (!known) {
      await executionPaths
        .markUnknown({ ownerUserId: context.userId, useId: handle.useId })
        .catch(() => undefined);

      return;
    }

    await executionPaths
      .settleConfirmed(handle)
      .catch(() =>
        executionPaths
          .markUnknown({ ownerUserId: context.userId, useId: handle.useId })
          .catch(() => undefined),
      );
  }

  private async persistMcpResult(
    context: ToolContext,
    runId: string,
    toolCallId: string,
    outcome: McpCallOutcome,
  ): Promise<McpCallOutcome> {
    try {
      await context.tenantDb.runAs(context.userId, (db) =>
        new RunEventsRepository(db).append(runId, 'native.result', {
          toolCallId,
          result: outcome.result,
        }),
      );

      return outcome;
    } catch {
      return {
        disposition: outcome.disposition,
        result: {
          status: 'error',
          type: 'outcome_unknown',
          message:
            'The MCP operation may have executed; inspect the current state before retrying. It will not be repeated automatically.',
        },
      };
    }
  }

  private createExecutor(
    connection: ConnectionContext,
    discovered: McpDiscoveredTool,
    declarationHash: string,
  ): Tool {
    const definition = discovered.definition;

    return Object.freeze({
      id: definition.id,
      description: definition.description,
      classification: 'unverified',
      inputSchema: definition.inputSchema,
      execute: (context: ToolContext, args: UnknownRecord) =>
        this.runMcpExecutor({
          connection,
          definition,
          declarationHash,
          execute: discovered.execute,
          context,
          args,
        }),
    });
  }

  private async runMcpExecutor(input: {
    connection: ConnectionContext;
    definition: McpDiscoveredTool['definition'];
    declarationHash: string;
    execute: McpToolExecutor;
    context: ToolContext;
    args: UnknownRecord;
  }): Promise<ToolResult> {
    const { connection, definition, declarationHash, context, args } = input;
    const current = connection.record.catalog.entries.get(definition.id);

    if (
      !this.executorIsCurrent(
        connection,
        current?.declarationHash,
        declarationHash,
      )
    ) {
      return {
        status: 'error',
        type: 'not_available',
        message: `Tool "${definition.id}" is not available.`,
      };
    }

    const outcome = await this.executeMcpDispatch({
      context,
      args,
      toolId: definition.id,
      execute: input.execute,
      ...this.nativeMcpInput(connection.record, connection.client),
    });

    if (outcome.disposition === 'reconnect')
      this.handleDisconnect(
        connection.record,
        connection.generation,
        connection.client,
      );

    return outcome.result;
  }

  private nativeMcpInput(
    record: ServerRecord,
    client: McpRuntimeClient,
  ): Pick<McpDispatchInput, 'nativePath' | 'machineName'> {
    return {
      nativePath: client.nativePath?.(),
      machineName:
        record.definition.transport === 'machine'
          ? record.definition.machine
          : undefined,
    };
  }

  private executorIsCurrent(
    connection: ConnectionContext,
    currentHash: string | undefined,
    declarationHash: string,
  ): boolean {
    const { record, generation, client } = connection;

    return (
      !this.shuttingDown &&
      record.generation === generation &&
      record.client === client &&
      record.state === 'ready' &&
      currentHash === declarationHash
    );
  }

  private failCurrentOperation(
    record: ServerRecord,
    operation: RuntimeOperation,
    client: McpRuntimeClient | undefined,
    reason: ToolUnavailableReason,
  ): void {
    operation.controller.abort();
    record.catalog = EMPTY_CATALOG;
    record.state = 'reconnecting';
    record.unavailableReason = reason;

    if (record.client === client) record.client = undefined;

    if (client !== undefined) closeWithoutWaiting(client);
    this.noteSessionEnded(record);
    this.scheduleReconnect(record);
  }

  private handleDisconnect(
    record: ServerRecord,
    generation: number,
    client: McpRuntimeClient,
  ): void {
    if (this.shuttingDown) return;

    if (!this.isCurrentClient(record, generation, client)) {
      closeWithoutWaiting(client);

      return;
    }

    this.transitionToReconnect(
      record,
      generation,
      client,
      'source_disconnected',
    );
  }

  private transitionToReconnect(
    record: ServerRecord,
    generation: number,
    client: McpRuntimeClient,
    reason: ToolUnavailableReason,
  ): void {
    if (!this.isCurrentClient(record, generation, client)) return;

    if (record.timer !== undefined) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }

    record.catalog = EMPTY_CATALOG;
    record.state = 'reconnecting';
    record.unavailableReason = reason;
    record.client = undefined;
    record.generation += 1;

    if (record.operation?.client === client) {
      record.operation.controller.abort();
      record.operation = undefined;
    }

    closeWithoutWaiting(client);
    this.noteSessionEnded(record);
    this.scheduleReconnect(record);
  }

  private scheduleRefresh(
    record: ServerRecord,
    generation: number,
    client: McpRuntimeClient,
  ): void {
    if (
      this.shuttingDown ||
      !this.isCurrentClient(record, generation, client)
    ) {
      return;
    }

    if (record.timer !== undefined) clearTimeout(record.timer);
    const delay = this.refreshDelay();

    const timer = setTimeout(() => {
      if (record.timer !== timer) return;
      record.timer = undefined;

      if (!this.isCurrentClient(record, generation, client)) return;
      this.beginRefresh(record, generation, client);
    }, delay);

    record.timer = timer;
  }

  /** The 48-72 minute jittered periodic cadence, shared by refresh and settled retry. */
  private refreshDelay(): number {
    return Math.floor(
      REFRESH_BASE_MS -
        REFRESH_JITTER_MS +
        clampRandom(this.random()) * REFRESH_JITTER_MS * 2,
    );
  }

  /**
   * Refunds the retry budget only to a session that proved itself.
   *
   * A momentary blip after a long healthy run should get the fast ladder
   * again. A child that dies as fast as it starts should not: without this,
   * each brief `ready` reset the counter, the settled state was unreachable,
   * and llame would respawn a crash-looping server about once a second for as
   * long as it stayed configured.
   */
  private noteSessionEnded(record: ServerRecord): void {
    const readyAt = record.readyAt;
    record.readyAt = undefined;

    if (readyAt === undefined) return;

    // Remote is untouched by design (D5): reopening a socket is cheap, its
    // backoff is unbounded anyway, and any complete success refunds it.
    if (!restartsProcess(record.definition)) {
      record.reconnectAttempt = 0;

      return;
    }

    if (this.now() - readyAt >= STDIO_STABLE_AFTER_MS) {
      record.reconnectAttempt = 0;
    }
  }

  private scheduleReconnect(record: ServerRecord): void {
    if (this.shuttingDown || record.timer !== undefined) return;
    const generation = record.generation;

    // A settled stdio record stays scheduled, but on the periodic occasion
    // rather than the exponential one: the fast budget is for a momentary
    // blip, and this path is for a condition that outlives it.
    const settled =
      restartsProcess(record.definition) &&
      record.reconnectAttempt >= STDIO_MAX_FAST_ATTEMPTS;

    const delay = settled
      ? this.refreshDelay()
      : Math.floor(
          clampRandom(this.random()) *
            Math.min(
              RECONNECT_CAP_MS,
              RECONNECT_BASE_MS * 2 ** Math.min(record.reconnectAttempt, 1024),
            ),
        );

    record.reconnectAttempt = Math.min(record.reconnectAttempt + 1, 1024);

    const timer = setTimeout(() => {
      if (record.timer !== timer) return;
      record.timer = undefined;

      if (
        this.shuttingDown ||
        record.generation !== generation ||
        record.state !== 'reconnecting'
      ) {
        return;
      }

      void this.beginConnect(record);
    }, delay);

    record.timer = timer;
  }

  private failureReason(
    error: unknown,
    initializeFailed: boolean,
  ): ToolUnavailableReason {
    if (error instanceof McpProtocolUnsupportedError) {
      return 'protocol_unsupported';
    }

    return initializeFailed ? 'source_disconnected' : 'discovery_failed';
  }

  private isCurrentOperation(
    record: ServerRecord,
    operation: RuntimeOperation,
  ): boolean {
    return (
      !this.shuttingDown &&
      record.operation === operation &&
      record.generation === operation.generation
    );
  }

  private isCurrentClient(
    record: ServerRecord,
    generation: number,
    client: McpRuntimeClient,
  ): boolean {
    return (
      !this.shuttingDown &&
      record.generation === generation &&
      record.client === client
    );
  }

  private async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const clients = new Set<McpRuntimeClient>();
    const operations = [...this.inFlightOperations];

    for (const record of this.records) {
      if (record.timer !== undefined) {
        clearTimeout(record.timer);
        record.timer = undefined;
      }

      record.generation += 1;
      record.state = 'closing';
      record.catalog = EMPTY_CATALOG;

      if (record.client !== undefined) clients.add(record.client);

      if (record.operation !== undefined) {
        record.operation.controller.abort();

        if (record.operation.client !== undefined) {
          clients.add(record.operation.client);
        }
      }

      record.client = undefined;
      record.operation = undefined;
    }

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(resolve, SHUTDOWN_DEADLINE_MS);
    });

    try {
      await Promise.race([
        Promise.allSettled([
          ...operations,
          ...[...clients].map((client) => client.close()),
        ]),
        deadline,
      ]);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    }
  }
}
