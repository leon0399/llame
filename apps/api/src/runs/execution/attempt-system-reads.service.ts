import { systemReadTool } from '../../tools/registry';
import type { SshClient } from '../../ssh/ssh-client';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { hostFilesEnabled } from '../../tools/artifacts';
import { type WorkspaceRootCell } from '../../machines/workspace-path';
import { type PermissionMode } from '../../db/schema/permission-mode';
import {
  type KnowledgeToolResolver,
  type MachineStatusReader,
  type ToolContext,
  type ToolResult,
} from '../../tools/types';
import { configuredCredentials } from '../../instance-config/configured-credentials';
import { workerDeadAfterSeconds } from '../../jobs/worker-liveness';
import { machineAttemptKey } from '../machine-attempt';
import { type ToolActivityOrigin } from '../run-events/tool-activity-origin';
import { type PermissionDecision } from '../../db/schema';
import { RunEventsRepository } from '../runs-repository';
import { type DerivedDecisionRecord } from '../../tools/permissions';
import { bindOwnerRunner, TenantDbService } from '../../db/tenant-db.service';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { KnowledgeToolRuntimeResolver } from '../../knowledge/knowledge-tool-runtime-resolver';
import { TOOL_PERMISSION_POLICY } from '../../tools/permission-policy.module';
import { type CompiledPolicy } from '../../tools/permissions';
import { ModelsService } from '../../models/models.service';
import { AttemptSkillCatalogs } from './attempt-skill-catalogs.service';
import { SshTransport } from '../../ssh/ssh-transport.service';
import { MachineConnector } from '../../machines/machine-connector.service';
import { MachinesService } from '../../machines/machines.service';
import { ExecutorGit } from '../../machines/executor-git.service';
import {
  DecisionsService,
  type DecisionJudge,
} from '../../decisions/decisions.service';
import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  RunModelCapability,
  ToolCompletedEventPayload,
} from '../run-execution.service';

