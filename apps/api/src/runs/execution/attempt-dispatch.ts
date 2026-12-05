import { AcceptedTurnPartsRepository } from '../../chats/accepted-turn-parts.repository';
import { ChatDeliveriesRepository } from '../../chats/chat-deliveries.repository';
import { ChatsRepository } from '../../chats/chats-repository';
import { isContextItemPart } from '../../chats/context-item';
import { isRecencyDigestItem } from '../../chats/context-item-producers';
import { type ContinueState } from '../../chats/continue-projection';
import { compareCodePoints } from '../../canonical-json';
import { WorkspaceBindingRepository } from '../../chats/workspace-binding.repository';
import { type Run, type TurnToolAvailabilityEntry } from '../../db/schema';
import { type PermissionMode } from '../../db/schema/permission-mode';
import { type Db } from '../../db/tenant-db.service';
import { type MemorySettingsBindingResolver } from '../../memory/memory.service';
import { type AttemptToolCatalog } from '../context/effective-context-resolver';
import {
  discardedJobNoticeIds,
  sourceSegmentJobNoticeIds,
} from '../job-notices/job-notice-recovery';
import { recordRunProjectSelection } from '../persistence/project-selection.repository';
import { RunEventsRepository, RunsRepository } from '../runs-repository';
import type {
  ExecuteRunInput,
  PreparedAttemptContext,
} from '../run-execution.service';
import { RunNotRunnableError } from './run-not-runnable.error';
import { resetRunningReply } from './reset-running-reply';

export type AttemptDispatchServices = {
  readonly memory: MemorySettingsBindingResolver;
};

export type AttemptDispatchInput = {
  run: ExecuteRunInput;
  attemptId: string;
  context: PreparedAttemptContext;
  modelId: string;
  effort: string | undefined;
  permissionMode: PermissionMode;
  wakeState: ContinueState | undefined;
};

/**
 * The dispatch found a cancellation recorded on the Run: no request of this
 * attempt goes out. The dispatch transaction rolls back on it.
 */
