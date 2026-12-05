import { bindOwnerRunner, type TenantRunner } from '../../db/tenant-db.service';
import { configuredCredentials } from '../../instance-config/configured-credentials';
import { workerDeadAfterSeconds } from '../../jobs/worker-liveness';
import { MediaService } from '../../media/media.service';
import { createToolMediaStore } from '../../media/tool-media-store';
import type { ToolContext } from '../../tools/types';
import { machineAttemptKey } from '../machine-attempt';
import type {
  ExecuteAttemptInput,
  InstanceConfigWithIdentity,
  PreparedAttemptExecution,
} from '../run-execution.service';
import type { WaitRequest } from '../run-wait-suspension';
import type { AttemptSkillCatalogs } from './attempt-skill-catalogs.service';
import type { AttemptState } from './attempt-state';
import type { AttemptSystemReads } from './attempt-system-reads.service';
import { NATIVE_MUTATION_ABORT_REASON } from './run-abort-classification';

/** The singletons a tool's context reaches, handed over by the service. */
export type ToolContextServices = Pick<
  ToolContext,
  | 'workspaceMcp'
  | 'knowledgeResolver'
  | 'queryEmbedder'
  | 'permissionPolicy'
  | 'bashJobs'
  | 'decisions'
  | 'machines'
  | 'machineStatus'
  | 'sshClient'
  | 'executorGit'
> & {
  readonly tenantDb: TenantRunner;
  readonly instanceConfig: InstanceConfigWithIdentity;
  readonly models: ToolContext['modelClients'];
  readonly attemptSkillCatalogs: Pick<
    AttemptSkillCatalogs,
    'skillCatalogFor' | 'entrySkillCatalog'
  >;
  readonly systemReads: Pick<AttemptSystemReads, 'artifactReadContext'>;
};

/** What one attempt contributes to its tools' context. */
export interface ToolContextScope {
  readonly attempt: ExecuteAttemptInput;
  readonly execution: PreparedAttemptExecution;
  readonly state: AttemptState;
}

function runFields(services: ToolContextServices, scope: ToolContextScope) {
  const { machines, instanceConfig } = services;
  const { attempt, execution } = scope;
  const { input, nativeAbort, nativeDeliverySequence, attemptId } = attempt;

  return {
    workspace: execution.workspace,
    workspacePinAvailable: execution.workspacePinAvailable,
    runId: input.runId,
    localMachine: machines?.localMachine(),
    defaultMachine: machines?.defaultMachine(),
    nativeDeliverySequence,
    attemptId,
    onNativeMutationUnknown: () =>
      nativeAbort?.abort(NATIVE_MUTATION_ABORT_REASON),
    productUserAgent: instanceConfig.productUserAgent,
    userId: input.userId,
    chatId: input.chatId,
    workspaceRoot: execution.workspaceRoot,
    workspaceMcp: services.workspaceMcp,
    workspaceMcpListing: execution.workspaceMcpListing,
    ownerDb: bindOwnerRunner(services.tenantDb, input.userId),
    abortSignal: input.abortSignal,
    knowledgeResolver: services.knowledgeResolver,
  };
}

function contentFields(services: ToolContextServices, scope: ToolContextScope) {
  const { instanceConfig, systemReads } = services;
  const { input } = scope.attempt;
  const { skillSelection, media } = scope.execution;

  return {
    // A manual-only skill the user named stays readable for this Run's tool
    // calls, references and scripts included; a turn that did not name it
    // carries an empty set and refuses again.
    skillSelection,
    // The Run owner's media, for image reads and `media://` (vision-media
    // D7); an image read is held in this attempt's memory only.
    media: createToolMediaStore(
      new MediaService(services.tenantDb),
      input.userId,
      media.retainedMedia,
    ),
    queryEmbedder: services.queryEmbedder,
    permissionPolicy: services.permissionPolicy,
    configuredCredentials: configuredCredentials(instanceConfig.config),
    webAdapters: instanceConfig.config.tools.webAdapters,
    webSearch: instanceConfig.config.webSearch,
    grepBounds: instanceConfig.config.tools.grep,
    ...systemReads.artifactReadContext(),
  };
}

function jobFields(services: ToolContextServices, scope: ToolContextScope) {
  const { instanceConfig } = services;
  const { selector, selectedEffort, origin } = scope.attempt;
  const { effectivePermissionMode } = scope.execution;

  return {
    bashJobs: services.bashJobs,
    jobSettings: {
      selector,
      effort: selectedEffort,
      permissionMode: effectivePermissionMode,
      origin,
    },
    allowUnlimitedJobs: instanceConfig.config.tools.jobs.allowUnlimited,
    bashBackgroundAfterSeconds:
      instanceConfig.config.tools.bash.backgroundAfterSeconds,
    callTimeoutSeconds: instanceConfig.config.tools.callTimeoutSeconds,
    workerDeadAfterSeconds: workerDeadAfterSeconds(instanceConfig.config),
  };
}

function executorFields(
  services: ToolContextServices,
  scope: ToolContextScope,
) {
  const { state } = scope;
  const { input, nativeDeliverySequence } = scope.attempt;

  return {
    modelClients: services.models,
    decisions: services.decisions,
    permissionMode: scope.execution.effectivePermissionMode,
    machines: services.machines,
    machineStatus: services.machineStatus,
    machineAttemptKey: machineAttemptKey(input.runId, nativeDeliverySequence),
    sshClient: services.sshClient,
    executorGit: services.executorGit,
    beginWaitCall: (toolCallId: string) => {
      return state.step.beginWaitCall(toolCallId);
    },
    onWaitRequested: (request: WaitRequest) => {
      state.recordWaitRequest(request);
    },
  };
}

/**
 * Trusted execution context for tools: built from the RUN's fields, NEVER
 * from model input, so a tool's data scope can't be widened by the model
 * (authorization identity from a trusted source only). Matches ToolContext
 * (tools/types.ts) exactly.
 */
export function buildToolContext(
  services: ToolContextServices,
  scope: ToolContextScope,
): ToolContext {
  const { attemptSkillCatalogs } = services;
  const { input, attemptId } = scope.attempt;
  const { workspaceRoot } = scope.execution;

  const toolContext: ToolContext = {
    ...runFields(services, scope),
    skillCatalog: attemptSkillCatalogs.skillCatalogFor(
      workspaceRoot.current(),
      attemptId,
    ),
    skillCatalogFor: (root) =>
      attemptSkillCatalogs.entrySkillCatalog(
        toolContext,
        root,
        input.abortSignal,
      ),
    ...contentFields(services, scope),
    ...jobFields(services, scope),
    ...executorFields(services, scope),
  };

  return toolContext;
}
