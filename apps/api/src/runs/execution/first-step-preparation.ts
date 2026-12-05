import { ChatsRepository } from '../../chats/chats-repository';

import {
  type MessagePart,
  type ModelRequestContext,
  projectStoredReplyParts,
} from '../../chats/context-builder';

import type { ContinueState } from '../../chats/continue-projection';

import type { ToolCallIdMap } from '../../chats/tool-call-ids';

import { requestFitsContextWindow } from '../../compaction/compaction';

import { compactionQuotaWait } from '../../compaction/compaction-quota-wait';

import type { CompactionCapability } from '../../compaction/compaction.service';

import type { PermissionMode } from '../../db/schema/permission-mode';

import { TenantDbService } from '../../db/tenant-db.service';

import type { GitObservation } from '../../git-state/git-state-view';

import type { WorkspaceRootCell } from '../../machines/workspace-path';

import type { WorkspaceMcpKey } from '../../mcp/workspace-mcp-clients';

import {
  type RetainedMedia,
  mergeRetainedMedia,
} from '../../media/attempt-media';

import { collectMediaRefs, loadMediaSizing } from '../../media/epoch-admission';

import type { RunMediaResolver } from '../../media/media-descriptors';

import { continuedMediaKey } from '../../media/retained-media';

import { AttemptContextPreparation } from './attempt-context-preparation.service';

import { AttemptInstructionFiles } from './attempt-instruction-files.service';

import { AttemptSettlement } from './attempt-settlement.service';

import { CompactionBoundary } from './compaction-boundary.service';

import { CompactionCheckpoints } from './compaction-checkpoints.service';

import { CompactionTrigger } from './compaction-trigger.service';

import { mediaAdmissionContext } from './media-admission-context';

import { requestMessages } from './request-messages';

import { RunNotRunnableError } from './run-not-runnable.error';

import { RunSettlement } from './run-settlement.service';

import { RunSuspension } from './run-suspension.service';

import {
  ContextIncompatibleError,
  ModelContextExecutionError,
} from '../model-context-errors';

import type { ProjectBoundPayload } from '../project-selection';

import type { QuotaRequestState } from '../quota-wake-projection';

import {
  type DynamicToolExecutorResolver,
  constrainDynamicToolResolver,
  resolveBoundExecutableTools,
} from '../snapshot-tool-execution';

import { type TurnGit, refreshTurnGit } from '../context/turn-git';

import type {
  ExecuteRunInput,
  InstanceConfigWithIdentity,
  PreparedAttemptContext,
  PreparedExecutionContext,
  TurnInstructions,
  WorkspacePreparation,
} from '../run-execution.service';

import { checkpointSummaryRequest } from './checkpoint-summary-request';

export type FirstStepServices = {
  readonly tenantDb: TenantDbService;
  readonly instanceConfig: InstanceConfigWithIdentity;
  readonly compaction: CompactionCapability;
  readonly attemptContextPreparation: AttemptContextPreparation;
  readonly instructionFiles: AttemptInstructionFiles;
  readonly compactionTrigger: CompactionTrigger;
  readonly compactionCheckpoints: CompactionCheckpoints;
  readonly compactionBoundary: CompactionBoundary;
  readonly runSettlement: RunSettlement;
  readonly attemptSettlement: AttemptSettlement;
  readonly runSuspension: RunSuspension;
};

export type PreparedFirstStep = {
  readonly request: PreparedExecutionContext;
  readonly context: PreparedAttemptContext;
  readonly turnInstructions: TurnInstructions;
  readonly turnGit: TurnGit;
  readonly preStepCompactionStarted: boolean;
};

export type FirstStepInput = {
  run: ExecuteRunInput;
  attemptId: string;
  workspacePreparation: WorkspacePreparation;
  workspaceMcpKey: WorkspaceMcpKey | undefined;
  dynamicResolver: DynamicToolExecutorResolver | undefined;
  effectivePermissionMode: PermissionMode;
  nativeDeliverySequence: number;
  workspaceRootCell: WorkspaceRootCell;
  effort: string | undefined;
  /** The attempt's owner-scoped media resolver (vision-media D6). */
  media: RunMediaResolver;
  /** The kept parts of a Continue Run, and the step of each kept call. */
  continued: ContinueState | undefined;
  /** The attempt's one git observation; absent for an unbound Chat. */
  gitObservation: Promise<GitObservation> | undefined;
  /** False for a segment a delivery started. */
  firstSegment: boolean;

  /** A requested wake compaction gets to attempt before window admission. */
  wakeCompaction: boolean;
  quotaRequest?: QuotaRequestState;
  compactionDisabledAtStart: boolean;
  /**
   * The selection this attempt resolved once before its first dispatch. Both
   * passes use it unchanged; neither live-resolves Project state.
   */
  projectSelection: ProjectBoundPayload;
};

