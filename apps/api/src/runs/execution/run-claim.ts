import { ChatsRepository } from '../../chats/chats-repository';
import { type ContinueState } from '../../chats/continue-projection';
import { type Db, type TenantDbService } from '../../db/tenant-db.service';
import { type AwaitingJobs, type Run } from '../../db/schema';
import { NativeFilesRepository } from '../native-files-repository';
import {
  quotaCompactionStateFromEvents,
  quotaRequestFromEvents,
  quotaResumeAttemptId,
  quotaWaitCutFromEvents,
  quotaWakeStateFromEvents,
} from '../quota-wake-projection';
import {
  clearQuotaAwaitingInTransaction,
  completeWaitInTransaction,
  pendingWakeInTransaction,
} from '../suspension/run-wait-completion';
import { isTerminalRunStatus } from '../run-status';
import { retryRunTransaction } from '../run-transaction';
import { RunEventsRepository, RunsRepository } from '../runs-repository';
import { wakeStateFromEvents } from '../suspension/wake-projection';
import type { RunClaimInput, RunClaimResult } from '../run-execution.service';
import type { AttemptSettlement } from './attempt-settlement.service';
import {
  abortedRunMessage,
  classifyAbortedRun,
} from './run-abort-classification';

export type RunClaimServices = {
  readonly tenantDb: TenantDbService;
  readonly attemptSettlement: AttemptSettlement;
};

/** What one claim transaction works with. */
type ClaimScope = {
  readonly tx: Db;
  readonly services: RunClaimServices;
  readonly runs: RunsRepository;
  readonly events: RunEventsRepository;
  readonly input: RunClaimInput;
};

type QuotaClaim = Awaited<ReturnType<typeof readQuotaClaim>>;

type WakeCause = Awaited<ReturnType<typeof pendingWakeInTransaction>>;

type StartedEvent = Awaited<ReturnType<RunEventsRepository['append']>>;

type WakeInputs = {
  readonly wakeCause: WakeCause;
  readonly quota: QuotaClaim;
  readonly startedEvent: StartedEvent;
};

async function readQuotaClaim({ runs, events, input }: ClaimScope) {
  const queued = await runs.findById(input.runId, input.userId);

  const quotaEvents = queued?.wakeGeneration
    ? await events.listByRunId(input.runId, input.userId, {
        eventTypes: [
          'run.suspended',
          'run.resumed',
          'run.started',
          'run.delivered',
          'run.quota_recovered',
        ],
      })
    : [];

  const quotaRequest = quotaRequestFromEvents(quotaEvents);

  const quotaCompactionState = quotaCompactionStateFromEvents(
    quotaEvents,
    quotaRequest,
  );

  const quotaAttemptId =
    queued?.awaiting?.kind === 'quota'
      ? quotaResumeAttemptId(quotaEvents, queued.wakeGeneration)
      : undefined;

  if (queued?.awaiting?.kind === 'quota' && quotaAttemptId === undefined)
    throw new Error('The quota wake has no waking attempt identity.');

  return {
    quotaEvents,
    quotaRequest,
    quotaAttemptId,
    quotaCompactionState,
    startedCallCut: quotaWaitCutFromEvents(quotaEvents, quotaRequest),
  };
}

async function settleAbortedClaim(
  { tx, services, runs, input }: ClaimScope,
  signal: AbortSignal,
): Promise<RunClaimResult> {
  const status = classifyAbortedRun(signal);
  const message = abortedRunMessage(status, signal);

  const finished = await runs.markFinished(input.runId, input.userId, status, {
    error: { message },
    ...(input.expectedQueueIdentity !== undefined && {
      expectedQueueIdentity: input.expectedQueueIdentity,
    }),
  });

  return {
    settledReply: await services.attemptSettlement.settleAtClaim(
      tx,
      finished,
      status,
      message,
    ),
  };
}

async function settleUnstartedClaim({
  tx,
  services,
  runs,
  input,
}: ClaimScope): Promise<RunClaimResult> {
  const current = await runs.findById(input.runId, input.userId);

  if (
    current?.cancelRequestedAt == null ||
    isTerminalRunStatus(current.status)
  ) {
    return { settledReply: undefined };
  }

  const cancelled = input.expectedQueueIdentity
    ? await runs.markFinished(input.runId, input.userId, 'cancelled', {
        expectedQueueIdentity: input.expectedQueueIdentity,
      })
    : await runs.markFinished(input.runId, input.userId, 'cancelled');

  return {
    settledReply: await services.attemptSettlement.settleAtClaim(
      tx,
      cancelled,
      'cancelled',
      abortedRunMessage('cancelled', input.abortSignal),
    ),
  };
}