@Injectable()
export class AttemptSystemReads {
  /** The process-wide `ssh://` client; absent without the `ssh` section. */
  private readonly sshClient: SshClient | undefined;

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(KnowledgeToolRuntimeResolver)
    private readonly knowledgeResolver: KnowledgeToolResolver,
    @Inject(TOOL_PERMISSION_POLICY)
    private readonly permissionPolicy: CompiledPolicy,
    @Inject(ModelsService)
    private readonly models: RunModelCapability,
    private readonly attemptSkillCatalogs: AttemptSkillCatalogs,
    sshTransport: SshTransport,
    @Optional()
    @Inject(MachineConnector)
    private readonly machineConnector?: MachineConnector,
    @Optional()
    @Inject(MachinesService)
    private readonly machinesStatus?: MachineStatusReader,
    @Optional()
    @Inject(ExecutorGit)
    private readonly executorGit?: ExecutorGit,
    @Inject(DecisionsService)
    private readonly decisions?: DecisionJudge,
  ) {
    this.sshClient = sshTransport.client;
  }

  /** `bash` allowlisted on a process that hosts a Machine (D10). */
  artifactHostFilesEnabled(): boolean {
    return hostFilesEnabled(this.instanceConfig.config);
  }

  /**
   * The trusted context for a system-origin read (skill activation, the
   * accepted-turn instructions load): the same fields the model's own tool
   * context carries, built from the RUN's identity. Deliberately no
   * `timeoutMs`: every system-origin read goes through `runTool`, whose
   * `prepareToolExecution` derives the per-call deadline from the tool or
   * `tools.callTimeoutSeconds` and overwrites whatever this context carried.
   */
  buildSystemReadContext(
    input: ExecuteRunInput,
    nativeDeliverySequence: number,
    workspaceRoot: WorkspaceRootCell,
    effectivePermissionMode: PermissionMode,
    attemptId: string,
  ): ToolContext {
    return {
      runId: input.runId,
      localMachine: this.machineConnector?.localMachine(),
      defaultMachine: this.machineConnector?.defaultMachine(),
      nativeDeliverySequence,
      productUserAgent: this.instanceConfig.productUserAgent,
      userId: input.userId,
      chatId: input.chatId,
      workspaceRoot,
      ownerDb: bindOwnerRunner(this.tenantDb, input.userId),
      abortSignal: input.abortSignal,
      knowledgeResolver: this.knowledgeResolver,
      skillCatalog: this.attemptSkillCatalogs.skillCatalogFor(
        workspaceRoot.current(),
        attemptId,
      ),
      permissionPolicy: this.permissionPolicy,
      configuredCredentials: configuredCredentials(this.instanceConfig.config),
      webAdapters: this.instanceConfig.config.tools.webAdapters,
      webSearch: this.instanceConfig.config.webSearch,
      grepBounds: this.instanceConfig.config.tools.grep,
      ...this.artifactReadContext(),
      callTimeoutSeconds: this.instanceConfig.config.tools.callTimeoutSeconds,
      workerDeadAfterSeconds: workerDeadAfterSeconds(
        this.instanceConfig.config,
      ),
      modelClients: this.models,
      decisions: this.decisions,
      permissionMode: effectivePermissionMode,
      machines: this.machineConnector,
      machineStatus: this.machinesStatus,
      machineAttemptKey: machineAttemptKey(input.runId, nativeDeliverySequence),
      sshClient: this.sshClient,
      executorGit: this.executorGit,
    };
  }

  /**
   * The artifact surface of a Run (tool-result-artifacts "An artifact needs a
   * way to read it"): the operator byte bound, whether `read` is allowlisted,
   * and whether the Run also keeps host files. `capHeadResult` and `bash`
   * evaluate the `read` group on the locator; the host files are written only
   * when `artifactHostFiles` holds (design D10).
   */
  artifactReadContext(): Pick<
    ToolContext,
    'artifactMaxBytes' | 'artifactReadable' | 'artifactHostFiles'
  > {
    const { artifacts, allowed } = this.instanceConfig.config.tools;

    return {
      artifactMaxBytes: artifacts.maxBytes,
      artifactReadable: allowed.includes('read'),
      artifactHostFiles: this.artifactHostFilesEnabled(),
    };
  }

  /**
   * Durable audit for one system-origin read (skill activation, the
   * accepted-turn instructions load).
   *
   * The `requested` write is awaited BEFORE the read dispatches — the awaited
   * admission callback #763 already supplies for model-origin calls — so an
   * audit failure prevents the file from being opened rather than trailing it.
   * Every record carries the origin discriminator, which is what keeps this
   * activity out of the assistant transcript and the live UI stream while
   * leaving it in the owner-scoped event log.
   *
   * A denied read emits requested then completed, with no `tool.started`: the
   * call never genuinely ran, and the same convention holds for the model's own
   * refused calls.
   */
  async recordSystemReadAdmission(
    input: ExecuteRunInput,
    toolCallId: string,
    toolInput: { readonly path: string },
    origin: ToolActivityOrigin,
    decision: PermissionDecision,
  ): Promise<void> {
    await this.tenantDb.runAs(input.userId, async (tx) => {
      const events = new RunEventsRepository(tx);
      await events.append(input.runId, 'tool.requested', {
        toolCallId,
        toolName: 'read',
        input: toolInput,
        permission: decision,
        origin,
      });

      // Started only for an allowed call, and only after the request is
      // durable — the same ordering the model-initiated path uses.
      if (decision.decision === 'allow') {
        await events.append(input.runId, 'tool.started', {
          toolCallId,
          toolName: 'read',
          classification: systemReadTool().classification,
        });
      }
    });
  }

  async recordSystemReadCompletion(
    input: ExecuteRunInput,
    toolCallId: string,
    origin: ToolActivityOrigin,
    result: ToolResult,
    derivedDecisions?: ReadonlyArray<DerivedDecisionRecord>,
  ): Promise<void> {
    await this.tenantDb.runAs(input.userId, (tx) => {
      const payload: ToolCompletedEventPayload = {
        toolCallId,
        toolName: 'read',
        status: result.status,
        output: result,
        origin,
      };

      if (derivedDecisions !== undefined && derivedDecisions.length > 0) {
        payload.derivedDecisions = derivedDecisions;
      }

      return new RunEventsRepository(tx).append(
        input.runId,
        'tool.completed',
        payload,
      );
    });
  }
}