export class CancellationRecordedError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} records a cancellation.`);
    this.name = 'CancellationRecordedError';
  }
}

export class DigestConsentWithdrawnError extends Error {
  constructor() {
    super('Recency digest consent changed before dispatch.');
    this.name = 'DigestConsentWithdrawnError';
  }
}

function toTurnToolAvailability(
  manifest: AttemptToolCatalog['availabilityManifest'],
): Array<TurnToolAvailabilityEntry> {
  return [...manifest.entries]
    .map(({ id, state }) => ({ id, state }))
    .sort((left, right) => compareCodePoints(left.id, right.id));
}

async function fenceAttempt(
  tx: Db,
  { run, attemptId, context }: AttemptDispatchInput,
): Promise<Run> {
  // Reassigning the identical UUID is a deliberate no-op that still makes a
  // stale attempt return no row. The record is written even when it is `[]`:
  // it is what marks this Run as dispatched (design D11).
  const fenced = await new RunsRepository(tx).updateForAttempt(
    run.runId,
    run.userId,
    attemptId,
    {
      activeAttemptId: attemptId,
      turnToolAvailability: toTurnToolAvailability(
        context.toolCatalog.availabilityManifest,
      ),
    },
  );

  if (!fenced) throw new RunNotRunnableError(run.runId);

  // A cancellation recorded where no abort reached this worker (another
  // process, or a delivery between two segments) ends the Run before the
  // request goes out.
  if (fenced.cancelRequestedAt !== null) {
    throw new CancellationRecordedError(run.runId);
  }

  return fenced;
}

async function checkDigestConsent(
  tx: Db,
  services: AttemptDispatchServices,
  { run, context }: AttemptDispatchInput,
): Promise<void> {
  const publishesDigest = context.stagedParts.some(isRecencyDigestItem);

  if (publishesDigest) {
    // Preserve the same Chat-before-consent lock order as checkpoint writes.
    if (!(await new ChatsRepository(tx).lock(run.chatId, run.userId)))
      throw new RunNotRunnableError(run.runId);

    if (
      !(await services.memory.getForOwnerForBinding(tx, run.userId))
        .shareRecentChats
    )
      throw new DigestConsentWithdrawnError();
  }
}

async function restoreDiscardedJobNotices(
  tx: Db,
  input: AttemptDispatchInput,
  fenced: Run,
): Promise<void> {
  const { run } = input;
  const events = new RunEventsRepository(tx);

  const deliveryIds =
    input.wakeState === undefined
      ? await discardedJobNoticeIds({
          tx,
          runId: run.runId,
          ownerUserId: run.userId,
          attemptId: input.attemptId,
        })
      : [];

  const firstRegenerateDispatch =
    run.followUpAction === 'regenerate' &&
    !(await events.findFirstByType(run.runId, run.userId, 'model.requested'));

  const sourceDeliveryGroups =
    firstRegenerateDispatch && fenced.sourceRunId !== null
      ? await sourceSegmentJobNoticeIds({
          tx,
          sourceRunId: fenced.sourceRunId,
          chatId: run.chatId,
          ownerUserId: run.userId,
        })
      : [];

  await restoreNotices(tx, run, deliveryIds, sourceDeliveryGroups);
}

type SourceDeliveryGroups = Awaited<
  ReturnType<typeof sourceSegmentJobNoticeIds>
>;

async function restoreNotices(
  tx: Db,
  run: ExecuteRunInput,
  deliveryIds: Array<string>,
  sourceDeliveryGroups: SourceDeliveryGroups,
): Promise<void> {
  if (deliveryIds.length > 0 || sourceDeliveryGroups.length > 0) {
    if (!(await new ChatsRepository(tx).lock(run.chatId, run.userId))) {
      throw new RunNotRunnableError(run.runId);
    }

    const deliveries = new ChatDeliveriesRepository(tx);

    if (deliveryIds.length > 0) {
      await deliveries.restoreJobNotices({
        chatId: run.chatId,
        ownerUserId: run.userId,
        runId: run.runId,
        deliveryIds,
      });
    }

    for (const group of sourceDeliveryGroups) {
      await deliveries.restoreJobNotices({
        chatId: run.chatId,
        ownerUserId: run.userId,
        runId: group.runId,
        deliveryIds: group.deliveryIds,
      });
    }
  }
}

async function storeDispatchedTurn(
  tx: Db,
  input: AttemptDispatchInput,
): Promise<void> {
  const { run, context } = input;

  const stored = await new AcceptedTurnPartsRepository(tx).storeAtDispatch({
    id: run.userMessage.id,
    chatId: run.chatId,
    items: context.stagedParts.filter(isContextItemPart),
    placement: context.placement,
    removeModelSwitch: context.removesModelSwitch,
  });

  // The chat was deleted out from under a claimed run; executing past that
  // would send a request on behalf of a run nobody can see.
  if (!stored.applied) throw new RunNotRunnableError(run.runId);

  // The reset drops an earlier attempt's output and in-Run items together.
  await resetRunningReply(tx, {
    run,
    attemptId: input.attemptId,
    modelId: input.modelId,
    effort: input.effort,
    permissionMode: input.permissionMode,
  });
}

async function recordToldState(
  tx: Db,
  { run, context }: AttemptDispatchInput,
): Promise<void> {
  const chatsRepo = new ChatsRepository(tx);

  if (context.skillCatalogNoticeTold !== undefined) {
    await chatsRepo.updateSkillCatalogTold(
      run.chatId,
      run.userId,
      context.skillCatalogNoticeTold,
    );
  }

  if (context.workspaceWrites !== undefined) {
    await new WorkspaceBindingRepository(tx).setTold({
      chatId: run.chatId,
      ownerUserId: run.userId,
      told: context.workspaceWrites.told,
      toldFrom: context.workspaceWrites.toldFrom,
      clearDetachReason: context.workspaceWrites.clearDetachReason,
      ...(context.workspaceWrites.available !== undefined && {
        available: context.workspaceWrites.available,
      }),
    });
  }
}

async function recordDispatchRequest(
  tx: Db,
  input: AttemptDispatchInput,
): Promise<void> {
  const { run, context } = input;

  // The Run's selection becomes durable with the dispatch it describes. The
  // recorder strict-checks it against any prior binding and fails closed on a
  // dispatched Run without one, so a stale attempt, a malformed recovery
  // value or a rebind rolls this whole transaction back before the provider
  // call. It records a null selection too: the event proves a decision, not
  // that a reminder emitted.
  await recordRunProjectSelection(
    tx,
    { runId: run.runId, userId: run.userId },
    context.projectSelection,
  );

  // `model.requested` describes the target inference, not the summary
  // inference that may have preceded it.
  await new RunEventsRepository(tx).append(run.runId, 'model.requested', {
    modelId: input.modelId,
    // Travels with modelId wherever it is recorded (available-models
    // spec); omitted rather than null when the run carried none.
    ...(input.effort !== undefined && { effort: input.effort }),
    // The attempt whose events a settler without its collector rebuilds
    // the reply from (design D3).
    attemptId: input.attemptId,
  });
}

/**
 * The attempt's dispatch transaction (design D1), in the worker's lock
 * order: the run fence with this attempt's availability record, the
 * accepted-turn items on the triggering user row, the reply created or reset
 * as `running` for this attempt (design D3/D7), the told state those items
 * account for on the chat, then `model.requested` naming the attempt. A lost
 * fence or a missing user row stores nothing and dispatches nothing; a
 * completed reply rolls the transaction back with ReplyAlreadyCompletedError.
 */
export async function dispatchAttempt(
  tx: Db,
  services: AttemptDispatchServices,
  input: AttemptDispatchInput,
): Promise<void> {
  const fenced = await fenceAttempt(tx, input);
  await checkDigestConsent(tx, services, input);
  await restoreDiscardedJobNotices(tx, input, fenced);
  await storeDispatchedTurn(tx, input);
  await recordToldState(tx, input);
  await recordDispatchRequest(tx, input);
}