export type QuotaFirstStepInput = Omit<
  FirstStepInput,
  'firstSegment' | 'projectSelection'
> & {
  firstSegment: boolean;
  switchSegment: boolean;
  quotaRequest?: QuotaRequestState;
  stepBudgetUsed: number;
  compactionDisabledAtStart: boolean;
};

/** The estimate pass: the request the compaction trigger measures. */
type EstimatedFirstStep = {
  readonly estimatePass: PreparedAttemptContext;
  readonly kept: ReturnType<typeof projectKeptReplyParts>;
  readonly turnInstructions: TurnInstructions;
  readonly turnGit: TurnGit;
  readonly estimated: PreparedExecutionContext;
};

/** Settles the Run for a failed first-step pass, then rethrows. */
export async function settleFirstStepFailure(
  s: FirstStepServices,
  input: QuotaFirstStepInput,
  quotaRequest: QuotaRequestState | undefined,
  error: unknown,
): Promise<never> {
  await s.attemptSettlement.settleIfAborted(input.run, input.attemptId);

  const quotaWait = compactionQuotaWait(error, {
    maxSeconds: s.instanceConfig.config.runs.quotaWaitMaxSeconds,
    request: quotaRequest,
  });

  if (quotaWait !== undefined) {
    await s.runSuspension.suspendCompactionForQuota({
      run: input.run,
      attemptId: input.attemptId,
      error: quotaWait,
      request: quotaRequest,
      resumeAt: 'preDispatch',
      parts: input.continued?.parts.slice() ?? [],
      stepBudgetUsed: input.stepBudgetUsed,
    });
    throw new RunNotRunnableError(input.run.runId);
  }

  if (error instanceof ModelContextExecutionError) {
    const message = error.message;
    await s.attemptSettlement.finishRunWithoutCollector({
      userId: input.run.userId,
      runId: input.run.runId,
      status: 'failed',
      attemptId: input.attemptId,
      runPayload: { status: 'failed', message, code: error.code },
      error: { message, code: error.code },
    });
  }

  throw error;
}

/** Re-bake after publication so the receipt binds the request actually sent. */
export async function prepareAttemptForFirstStep(
  s: FirstStepServices,
  input: FirstStepInput,
): Promise<PreparedFirstStep> {
  const first = await estimateFirstStep(s, input);
  const { estimatePass, turnInstructions, turnGit } = first;

  // The same admission the step composer will make on this request, so the
  // trigger sees the not-attached result the request will carry.
  // Compaction plans before a Run's first model step and before a switch
  // segment's first model step. Retries inside either segment use its history
  // as it stands (run-steering D3).
  const summary = await summarizeFirstStep(s, input, first);

  let context = estimatePass;
  let request = first.estimated;

  if (summary !== undefined && summary !== null) {
    ({ context, request } = await rebakeFirstStep(s, input, first, summary));
  } else {
    await persistReceipt(s, input, context);
  }

  await assertFitsContextWindow(s, input, request);

  return {
    request,
    context,
    turnInstructions,
    turnGit,
    preStepCompactionStarted: summary !== undefined && summary !== null,
  };
}

async function startTurnGit(
  input: FirstStepInput,
  estimatePass: PreparedAttemptContext,
): Promise<TurnGit> {
  const turnGit: TurnGit = {
    observation: await input.gitObservation,
    part: undefined,
    toldText: undefined,
  };

  refreshTurnGit({
    turn: turnGit,
    stagedParts: estimatePass.stagedParts,
    history: estimatePass.toldGit,
    runId: input.run.runId,
  });

  return turnGit;
}

