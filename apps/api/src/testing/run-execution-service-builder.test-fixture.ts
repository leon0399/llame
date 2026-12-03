/**
 * Builds a `RunExecutionService` from its constructor parameters by name, so a
 * test names the collaborators it supplies and the constructor's positions live
 * here once. It adds no defaults and no fakes: a parameter the constructor
 * requires is a required field.
 */

import {
  AttemptStagedContextService,
  RunExecutionService,
} from '../runs/run-execution.service';

type ConstructorArguments = ConstructorParameters<typeof RunExecutionService>;

/**
 * Each field takes the type of the constructor parameter it is named for,
 * indexed by position. `attemptStagedContext` (position 18) has no field: the
 * builder constructs it from `instanceConfig`, `memory`, `recencyDigest`, and
 * `machineConnector`, so both services share those instances.
 */
type RunExecutionDependencies = {
  tenantDb: ConstructorArguments[0];
  compaction: ConstructorArguments[1];
  titles: ConstructorArguments[2];
  instanceConfig: ConstructorArguments[3];
  searchIndex: ConstructorArguments[4];
  reindexDispatch: ConstructorArguments[5];
  knowledgeResolver: ConstructorArguments[6];
  skillCatalog: ConstructorArguments[7];
  embedDispatch: ConstructorArguments[8];
  queryEmbedder: ConstructorArguments[9];
  permissionPolicy: ConstructorArguments[10];
  models: ConstructorArguments[11];
  systemPrompts: ConstructorArguments[12];
  personalization: ConstructorArguments[13];
  knowledgeCandidates: ConstructorArguments[14];
  mcpRuntime: ConstructorArguments[15];
  memory: ConstructorArguments[16];
  recencyDigest: ConstructorArguments[17];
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
    dependencies.skillCatalog,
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