async function jobsWakeState(
  { tx, events, input }: ClaimScope,
  started: Run,
  awaiting: AwaitingJobs,
  wakeCause: NonNullable<WakeCause>,
): Promise<ContinueState | undefined> {
  if (wakeCause === 'cancelled')
    throw new Error('A jobs wake cannot carry quota cancellation.');
  await completeWaitInTransaction(tx, started, awaiting, wakeCause);

  return wakeStateFromEvents(
    await events.listByRunId(input.runId, input.userId, {
      eventTypes: [
        'run.suspended',
        'run.resumed',
        'run.started',
        'run.delivered',
        'tool.requested',
        'tool.started',
        'tool.completed',
      ],
    }),
    started.activeAttemptId!,
  );
}

async function resolveWakeState(
  scope: ClaimScope,
  started: Run,
  { wakeCause, quota, startedEvent }: WakeInputs,
): Promise<ContinueState | undefined> {
  const { tx } = scope;
  let wakeState: ContinueState | undefined = quota.quotaCompactionState;

  if (wakeCause !== undefined && started.awaiting !== null) {
    if (started.awaiting.kind === 'quota') {
      await clearQuotaAwaitingInTransaction(tx, started, wakeCause);
      wakeState =
        quotaWakeStateFromEvents(
          [...quota.quotaEvents, startedEvent],
          started.activeAttemptId!,
        ) ?? quota.quotaCompactionState;
    } else {
      wakeState = await jobsWakeState(
        scope,
        started,
        started.awaiting,
        wakeCause,
      );
    }

    if (wakeState === undefined) {
      throw new Error('The resumed Run has no complete wait checkpoint.');
    }
  }

  return wakeState;
}

async function claimInTransaction(
  tx: Db,
  services: RunClaimServices,
  input: RunClaimInput,
): Promise<RunClaimResult> {
  const runs = new RunsRepository(tx);
  const events = new RunEventsRepository(tx);
  const scope: ClaimScope = { tx, services, runs, events, input };

  if (input.abortSignal?.aborted) {
    return settleAbortedClaim(scope, input.abortSignal);
  }

  if (!(await new ChatsRepository(tx).lock(input.chatId, input.userId))) {
    return { settledReply: undefined };
  }

  const quota = await readQuotaClaim(scope);

  const started = await runs.markStarted(input.runId, input.userId, {
    expectedQueueIdentity: input.expectedQueueIdentity,
    attemptId: quota.quotaAttemptId,
  });

  if (!started) return settleUnstartedClaim(scope);

  const wakeCause =
    started.awaiting === null
      ? undefined
      : await pendingWakeInTransaction(tx, started);

  if (
    wakeCause === undefined &&
    (await new NativeFilesRepository(tx).hasMutation(input.runId))
  ) {
    return {
      nativeRecovery: true as const,
      attemptId: started.activeAttemptId!,
    };
  }

  return startClaimedRun(scope, started, wakeCause, quota);
}

async function startClaimedRun(
  scope: ClaimScope,
  started: Run,
  wakeCause: WakeCause,
  quota: QuotaClaim,
): Promise<RunClaimResult> {
  const startedEvent = await scope.events.append(
    scope.input.runId,
    'run.started',
    { attemptId: started.activeAttemptId },
  );

  const wakeState = await resolveWakeState(scope, started, {
    wakeCause,
    quota,
    startedEvent,
  });

  return claimedRun(started, wakeState, quota, startedEvent);
}

function claimedRun(
  started: Run,
  wakeState: ContinueState | undefined,
  quota: QuotaClaim,
  startedEvent: StartedEvent,
): RunClaimResult {
  // Effort is frozen on the Run at admission; never re-read current
  // configuration on a retry.
  return {
    selector: started.selector,
    origin: started.origin,
    selectedEffort: started.selectedEffort ?? undefined,
    effort: started.effort ?? undefined,
    permissionMode: started.permissionMode,
    attemptId: started.activeAttemptId!,
    messageId: started.messageId,
    nativeDeliverySequence: startedEvent.sequence,
    wakeState,
    quotaRequest: quota.quotaRequest,
    quotaWake: started.awaiting?.kind === 'quota',
    ...(quota.startedCallCut && { startedCallCut: true }),
  };
}

/** Claims a Run for one attempt, or settles it where the claim finds it unrunnable. */
export function claimRun(
  services: RunClaimServices,
  input: RunClaimInput,
): Promise<RunClaimResult> {
  return retryRunTransaction(() =>
    services.tenantDb.runAs(input.userId, (tx) =>
      claimInTransaction(tx, services, input),
    ),
  );
}
