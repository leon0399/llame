/**
 * Builds a `RunExecutionService` from its constructor parameters by name, so a
 * test names the collaborators it supplies and the constructor's positions live
 * here once. It adds no defaults and no fakes: a parameter the constructor
 * requires is a required field.
 */

import {
  AttemptSkillCatalogs,
  AttemptStagedContextService,
  RunExecutionService,
} from '../runs/run-execution.service';

type ConstructorArguments = ConstructorParameters<typeof RunExecutionService>;

/**
 * Each field takes the type of the constructor parameter it is named for,
 * indexed by position. `attemptStagedContext` (position 17) and
 * `attemptSkillCatalogs` (position 18) have no field: the builder constructs
 * them from `instanceConfig`, `memory`, `recencyDigest`, `skillCatalog`, and
 * `machineConnector`, so the services share those instances. `skillCatalog` is
 * consumed only by `AttemptSkillCatalogs`, so it takes that constructor's type.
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
  systemPrompts: ConstructorArguments[11];
  personalization: ConstructorArguments[12];
  knowledgeCandidates: ConstructorArguments[13];
  mcpRuntime: ConstructorArguments[14];
  memory: ConstructorArguments[15];
  recencyDigest: ConstructorArguments[16];
  dynamicToolResolver?: ConstructorArguments[19];
  workspaceMcp?: ConstructorArguments[20];
  inRunProducer?: ConstructorArguments[21];
  machineConnector?: ConstructorArguments[22];
  machinesStatus?: ConstructorArguments[23];
  sshClientFactory?: ConstructorArguments[24];
  executorGit?: ConstructorArguments[25];
  decisions?: ConstructorArguments[26];
  gitProducer?: ConstructorArguments[27];
  gitSnapshots?: ConstructorArguments[28];
  runDispatch?: ConstructorArguments[29];
  segmentAborts?: ConstructorArguments[30];
  bashJobs?: ConstructorArguments[31];
  runWait?: ConstructorArguments[32];
  jobNoticeRuns?: ConstructorArguments[33];
  decideModelSwitch?: ConstructorArguments[34];
};

export function buildRunExecutionService(
  dependencies: RunExecutionDependencies,
): RunExecutionService {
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
    dependencies.systemPrompts,
    dependencies.personalization,
    dependencies.knowledgeCandidates,
    dependencies.mcpRuntime,
    dependencies.memory,
    dependencies.recencyDigest,
    new AttemptStagedContextService(
      dependencies.instanceConfig,
      dependencies.memory,
      dependencies.recencyDigest,
      dependencies.machineConnector,
    ),
    new AttemptSkillCatalogs(
      dependencies.instanceConfig,
      dependencies.skillCatalog,
      dependencies.machineConnector,
    ),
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
