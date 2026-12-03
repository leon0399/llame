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
  PostTurnWork,
  RunExecutionService,
} from '../runs/run-execution.service';

type ConstructorArguments = ConstructorParameters<typeof RunExecutionService>;

type PostTurnArguments = ConstructorParameters<typeof PostTurnWork>;

type PreparationArguments = ConstructorParameters<
  typeof AttemptContextPreparation
>;

/**
 * Each field takes the type of the constructor parameter it is named for,
 * indexed by position. `attemptContextPreparation` (position 9),
 * `attemptSkillCatalogs` (position 10), and `postTurnWork` (position 11) have
 * no field: the builder constructs them, and `AttemptStagedContextService`
 * they share, from `instanceConfig`,
 * `models`, `memory`, `recencyDigest`, `skillCatalog`, `systemPrompts`,
 * `personalization`, `knowledgeCandidates`, `mcpRuntime`, `workspaceMcp`, and
 * `machineConnector`, so the services share those instances. The fields only
 * `AttemptContextPreparation` consumes take that constructor's types, and
 * `skillCatalog` takes `AttemptSkillCatalogs`'s, and `titles`, `searchIndex`,
 * `reindexDispatch`, and `embedDispatch` take `PostTurnWork`'s.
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
  dynamicToolResolver?: ConstructorArguments[12];
  workspaceMcp?: ConstructorArguments[13];
  inRunProducer?: ConstructorArguments[14];
  machineConnector?: ConstructorArguments[15];
  machinesStatus?: ConstructorArguments[16];
  sshClientFactory?: ConstructorArguments[17];
  executorGit?: ConstructorArguments[18];
  decisions?: ConstructorArguments[19];
  gitProducer?: ConstructorArguments[20];
  gitSnapshots?: ConstructorArguments[21];
  runDispatch?: ConstructorArguments[22];
  segmentAborts?: ConstructorArguments[23];
  bashJobs?: ConstructorArguments[24];
  runWait?: ConstructorArguments[25];
  jobNoticeRuns?: ConstructorArguments[26];
  decideModelSwitch?: ConstructorArguments[27];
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
