/**
 * Builds a `RunExecutionService` from its constructor parameters by name, so a
 * test names the collaborators it supplies and the constructor's positions live
 * here once. It adds no defaults and no fakes: a parameter the constructor
 * requires is a required field.
 */

import {
  AttemptContextPreparation,
  AttemptGitObservation,
  AttemptInstructionFiles,
  AttemptSkillActivation,
  AttemptSkillCatalogs,
  AttemptStagedContextService,
  AttemptSystemReads,
  AttemptWorkspace,
  CompactionBoundary,
  CompactionCheckpoints,
  CompactionCompletion,
  AttemptSettlement,
  CompactionTrigger,
  PostTurnWork,
  RunExecutionService,
  RunSettlement,
  RunSuspension,
  WakeBoundary,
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
 * `runSettlement` (position 12), `attemptWorkspace` (position 13), `sshTransport` (position 14), `systemReads` (position 15), `instructionFiles` (position 16), `skillActivation` (position 17), and `gitObservation` (position 18), `compactionCheckpoints` (position 19), and `runSuspension` (position 20), `compactionBoundary` (position 21), `wakeBoundary` (position 22), `compactionTrigger` (position 23), `compactionCompletion` (position 24), and `attemptSettlement` (position 25) have no field: the builder constructs them, and `AttemptStagedContextService`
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
  workspaceMcp?: ConstructorArguments[26];
  inRunProducer?: ConstructorArguments[27];
  machineConnector?: ConstructorArguments[28];
  machinesStatus?: ConstructorArguments[29];
  sshClientFactory?: ConstructorParameters<typeof SshTransport>[1];
  executorGit?: ConstructorArguments[30];
  decisions?: ConstructorArguments[31];
  gitProducer?: ConstructorArguments[32];
  gitSnapshots?: ConstructorParameters<typeof AttemptGitObservation>[4];
  runDispatch?: ConstructorArguments[33];
  segmentAborts?: ConstructorArguments[34];
  bashJobs?: ConstructorArguments[35];
  runWait?: ConstructorArguments[36];
  jobNoticeRuns?: ConstructorArguments[37];
  decideModelSwitch?: ConstructorArguments[38];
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

  const postTurnWork = new PostTurnWork(
    dependencies.tenantDb,
    dependencies.titles,
    dependencies.searchIndex,
    dependencies.reindexDispatch,
    dependencies.embedDispatch,
  );

  const runSettlement = new RunSettlement(
    dependencies.tenantDb,
    dependencies.instanceConfig,
    dependencies.models,
    postTurnWork,
    dependencies.runDispatch,
  );

  const compactionCheckpoints = new CompactionCheckpoints(
    dependencies.tenantDb,
    dependencies.memory,
    dependencies.recencyDigest,
    attemptSkillCatalogs,
    runSettlement,
  );

  const runSuspension = new RunSuspension(
    dependencies.tenantDb,
    dependencies.instanceConfig,
    runSettlement,
    dependencies.runWait,
  );

  const compactionBoundary = new CompactionBoundary(
    dependencies.tenantDb,
    dependencies.compaction,
    dependencies.instanceConfig,
    compactionCheckpoints,
    runSuspension,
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
    postTurnWork,
    runSettlement,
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
    new AttemptSkillActivation(
      dependencies.tenantDb,
      dependencies.instanceConfig,
      systemReads,
    ),
    new AttemptGitObservation(
      dependencies.instanceConfig,
      systemReads,
      dependencies.executorGit,
      dependencies.gitProducer,
      dependencies.gitSnapshots,
    ),
    compactionCheckpoints,
    runSuspension,
    compactionBoundary,
    new WakeBoundary(
      dependencies.tenantDb,
      dependencies.instanceConfig,
      postTurnWork,
      runSettlement,
      compactionBoundary,
    ),
    new CompactionTrigger(dependencies.tenantDb, dependencies.instanceConfig),
    new CompactionCompletion(
      dependencies.tenantDb,
      runSettlement,
      compactionCheckpoints,
      dependencies.runDispatch,
      dependencies.jobNoticeRuns,
    ),
    new AttemptSettlement(
      dependencies.instanceConfig,
      postTurnWork,
      runSettlement,
    ),
    dependencies.workspaceMcp,
    dependencies.inRunProducer,
    dependencies.machineConnector,
    dependencies.machinesStatus,
    dependencies.executorGit,
    dependencies.decisions,
    dependencies.gitProducer,
    dependencies.runDispatch,
    dependencies.segmentAborts,
    dependencies.bashJobs,
    dependencies.runWait,
    dependencies.jobNoticeRuns,
    dependencies.decideModelSwitch,
  );
}
