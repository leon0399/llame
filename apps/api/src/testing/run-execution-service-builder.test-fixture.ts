/**
 * Builds a `RunExecutionService` from its constructor parameters by name, so a
 * test names the collaborators it supplies and the constructor's positions live
 * here once. It adds no defaults and no fakes: a parameter the constructor
 * requires is a required field.
 */

import {
  AttemptContextPreparation,
  AttemptInstructionFiles,
  AttemptSkillCatalogs,
  AttemptStagedContextService,
  AttemptSystemReads,
  AttemptWorkspace,
  PostTurnWork,
  RunExecutionService,
  RunSettlement,
} from '../runs/run-execution.service';
import { SshTransport } from '../ssh/ssh-transport.service';

type ConstructorArguments = ConstructorParameters<typeof RunExecutionService>;

type PostTurnArguments = ConstructorParameters<typeof PostTurnWork>;

type PreparationArguments = ConstructorParameters<
  typeof AttemptContextPreparation
>;

/**
 * Each field takes the type of the constructor parameter it is named for,
 * indexed by position. `attemptContextPreparation` (position 9),
 * `attemptSkillCatalogs` (position 10), and `postTurnWork` (position 11), and
 * `runSettlement` (position 12), `attemptWorkspace` (position 13), `sshTransport` (position 14), `systemReads` (position 15), and `instructionFiles` (position 16) have no field: the builder constructs them, and `AttemptStagedContextService`
 * they share, from `instanceConfig`,
 * `models`, `memory`, `recencyDigest`, `skillCatalog`, `systemPrompts`,
 * `personalization`, `knowledgeCandidates`, `mcpRuntime`, `workspaceMcp`, and
 * `machineConnector`, so the services share those instances. The fields only
 * `AttemptContextPreparation` consumes take that constructor's types, and
 * `skillCatalog` takes `AttemptSkillCatalogs`'s, and `titles`, `searchIndex`,
 * `reindexDispatch`, and `embedDispatch` take `PostTurnWork`'s, and
 * `dynamicToolResolver` takes `AttemptWorkspace`'s, and `sshClientFactory` takes `SshTransport`'s.
 */
type RunExecutionDependencies = {
  tenantDb: ConstructorArguments[0];
  compaction: ConstructorArguments[1];
  titles: PostTurnArguments[1];
  instanceConfig: ConstructorArguments[2];
  searchIndex: PostTurnArguments[2];
  reindexDispatch: PostTurnArguments[3];
  knowledgeResolver: ConstructorArguments[3];
  skillCatalog: ConstructorParameters<typeof AttemptSkillCatalogs>[1];
  embedDispatch: PostTurnArguments[4];
  queryEmbedder: ConstructorArguments[4];
  permissionPolicy: ConstructorArguments[5];
  models: ConstructorArguments[6];
  systemPrompts: PreparationArguments[3];
  personalization: PreparationArguments[4];
  knowledgeCandidates: PreparationArguments[5];
  mcpRuntime: PreparationArguments[6];
  memory: ConstructorArguments[7];
  recencyDigest: ConstructorArguments[8];
  dynamicToolResolver?: ConstructorParameters<typeof AttemptWorkspace>[6];
  workspaceMcp?: ConstructorArguments[17];
  inRunProducer?: ConstructorArguments[18];
  machineConnector?: ConstructorArguments[19];
  machinesStatus?: ConstructorArguments[20];
  sshClientFactory?: ConstructorParameters<typeof SshTransport>[1];
  executorGit?: ConstructorArguments[21];
  decisions?: ConstructorArguments[22];
  gitProducer?: ConstructorArguments[23];
  gitSnapshots?: ConstructorArguments[24];
  runDispatch?: ConstructorArguments[25];
  segmentAborts?: ConstructorArguments[26];
  bashJobs?: ConstructorArguments[27];
  runWait?: ConstructorArguments[28];
  jobNoticeRuns?: ConstructorArguments[29];
  decideModelSwitch?: ConstructorArguments[30];
};

export function buildRunExecutionService(
  dependencies: RunExecutionDependencies,
): RunExecutionService {
  const attemptStagedContext = new AttemptStagedContextService(
    dependencies.instanceConfig,
    dependencies.memory,
    dependencies.recencyDigest,
    dependencies.machineConnector,
  );

  const attemptSkillCatalogs = new AttemptSkillCatalogs(
    dependencies.instanceConfig,
    dependencies.skillCatalog,
    dependencies.machineConnector,
  );

  const sshTransport = new SshTransport(
    dependencies.instanceConfig,
    dependencies.sshClientFactory,
  );

  const systemReads = new AttemptSystemReads(
    dependencies.tenantDb,
    dependencies.instanceConfig,
    dependencies.knowledgeResolver,
    dependencies.permissionPolicy,
    dependencies.models,
    attemptSkillCatalogs,
    sshTransport,
    dependencies.machineConnector,
    dependencies.machinesStatus,
    dependencies.executorGit,
    dependencies.decisions,
  );

  return new RunExecutionService(
    dependencies.tenantDb,
    dependencies.compaction,
    dependencies.instanceConfig,
    dependencies.knowledgeResolver,
    dependencies.queryEmbedder,
    dependencies.permissionPolicy,
    dependencies.models,
    dependencies.memory,
    dependencies.recencyDigest,
    new AttemptContextPreparation(
      dependencies.tenantDb,
      dependencies.instanceConfig,
      dependencies.models,
      dependencies.systemPrompts,
      dependencies.personalization,
      dependencies.knowledgeCandidates,
      dependencies.mcpRuntime,
      dependencies.memory,
      attemptStagedContext,
      attemptSkillCatalogs,
      dependencies.workspaceMcp,
    ),
    attemptSkillCatalogs,
    new PostTurnWork(
      dependencies.tenantDb,
      dependencies.titles,
      dependencies.searchIndex,
      dependencies.reindexDispatch,
      dependencies.embedDispatch,
    ),
    new RunSettlement(
      dependencies.tenantDb,
      dependencies.instanceConfig,
      dependencies.models,
      dependencies.runDispatch,
    ),
    new AttemptWorkspace(
      dependencies.tenantDb,
      dependencies.instanceConfig,
      dependencies.permissionPolicy,
      attemptSkillCatalogs,
      dependencies.machineConnector,
      dependencies.workspaceMcp,
      dependencies.dynamicToolResolver,
    ),
    sshTransport,
    systemReads,
    new AttemptInstructionFiles(
      dependencies.tenantDb,
      dependencies.instanceConfig,
      dependencies.knowledgeResolver,
      systemReads,
      sshTransport,
      dependencies.machineConnector,
      dependencies.inRunProducer,
    ),
    dependencies.workspaceMcp,
    dependencies.inRunProducer,
    dependencies.machineConnector,
    dependencies.machinesStatus,
    dependencies.executorGit,
    dependencies.decisions,
    dependencies.gitProducer,
    dependencies.gitSnapshots,
    dependencies.runDispatch,
    dependencies.segmentAborts,
    dependencies.bashJobs,
    dependencies.runWait,
    dependencies.jobNoticeRuns,
    dependencies.decideModelSwitch,
  );
}
