import type { Logger } from '@nestjs/common';
import { ChatsRepository } from '../../chats/chats-repository';
import type { ContinueState } from '../../chats/continue-projection';
import type { Chat } from '../../db/schema';
import type { PermissionMode } from '../../db/schema/permission-mode';
import { bindOwnerRunner, type TenantRunner } from '../../db/tenant-db.service';
import { createWorkspaceRootCell } from '../../machines/workspace-path';
import {
  type WorkspaceMcpKey,
  type WorkspaceMcpListingCell,
} from '../../mcp/workspace-mcp-clients';
import {
  createRunMediaResolver,
  type RunMediaResolver,
} from '../../media/media-descriptors';
import {
  reconcileArtifactFiles,
  sweepArtifactDirectories,
} from '../../tools/artifacts';
import type {
  ExecuteAttemptInput,
  WorkspacePreparation,
} from '../run-execution.service';
import type { DynamicToolExecutorResolver } from '../snapshot-tool-execution';
import type { AttemptGitObservation } from './attempt-git-observation.service';
import type { AttemptInstructionFiles } from './attempt-instruction-files.service';
import type { AttemptSkillActivation } from './attempt-skill-activation.service';
import type { AttemptSystemReads } from './attempt-system-reads.service';
import type { AttemptWorkspace } from './attempt-workspace.service';

/** The collaborators that bind an attempt to its workspace and its reads. */
export interface AttemptEnvironmentServices {
  readonly tenantDb: TenantRunner;
  readonly logger: Pick<Logger, 'warn'>;
  readonly attemptWorkspace: AttemptWorkspace;
  readonly gitObservation: AttemptGitObservation;
  readonly skillActivation: AttemptSkillActivation;
  readonly instructionFiles: AttemptInstructionFiles;
  readonly systemReads: Pick<AttemptSystemReads, 'artifactHostFilesEnabled'>;
}

/** What binding an attempt to its workspace leaves for the first request. */
export interface AttemptEnvironment {
  readonly workspaceChat: Chat;
  readonly workspacePreparation: WorkspacePreparation;
  readonly workspaceRoot: ReturnType<typeof createWorkspaceRootCell>;
  readonly gitObservation: ReturnType<
    AttemptGitObservation['startGitObservation']
  >;
  readonly workspaceMcpListing: WorkspaceMcpListingCell;
  readonly workspaceMcpKey: WorkspaceMcpKey | undefined;
  readonly dynamicResolver: DynamicToolExecutorResolver | undefined;
  readonly skillSelection: ReadonlySet<string>;
  readonly media: RunMediaResolver;
}

/**
 * Attempt start (D10): restore this Chat's artifact files before the first
 * model request, and sweep the Chat directories no attempt touched for seven
 * days. The sweep runs in the background so it never delays the attempt; it
 * cannot reject. A failure here never fails the Run: Postgres still holds
 * every artifact, and the next reconcile writes the files again.
 */
async function restoreArtifactFiles(
  services: AttemptEnvironmentServices,
  input: ExecuteAttemptInput['input'],
  chat: Chat | undefined,
): Promise<void> {
  if (!services.systemReads.artifactHostFilesEnabled()) return;
  void sweepArtifactDirectories();

  if ((chat?.artifactSeq ?? 0) === 0) return;
  await reconcileArtifactFiles({
    ownerDb: bindOwnerRunner(services.tenantDb, input.userId),
    userId: input.userId,
    chatId: input.chatId,
    abortSignal: input.abortSignal,
  }).catch((error: unknown) => {
    services.logger.warn(`Artifact file reconcile failed: ${String(error)}`);
  });
}

interface EnvironmentScope {
  readonly attempt: ExecuteAttemptInput;
  readonly effectivePermissionMode: PermissionMode;
  readonly followUp: boolean;
}

type BoundWorkspace = Pick<
  AttemptEnvironment,
  'workspaceChat' | 'workspacePreparation' | 'workspaceRoot' | 'gitObservation'
>;