async function estimateFirstStep(
  s: FirstStepServices,
  input: FirstStepInput,
): Promise<EstimatedFirstStep> {
  const estimatePass = await s.attemptContextPreparation.prepareAttemptContext(
    input.run,
    input.attemptId,
    input.workspacePreparation.chat,
    input.workspacePreparation.root,
    input.workspaceMcpKey,
    false,
    input.workspacePreparation.machine,
    input.continued,
    input.projectSelection,
  );

  // The kept steps resolve through the same map as the history they follow
  // (D13), so one request never sends an id twice.
  const kept = projectKeptReplyParts(
    input.continued?.parts,
    estimatePass.toolCallIds,
  );

  const turnInstructions = await s.instructionFiles.loadTurnInstructions(
    input.run,
    input.workspacePreparation,
    input.workspaceRootCell,
    input.effectivePermissionMode,
    input.nativeDeliverySequence,
    input.attemptId,
    estimatePass.seenInstructionPaths,
    estimatePass.stagedParts,
  );

  const turnGit = await startTurnGit(input, estimatePass);

  // Every retained entry this request's markers name, from the rows the
  // build read and from the kept parts it sends after them.
  mergeRetainedMedia(input.media.retainedMedia, estimatePass.retainedMedia);
  mergeRetainedMedia(input.media.retainedMedia, kept.retainedMedia);

  const estimated = await assembleAttemptRequest(
    estimatePass,
    input.dynamicResolver,
    kept.messages,
  );

  return { estimatePass, kept, turnInstructions, turnGit, estimated };
}

async function summarizeFirstStep(
  s: FirstStepServices,
  input: FirstStepInput,
  { estimatePass, kept, estimated }: EstimatedFirstStep,
) {
  const trigger = input.firstSegment
    ? await s.compactionTrigger.evaluateCompactionTrigger({
        run: input.run,
        prepared: estimated,
        stagedParts: estimatePass.stagedParts,
        historyRows: estimatePass.historyRows,
        keptMessages: kept.messages,
        keptRefCount: collectMediaRefs(kept.messages).length,
        boundarySeq: estimatePass.latestCheckpoint?.absorbedThroughSeq ?? 0,
        compactionDisabledAtStart: input.compactionDisabledAtStart,
        media:
          input.media &&
          (await loadMediaSizing(
            estimated.messages,
            input.media,
            mediaAdmissionContext(input.run.client, s.instanceConfig),
          )),
      })
    : undefined;

  return trigger === undefined
    ? undefined
    : s.compaction.summarizeCheckpoint(
        checkpointSummaryRequest(s, input, trigger, estimated),
      );
}

async function rebakeContext(
  s: FirstStepServices,
  input: FirstStepInput,
  { turnInstructions, turnGit }: EstimatedFirstStep,
): Promise<PreparedAttemptContext> {
  // The publication resets the skill and Workspace epochs. Re-read their
  // Chat state rather than render the values used for the estimate.
  const rebakedChat = await s.tenantDb.runAs(input.run.userId, (tx) =>
    new ChatsRepository(tx).findById(input.run.chatId, input.run.userId),
  );

  const context = await s.attemptContextPreparation.prepareAttemptContext(
    input.run,
    input.attemptId,
    rebakedChat,
    input.workspacePreparation.root,
    input.workspaceMcpKey,
    true,
    input.workspacePreparation.machine,
    input.continued,
    input.projectSelection,
  );

  // The published history decides the accepted-turn bundle: the item the
  // estimate pass staged can no longer be what made its files seen.
  await s.instructionFiles.refreshTurnInstructions(
    turnInstructions,
    context.stagedParts,
    input.run,
    context.seenInstructionPaths,
  );

  // A checkpoint starts a new epoch: the same observation is compared with
  // what the published history told, and no second git read runs.
  refreshTurnGit({
    turn: turnGit,
    stagedParts: context.stagedParts,
    history: context.toldGit,
    runId: input.run.runId,
  });

  // The re-baked epoch begins at the checkpoint, so its rows carry their
  // own entries; the ones the absorbed rows named are unreferenced now.
  mergeRetainedMedia(input.media.retainedMedia, context.retainedMedia);

  return context;
}

