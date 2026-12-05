import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InstanceConfigService } from '../instance-config/instance-config.service';
import { createFailoverDecision } from '../models/model-failover';
import { PostgresChangeListener } from '../live/change-listener';
import { CompactionModule } from '../compaction/compaction.module';
import { DecisionsModule } from '../decisions/decisions.module';
import { RecencyDigestModule } from '../chats/recency-digest.module';
import { GitStateModule } from '../git-state/git-state.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { MachinesModule } from '../machines/machines.module';
import { MachineConnector } from '../machines/machine-connector.service';
import { McpRuntimeModule } from '../mcp/mcp-runtime.module';
import { McpRuntimeService } from '../mcp/mcp-runtime.service';
import { WorkspaceMcpClients } from '../mcp/workspace-mcp-clients';
import { MemoryModule } from '../memory/memory.module';
import { ModelsModule } from '../models/models.module';
import { PersonalizationModule } from '../personalization/personalization.module';
import { QueueModule } from '../queue/queue.module';
import { SearchModule } from '../search/search.module';
import { SkillsModule } from '../skills/skills.module';
import { SshTransport } from '../ssh/ssh-transport.service';
import { SystemPromptsModule } from '../system-prompts/system-prompts.module';
import { TitlesModule } from '../titles/titles.module';
import { AttemptContextPreparation } from './execution/attempt-context-preparation.service';
import { AttemptSkillCatalogs } from './execution/attempt-skill-catalogs.service';
import { AttemptStagedContextService } from './execution/attempt-staged-context.service';
import { AttemptGitObservation } from './execution/attempt-git-observation.service';
import { CompactionCheckpoints } from './execution/compaction-checkpoints.service';
import { RunSuspension } from './execution/run-suspension.service';
import { CompactionBoundary } from './execution/compaction-boundary.service';
import { WakeBoundary } from './execution/wake-boundary.service';
import { CompactionTrigger } from './execution/compaction-trigger.service';
import { CompactionCompletion } from './execution/compaction-completion.service';
import { AttemptSettlement } from './execution/attempt-settlement.service';
import { AttemptInstructionFiles } from './execution/attempt-instruction-files.service';
import { AttemptSkillActivation } from './execution/attempt-skill-activation.service';
import { AttemptSystemReads } from './execution/attempt-system-reads.service';
import { AttemptWorkspace } from './execution/attempt-workspace.service';
import { PostTurnWork } from './execution/post-turn-work.service';
import { RunSettlement } from './execution/run-settlement.service';
import {
  RunExecutionService,
  RUN_MODEL_SWITCH_DECISION,
} from './run-execution.service';
import { RunStreamBridgeService } from './run-stream-bridge';
import { RunsModule } from './runs.module';
import { RunQueueModule } from './run-queue.module';
import { RUN_CONTROL_CHANNEL, RUN_CONTROL_LISTENER } from './run-control';
import { RunControlListenerService } from './control/run-control-listener.service';
import { RunsWorkerService } from './execution/runs-worker.service';
import { DYNAMIC_TOOL_EXECUTOR_RESOLVER } from './snapshot-tool-execution';
import { IN_RUN_CONTEXT_PRODUCER } from './in-run-context-items';
import { createInstructionsProducer } from '../instructions/instructions-producer';
import { WorkerHeartbeatService } from '../jobs/worker-heartbeat.service';
import { BashJobRegistry } from '../jobs/bash-job-registry';
import { BashJobRegistryRunStageService } from '../jobs/bash-job-registry-run-stage.service';
import { WorkerShutdownService } from '../jobs/worker-shutdown.service';
import { JobNoticeRunService } from './job-notice-run.service';
import { CompactionRunService } from './compaction/compaction-run.service';

/**
 * RunWorkerModule (#48/#50) — the run EXECUTION side: queue consumers
 * (RunsWorkerService), the transport-agnostic executor, the publish seam
 * (RunDispatchService), and the run-event → UI stream bridge. This is the
 * module the dedicated worker entrypoint (#116) boots; the api process
 * imports it too while consumers are co-located (v0.2).
 *
 * Prompt rendering, tool-catalog composition, and context-item derivation
 * happen here at execution time — SystemPromptsModule, PersonalizationModule,
 * MemoryModule, RecencyDigestModule, and McpRuntimeModule provide the services
 * RunExecutionService needs.
 *
 * Boundary rule: everything queue-shaped lives HERE — callers dispatch runs
 * and read the bridge, and never see queue names or payloads.
 */
@Module({
  imports: [
    QueueModule,
    RunQueueModule,
    ModelsModule,
    CompactionModule,
    DecisionsModule,
    KnowledgeModule,
    SkillsModule,
    TitlesModule,
    RunsModule,
    SearchModule,
    McpRuntimeModule,
    SystemPromptsModule,
    PersonalizationModule,
    MemoryModule,
    RecencyDigestModule,
    MachinesModule,
    GitStateModule,
  ],
  providers: [
    RunExecutionService,
    AttemptStagedContextService,
    AttemptSkillCatalogs,
    AttemptContextPreparation,
    PostTurnWork,
    RunSettlement,
    AttemptWorkspace,
    SshTransport,
    AttemptSystemReads,
    AttemptInstructionFiles,
    AttemptSkillActivation,
    AttemptGitObservation,
    CompactionCheckpoints,
    RunSuspension,
    CompactionBoundary,
    WakeBoundary,
    CompactionTrigger,
    CompactionCompletion,
    AttemptSettlement,
    {
      provide: RUN_MODEL_SWITCH_DECISION,
      inject: [InstanceConfigService],
      useFactory: createFailoverDecision,
    },
    {
      // Built by factory rather than by Nest's own construction so the Machine
      // connector — which only this provider needs — reaches it: a Workspace
      // bound to a Machine resolves its MCP servers there.
      provide: WorkspaceMcpClients,
      inject: [McpRuntimeService, MachineConnector],
      useFactory: (operator: McpRuntimeService, connector: MachineConnector) =>
        new WorkspaceMcpClients(operator, { connector }),
    },
    CompactionRunService,
    RunsWorkerService,
    WorkerHeartbeatService,
    JobNoticeRunService,
    BashJobRegistryRunStageService,
    BashJobRegistry,
    WorkerShutdownService,
    RunControlListenerService,
    {
      provide: RUN_CONTROL_LISTENER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new PostgresChangeListener(config, RUN_CONTROL_CHANNEL),
    },
    RunStreamBridgeService,
    {
      provide: DYNAMIC_TOOL_EXECUTOR_RESOLVER,
      useExisting: McpRuntimeService,
    },
    // The producer that loads per-directory instruction files into a Run's
    // context. Stateless: each attempt's triggers and seen keys live in the
    // state it returns from `beginAttempt`.
    {
      provide: IN_RUN_CONTEXT_PRODUCER,
      useValue: createInstructionsProducer(),
    },
  ],
  exports: [RunQueueModule, RunStreamBridgeService],
})
export class RunWorkerModule {}
