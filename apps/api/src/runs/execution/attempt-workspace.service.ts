import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  WorkspaceMcpClients,
  type WorkspaceMcpKey,
  type WorkspaceMcpListingCell,
} from '../../mcp/workspace-mcp-clients';
import { type PermissionMode } from '../../db/schema/permission-mode';
import {
  DYNAMIC_TOOL_EXECUTOR_RESOLVER,
  type DynamicToolExecutorResolver,
} from '../snapshot-tool-execution';
import { type Chat } from '../../db/schema';
import {
  decideMachineWorkspace,
  decideUnboundMachine,
  detachedBinding,
} from '../machine-workspace';
import { type WorkspaceDetachReason } from '../../chats/workspace-binding';
import { WorkspaceBindingRepository } from '../../chats/workspace-binding.repository';
import { RunNotRunnableError } from '../run-not-runnable.error';
import { TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { TOOL_PERMISSION_POLICY } from '../../tools/permissions/permission-policy.module';
import { type CompiledPolicy } from '../../tools/permissions/types';
import { AttemptSkillCatalogs } from './attempt-skill-catalogs.service';
import { MachineConnector } from '../../machines/machine-connector.service';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  WorkspacePreparation,
} from '../run-execution.service';

@Injectable()
export class AttemptWorkspace {
  private readonly logger = new Logger(AttemptWorkspace.name);

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(TOOL_PERMISSION_POLICY)
    private readonly permissionPolicy: CompiledPolicy,
    private readonly attemptSkillCatalogs: AttemptSkillCatalogs,
    @Optional()
    @Inject(MachineConnector)
    private readonly machineConnector?: MachineConnector,
    @Optional()
    @Inject(WorkspaceMcpClients)
    private readonly workspaceMcp?: WorkspaceMcpClients,
    @Optional()
    @Inject(DYNAMIC_TOOL_EXECUTOR_RESOLVER)
    private readonly dynamicToolResolver?: DynamicToolExecutorResolver,
  ) {}

  beginWorkspaceAttempt(
    chatId: string,
    key: WorkspaceMcpKey | undefined,
  ): () => void {
    const clients = this.workspaceMcp;

    if (clients === undefined) return () => {};

    if (key !== undefined) clients.beginAttempt(key);
    let ended = false;

    return () => {
      if (ended) return;
      ended = true;
      clients.endAttempt(chatId);
    };
  }

  /**
   * Prepare this Chat's Workspace MCP clients for the attempt. A `read-only`
   * attempt starts none — it still discards stale generations and lists the
   * binding's configuration once into the attempt's memory — while every other
   * mode keeps the ordinary start.
   */
  async startWorkspaceMcp(
    chatId: string,
    key: WorkspaceMcpKey | undefined,
    mode: PermissionMode,
    listing: WorkspaceMcpListingCell,
  ): Promise<WorkspaceMcpKey | undefined> {
    const clients = this.workspaceMcp;

    // Without clients no key reaches anything downstream: the resolver, the
    // attempt hold, and the catalog all require `this.workspaceMcp`.
    if (clients === undefined) return undefined;

    if (key === undefined) {
      await clients.stopForChat(chatId);

      return undefined;
    }

    if (mode === 'read-only') {
      await Promise.all([
        clients.stopStale(key),
        clients.listUnstartedOnce(listing, key),
      ]);

      return undefined;
    }

    await clients.startForChat(key);

    return key;
  }

  attemptDynamicResolver(
    key: WorkspaceMcpKey | undefined,
  ): DynamicToolExecutorResolver | undefined {
    if (key === undefined || this.workspaceMcp === undefined) {
      return this.dynamicToolResolver;
    }

    return this.workspaceMcp.resolverFor(key, this.dynamicToolResolver);
  }

  /**
   * The Chat's bound Workspace identity, absent unless the preparation carries
   * a root, the Chat row, and its binding generation.
   */
  workspaceMcpKey(
    preparation: WorkspacePreparation,
  ): WorkspaceMcpKey | undefined {
    const root = preparation.root;
    const chat = preparation.chat;
    const generation = chat?.workspaceGeneration;

    if (root === undefined || chat === undefined || generation === undefined) {
      return undefined;
    }

    return { chatId: chat.id, root, generation };
  }

  /**
   * The attempt's binding re-check, and the availability of the Machine it
   * addresses. An unreachable Machine is NOT a detached Workspace: the binding
   * persists, every operation that addresses that Machine fails with
   * `machine_unavailable`, and the attempt records the availability transition
   * it tells. Only a Machine the operator removed, or one this worker cannot
   * reach at all, detaches.
   */
  async prepareWorkspace(
    input: ExecuteRunInput,
    nativeDeliverySequence: number,
    attemptId: string,
    chat: Chat | undefined,
    effectivePermissionMode: PermissionMode,
  ): Promise<WorkspacePreparation> {
    const root = chat?.workspaceRoot;
    const executorId = chat?.workspaceExecutorId;
    const generation = chat?.workspaceGeneration;

    const identity = {
      runId: input.runId,
      deliverySequence: nativeDeliverySequence,
      signal: input.abortSignal,
    };

    if (
      root === undefined ||
      root === null ||
      executorId === undefined ||
      executorId === null ||
      generation === undefined
    ) {
      // An unbound Chat still addresses a Machine: `machines.default`.
      return {
        root: undefined,
        chat,
        detaching: false,
        machine:
          chat?.workspacePin != null
            ? undefined
            : await decideUnboundMachine({
                connector: this.machineConnector,
                identity,
              }),
      };
    }

    const decision = await decideMachineWorkspace({
      connector: this.machineConnector,
      // The stored executor id IS the Machine name (host-as-machine D3).
      machineName: executorId,
      root,
      effectivePermissionMode,
      toolAllowlist: this.instanceConfig.config.tools.allowed,
      permissionPolicy: this.permissionPolicy,
      identity,
      attemptId,
      skillCatalogs: this.attemptSkillCatalogs.machineSkillCatalogs,
      skillDirectories: this.instanceConfig.config.skills.directories,
      warn: (message) => this.logger.warn(message),
    });

    if (decision.kind === 'detach') {
      return this.detachWorkspace({
        input,
        nativeDeliverySequence,
        attemptId,
        chat,
        generation,
        reason: decision.reason,
        removedMachine: decision.removedMachine,
      });
    }

    return {
      root,
      chat,
      detaching: false,
      machine: decision.machine,
    };
  }

  /**
   * Detach the binding with its reason. The detached Chat row is the local
   * copy the attempt reads its narration from, so the generation it reported
   * and the reason it stores are applied together. A detached Machine binding
   * keeps the Machine's name, which the row no longer holds, so the notice can
   * name the Machine the operator removed.
   */
  private async detachWorkspace(params: {
    input: ExecuteRunInput;
    nativeDeliverySequence: number;
    attemptId: string;
    chat: Chat | undefined;
    generation: number;
    reason: WorkspaceDetachReason;
    /** The Machine this detach removed from the binding, when it had one. */
    removedMachine?: string;
  }): Promise<WorkspacePreparation> {
    const detached = await this.tenantDb.runAs(params.input.userId, (tx) =>
      new WorkspaceBindingRepository(tx).detach({
        chatId: params.input.chatId,
        ownerUserId: params.input.userId,
        runId: params.input.runId,
        deliverySequence: params.nativeDeliverySequence,
        attemptId: params.attemptId,
        expectedGeneration: params.generation,
        reason: params.reason,
      }),
    );

    if (detached === 'fence_lost') {
      throw new RunNotRunnableError(params.input.runId);
    }

    if (detached === 'detached') {
      await this.workspaceMcp?.stopForChat(params.input.chatId);

      return {
        root: undefined,
        detaching: true,
        ...detachedBinding({
          chat: params.chat,
          generation: params.generation,
          reason: params.reason,
          removedMachine: params.removedMachine,
        }),
      };
    }

    // A concurrent enter/exit won the generation compare-and-set. Do not
    // reuse the root that failed this attempt's checks.
    return { root: undefined, chat: params.chat, detaching: false };
  }
}
