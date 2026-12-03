/**
 * Builds a `RunExecutionService` from its constructor parameters by name, so a
 * test names the collaborators it supplies and the constructor's positions live
 * here once. It adds no defaults and no fakes: a parameter the constructor
 * requires is a required field.
 */

import {
  AttemptContextPreparation,
  AttemptSkillCatalogs,
  AttemptStagedContextService,
  RunExecutionService,
} from '../runs/run-execution.service';

type ConstructorArguments = ConstructorParameters<typeof RunExecutionService>;

type PreparationArguments = ConstructorParameters<
  typeof AttemptContextPreparation
>;

/**
 * Each field takes the type of the constructor parameter it is named for,
 * indexed by position. `attemptContextPreparation` (position 13) and
 * `attemptSkillCatalogs` (position 14) have no field: the builder constructs
 * them, and `AttemptStagedContextService` they share, from `instanceConfig`,
 * `models`, `memory`, `recencyDigest`, `skillCatalog`, `systemPrompts`,
 * `personalization`, `knowledgeCandidates`, `mcpRuntime`, `workspaceMcp`, and
 * `machineConnector`, so the services share those instances. The fields only
 * `AttemptContextPreparation` consumes take that constructor's types, and
 * `skillCatalog` takes `AttemptSkillCatalogs`'s.
 */
type RunExecutionDependencies = {
  tenantDb: ConstructorArguments[0];
  compaction: ConstructorArguments[1];
  titles: ConstructorArguments[2];
  instanceConfig: ConstructorArguments[3];
  searchIndex: ConstructorArguments[4];
  reindexDispatch: ConstructorArguments[5];
  knowledgeResolver: ConstructorArguments[6];
  skillCatalog: ConstructorParameters<typeof AttemptSkillCatalogs>[1];
  embedDispatch: ConstructorArguments[7];
  queryEmbedder: ConstructorArguments[8];
  permissionPolicy: ConstructorArguments[9];
  models: ConstructorArguments[10];
  systemPrompts: PreparationArguments[3];
  personalization: PreparationArguments[4];
  knowledgeCandidates: PreparationArguments[5];
  mcpRuntime: PreparationArguments[6];
  memory: ConstructorArguments[11];
  recencyDigest: ConstructorArguments[12];
  dynamicToolResolver?: ConstructorArguments[15];
  workspaceMcp?: ConstructorArguments[16];
  inRunProducer?: ConstructorArguments[17];
  machineConnector?: ConstructorArguments[18];
  machinesStatus?: ConstructorArguments[19];
  sshClientFactory?: ConstructorArguments[20];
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

  return new RunExecutionService(
    dependencies.tenantDb,
    dependencies.compaction,
    dependencies.titles,
    dependencies.instanceConfig,
    dependencies.searchIndex,
    dependencies.reindexDispatch,
    dependencies.knowledgeResolver,
    dependencies.embedDispatch,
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
    dependencies.dynamicToolResolver,
    dependencies.workspaceMcp,
    dependencies.inRunProducer,
    dependencies.machineConnector,
    dependencies.machinesStatus,
    dependencies.sshClientFactory,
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