async function bindWorkspace(
  services: AttemptEnvironmentServices,
  scope: EnvironmentScope,
): Promise<BoundWorkspace> {
  const { attempt, effectivePermissionMode } = scope;
  const { input, nativeDeliverySequence, attemptId } = attempt;

  const workspaceChat = await services.tenantDb.runAs(input.userId, (tx) =>
    new ChatsRepository(tx).findById(input.chatId, input.userId),
  );

  if (workspaceChat === undefined)
    throw new Error(
      `Chat ${input.chatId} was deleted before context preparation.`,
    );

  const workspacePreparation = await services.attemptWorkspace.prepareWorkspace(
    input,
    nativeDeliverySequence,
    attemptId,
    workspaceChat,
    effectivePermissionMode,
  );

  const workspaceRoot = createWorkspaceRootCell(workspacePreparation.root);

  const gitObservation = services.gitObservation.startGitObservation(
    input,
    nativeDeliverySequence,
    workspacePreparation,
    workspaceRoot,
    effectivePermissionMode,
    attemptId,
  );

  return { workspaceChat, workspacePreparation, workspaceRoot, gitObservation };
}

async function startWorkspaceMcp(
  services: AttemptEnvironmentServices,
  scope: EnvironmentScope,
  bound: BoundWorkspace,
): Promise<
  Pick<
    AttemptEnvironment,
    'workspaceMcpListing' | 'workspaceMcpKey' | 'dynamicResolver'
  >
> {
  const { effectivePermissionMode, attempt } = scope;
  const { input } = attempt;
  const { attemptWorkspace } = services;

  const workspaceMcpListing: WorkspaceMcpListingCell = {};

  const boundWorkspaceMcpKey = attemptWorkspace.workspaceMcpKey(
    bound.workspacePreparation,
  );

  await restoreArtifactFiles(services, input, bound.workspaceChat);

  const workspaceMcpKey = await attemptWorkspace.startWorkspaceMcp(
    input.chatId,
    boundWorkspaceMcpKey,
    effectivePermissionMode,
    workspaceMcpListing,
  );

  const dynamicResolver =
    attemptWorkspace.attemptDynamicResolver(workspaceMcpKey);

  return { workspaceMcpListing, workspaceMcpKey, dynamicResolver };
}

async function resolveTurnReads(
  services: AttemptEnvironmentServices,
  scope: EnvironmentScope,
  bound: BoundWorkspace,
): Promise<Pick<AttemptEnvironment, 'skillSelection' | 'media'>> {
  const { attempt, effectivePermissionMode, followUp } = scope;
  const { input, nativeDeliverySequence, attemptId } = attempt;
  const { workspacePreparation, workspaceRoot } = bound;

  const skillSelection = await services.skillActivation.activateMentionedSkills(
    input,
    nativeDeliverySequence,
    workspaceRoot,
    effectivePermissionMode,
    attemptId,
    followUp,
  );

  const media = createRunMediaResolver(services.tenantDb, input.userId);
  await services.instructionFiles.resolvePromptImports({
    input,
    attemptId,
    nativeDeliverySequence,
    workspaceRoot,
    effectivePermissionMode,
    skillSelection,
    detaching: workspacePreparation.detaching,
    retainedMedia: media.retainedMedia,
    followUp,
  });

  return { skillSelection, media };
}

/**
 * Binds the attempt to its Chat's workspace, starts the git observation and
 * the workspace MCP servers, and resolves the skills and prompt imports the
 * turn names. Each step awaits the one before it: the observation starts
 * before the artifact restore, and the MCP servers after it.
 */
export async function prepareAttemptEnvironment(
  services: AttemptEnvironmentServices,
  attempt: ExecuteAttemptInput,
  effectivePermissionMode: PermissionMode,
  continued: ContinueState | undefined,
): Promise<AttemptEnvironment> {
  const scope = {
    attempt,
    effectivePermissionMode,
    followUp: continued !== undefined,
  };

  const bound = await bindWorkspace(services, scope);

  const mcp = await startWorkspaceMcp(services, scope, bound);
  const reads = await resolveTurnReads(services, scope, bound);

  return { ...bound, ...mcp, ...reads };
}