async function rebakeFirstStep(
  s: FirstStepServices,
  input: FirstStepInput,
  first: EstimatedFirstStep,
  summary: NonNullable<Awaited<ReturnType<typeof summarizeFirstStep>>>,
): Promise<{
  context: PreparedAttemptContext;
  request: PreparedExecutionContext;
}> {
  await s.compactionCheckpoints.publishPreStepCompaction({
    run: input.run,
    attemptId: input.attemptId,
    summary,
    model: first.estimatePass.model,
    workspaceRoot: input.workspacePreparation.root,
    quotaRequest: input.quotaRequest,
  });

  const context = await rebakeContext(s, input, first);

  // The rebaked pass is a new request with its own map, so its kept steps
  // resolve through it rather than the estimate's.
  const kept = projectKeptReplyParts(
    input.continued?.parts,
    context.toolCallIds,
  );

  mergeRetainedMedia(input.media.retainedMedia, kept.retainedMedia);

  const request = await assembleAttemptRequest(
    context,
    input.dynamicResolver,
    kept.messages,
  );

  return { context, request };
}

async function persistReceipt(
  s: FirstStepServices,
  input: FirstStepInput,
  context: PreparedAttemptContext,
): Promise<void> {
  await s.tenantDb.runAs(input.run.userId, async (tx) => {
    await s.attemptContextPreparation.persistAttemptPromptReceipt(
      tx,
      input.run,
      input.attemptId,
      context.effectiveContext,
    );

    if (input.quotaRequest?.resumeAt === 'preDispatch') {
      await s.runSettlement.appendQuotaRecovered(
        tx,
        input.run.runId,
        input.quotaRequest,
      );
    }
  });
}

async function assertFitsContextWindow(
  s: FirstStepServices,
  input: FirstStepInput,
  request: PreparedExecutionContext,
): Promise<void> {
  if (
    input.quotaRequest?.resumeAt !== 'finalAnswer' &&
    !requestFitsContextWindow({
      system: request.system,
      messages: request.messages,
      toolDeclarations: request.toolDeclarations,
      contextWindowTokens: input.run.client.contextWindowTokens,
      reservedOutputTokens: s.instanceConfig.config.runs.maxOutputTokens,
      media:
        input.media &&
        (await loadMediaSizing(
          request.messages,
          input.media,
          mediaAdmissionContext(input.run.client, s.instanceConfig),
        )),
    })
  ) {
    throw new ContextIncompatibleError(
      'The complete request still exceeds the target model context window after one compaction.',
    );
  }
}

/**
 * The dispatchable request for one pass: the triggering message carries its
 * stored parts with the staged items placed as the dispatch transaction will
 * store them, so items an earlier attempt stored replay once, in place. A
 * Continue Run then carries the kept steps, so the trigger's own position
 * comes from the history rows rather than from "the last message"
 * (turn-actions D6).
 */
async function assembleAttemptRequest(
  context: PreparedAttemptContext,
  dynamicResolver: DynamicToolExecutorResolver | undefined,
  keptMessages: ReadonlyArray<ModelRequestContext['messages'][number]>,
): Promise<PreparedExecutionContext> {
  return {
    system: context.system,
    messages: requestMessages(context, keptMessages),
    untitled: context.untitled,
    toolDeclarations: context.toolCatalog.declarations,
    tools: await resolveBoundExecutableTools(
      context.toolCatalog.declarations,
      undefined,
      constrainDynamicToolResolver(
        dynamicResolver,
        context.toolCatalog.sourceById ?? new Map(),
      ),
    ),
  };
}

export function startsAutomaticCompaction(
  firstSegment: boolean,
  wakeCompaction: boolean,
): boolean {
  return firstSegment && !wakeCompaction;
}

/**
 * The kept steps of a Continue Run as request messages (turn-actions D5): the
 * same Turn as the source Run, so only the model rule of `reasoning-output`
 * applies (D7), and their ids resolve through the request's own map (D13).
 */
function projectKeptReplyParts(
  parts: ReadonlyArray<MessagePart> | undefined,
  toolCallIds: ToolCallIdMap,
): Pick<ModelRequestContext, 'messages' | 'retainedMedia'> {
  if (parts === undefined) {
    return { messages: [], retainedMedia: new Map<string, RetainedMedia>() };
  }

  return projectStoredReplyParts(parts, {
    privateParts: true,
    toolCallIds,
    mediaKey: continuedMediaKey,
  });
}
