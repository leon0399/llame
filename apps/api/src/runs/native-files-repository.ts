import { ChatsRepository } from '../chats/chats-repository';
import { NativeReceiptsRepository } from './persistence/native-receipts-repository';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { RunRowFenceRepository } from './persistence/run-row-fence.repository';
import { and, desc, eq, gt, isNull, max, or, sql } from 'drizzle-orm';
import {
  isRecord,
  isString,
  type ToolResult,
  type UnknownRecord,
} from '@workspace/runtime-safety';
import { runEvents, runs, type Run } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { nonTerminalRun, isTerminalRunStatus } from './run-status';
import { isArtifactLocator } from '../tools/artifact-locator';

/** Absolute paths bind the Run to one host; a resolved locator binds nothing. */
export type NativeFenceMode =
  | { readonly bound: true; readonly executorId: string }
  | { readonly bound: false };

export type HostPromotionRecoveryResult = {
  readonly disposition: 'recovery_won' | 'receipt' | 'fenced';
  readonly result: ToolResult;
};

/** The Run row state a fence decides under its lock. */
type LockedRun = {
  readonly activeAttemptId: string | null;
  readonly status: Run['status'];
  readonly cancelRequestedAt: Date | null;
};

/** The delivery identity a fence decides; the caller's attempt is optional. */
type DeliveryFenceInput = {
  runId: string;
  userId: string;
  deliverySequence: number | undefined;
  attemptId?: string;
};

/** Uses the existing owner-scoped Run row and append-only event log. */
export class NativeFilesRepository {
  constructor(private readonly db: Db) {}

  private async lockRecoveryRun(input: {
    runId: string;
    userId: string;
    attemptId: string;
  }): Promise<Run | undefined> {
    const runs = new RunsRepository(this.db);
    const candidate = await runs.findById(input.runId, input.userId);

    if (candidate === undefined) return undefined;

    const chat = await new ChatsRepository(this.db).lock(
      candidate.chatId,
      input.userId,
    );

    if (chat === undefined) return undefined;

    return new RunRowFenceRepository(this.db).lockHostPromotionRecovery(
      input.runId,
      input.userId,
      input.attemptId,
    );
  }

  private async recordedHostPromotionReceipt(
    events: NativeReceiptsRepository,
    input: {
      runId: string;
      userId: string;
      toolCallId: string;
      result: ToolResult;
    },
  ): Promise<ToolResult | undefined> {
    const prior = await events.findNativeResult(
      input.runId,
      input.userId,
      input.toolCallId,
    );

    if (prior === undefined) return undefined;

    const stored =
      isRecord(prior.payload) && isRecord(prior.payload.result)
        ? recordedResult(prior.payload.result)
        : undefined;

    return stored ?? input.result;
  }

  /**
   * Terminal recovery and host promotion arbitrate on the Run row. Take the
   * Chat lock first, then the current Run lock. If recovery acquires it first,
   * append the fallback receipt before releasing the lock; a later promotion
   * then finds that receipt and cannot create a job.
   */
  async recoverHostPromotion(input: {
    runId: string;
    userId: string;
    attemptId: string;
    toolCallId: string;
    result: ToolResult;
  }): Promise<HostPromotionRecoveryResult> {
    const run = await this.lockRecoveryRun(input);
    const events = new RunEventsRepository(this.db);
    const receipts = new NativeReceiptsRepository(this.db);
    const prior = await this.recordedHostPromotionReceipt(receipts, input);

    if (prior !== undefined) {
      return { disposition: 'receipt', result: prior };
    }

    if (
      run === undefined ||
      !(await receipts.hasNativeAttempt(
        input.runId,
        input.userId,
        input.toolCallId,
      ))
    ) {
      return { disposition: 'fenced', result: input.result };
    }

    await events.append(input.runId, 'native.result', {
      toolCallId: input.toolCallId,
      result: input.result,
    });

    return { disposition: 'recovery_won', result: input.result };
  }

  /**
   * Whether this delivery of the Run is the current one, under the Run row
   * lock. A caller that names its `attemptId` also needs it to be the Run's
   * active attempt: a delivery moves the Run to a new attempt, so a call of the
   * segment it closed cannot record anything after `run.delivered`.
   */
  async isCurrentDelivery(input: DeliveryFenceInput): Promise<boolean> {
    if (input.deliverySequence === undefined) return false;
    const locked = await this.lockRun(input.runId, input.userId);

    return locked !== undefined && (await this.matchesDelivery(locked, input));
  }

  /**
   * Whether this delivery may still change the Chat's Workspace binding: the
   * delivery is current and the Run has not finished. A cancellation request
   * stays admitted, because a stopped Run still clears its binding while it
   * settles and the Machine may be offline; a finished Run accepts no new
   * transition, so a late exit cannot clear a later Run's binding.
   */
  async isCurrentUnfinishedDelivery(
    input: DeliveryFenceInput,
  ): Promise<boolean> {
    if (input.deliverySequence === undefined) return false;
    const locked = await this.lockRun(input.runId, input.userId);

    if (locked === undefined || isTerminalRunStatus(locked.status))
      return false;

    return this.matchesDelivery(locked, input);
  }

  /**
   * Whether the Run may still admit an effect: its current delivery, and a Run
   * that is neither cancelled nor finished. A cancellation request is a
   * committed decision the worker settles later, so an effect admitted after it
   * would outlive the owner's stop; a finished Run accepts nothing new
   * (durable-runs "Native effect admission").
   */
  async admitsEffect(input: DeliveryFenceInput): Promise<boolean> {
    if (input.deliverySequence === undefined) return false;
    const locked = await this.lockRun(input.runId, input.userId);

    if (locked === undefined) return false;

    if (locked.cancelRequestedAt !== null) return false;

    if (isTerminalRunStatus(locked.status)) return false;

    return this.matchesDelivery(locked, input);
  }

  private async matchesDelivery(
    locked: LockedRun,
    input: DeliveryFenceInput,
  ): Promise<boolean> {
    if (
      input.attemptId !== undefined &&
      locked.activeAttemptId !== input.attemptId
    ) {
      return false;
    }

    return (
      (await this.latestStartedSequence(input.runId)) === input.deliverySequence
    );
  }

  /**
   * Binding pins the Run to one host filesystem, which an absolute path needs
   * and a `kb://` locator does not: every runs worker resolves every owner's
   * Space, so binding one would turn a queue retry elsewhere into
   * `executor_unavailable` for a target that worker can reach. The caller
   * states which it means — an omitted executor would otherwise silently
   * unbind a path that required it.
   *
   * A read only records nothing, so the delivery fence decides it. Every other
   * operation admits an effect and needs an uncancelled, unfinished Run.
   */
  async begin(input: {
    runId: string;
    userId: string;
    fence: NativeFenceMode;
    deliverySequence: number | undefined;
    attemptId?: string;
    toolCallId: string;
    operation: 'read' | 'edit' | 'write' | 'bash' | 'mcp' | 'worktree';
    path: string;
  }): Promise<ToolResult | undefined> {
    const delivery = {
      runId: input.runId,
      userId: input.userId,
      deliverySequence: input.deliverySequence,
      attemptId: input.attemptId,
    };

    if (input.operation === 'read')
      return (await this.isCurrentDelivery(delivery))
        ? undefined
        : executorUnavailable();

    if (!(await this.admitsEffect(delivery))) return executorUnavailable();

    if (
      input.fence.bound &&
      !(await this.bind(input.runId, input.userId, input.fence.executorId))
    )
      return executorUnavailable();

    return this.recordAttempt({
      runId: input.runId,
      toolCallId: input.toolCallId,
      operation: input.operation,
      path: input.path,
    });
  }

  private async recordAttempt(input: {
    runId: string;
    toolCallId: string;
    operation: 'edit' | 'write' | 'bash' | 'mcp' | 'worktree';
    path: string;
  }): Promise<ToolResult | undefined> {
    const outcome = await this.priorOutcome(input.runId, input.toolCallId);

    if (outcome) return outcome;
    await new RunEventsRepository(this.db).append(
      input.runId,
      'native.attempt',
      {
        toolCallId: input.toolCallId,
        operation: input.operation,
        path: input.path,
      },
    );

    return undefined;
  }

  private async lockRun(
    runId: string,
    userId: string,
  ): Promise<LockedRun | undefined> {
    const [row] = await this.db
      .select({
        activeAttemptId: runs.activeAttemptId,
        status: runs.status,
        cancelRequestedAt: runs.cancelRequestedAt,
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.userId, userId)))
      .for('update')
      .limit(1);

    return row;
  }

  private async latestStartedSequence(
    runId: string,
  ): Promise<number | undefined> {
    const [latestStarted] = await this.db
      .select({ sequence: runEvents.sequence })
      .from(runEvents)
      .where(
        and(eq(runEvents.runId, runId), eq(runEvents.eventType, 'run.started')),
      )
      .orderBy(desc(runEvents.sequence))
      .limit(1);

    return latestStarted?.sequence;
  }

  private async bind(
    runId: string,
    userId: string,
    executorId: string,
  ): Promise<boolean> {
    const rows = await this.db
      .update(runs)
      .set({ workerId: executorId })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.userId, userId),
          isNull(runs.cancelRequestedAt),
          nonTerminalRun(),
          or(isNull(runs.workerId), eq(runs.workerId, executorId)),
        ),
      )
      .returning({ id: runs.id });

    return rows.length === 1;
  }

  /**
   * Whether the Run's current segment attempted a mutation: only the events
   * after the latest `run.delivered` count, so a settled write of an earlier
   * segment does not stop a retry (run-steering D4).
   */
  async hasMutation(runId: string): Promise<boolean> {
    const latestDelivered = this.db
      .select({ sequence: max(runEvents.sequence) })
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, runId),
          eq(runEvents.eventType, 'run.delivered'),
        ),
      );

    const rows = await this.db
      .select({ id: runEvents.sequence })
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, runId),
          eq(runEvents.eventType, 'native.attempt'),
          gt(runEvents.sequence, sql`coalesce((${latestDelivered}), 0)`),
        ),
      )
      .limit(1);

    return rows.length > 0;
  }

  async priorOutcome(
    runId: string,
    toolCallId: string,
  ): Promise<ToolResult | undefined> {
    const [event] = await this.db
      .select({ eventType: runEvents.eventType, payload: runEvents.payload })
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, runId),
          sql`${runEvents.payload}->>'toolCallId' = ${toolCallId}`,
          or(
            eq(runEvents.eventType, 'native.attempt'),
            eq(runEvents.eventType, 'native.result'),
          ),
        ),
      )
      .orderBy(desc(runEvents.sequence))
      .limit(1);

    if (!event) return undefined;

    if (event.eventType === 'native.result' && isRecord(event.payload)) {
      const result = event.payload.result;
      const recorded = isRecord(result) ? recordedResult(result) : undefined;

      if (recorded !== undefined) return recorded;
    }

    return {
      status: 'error',
      type: 'outcome_unknown',
      message:
        'A previous host command, mutation, or MCP operation may have executed; it will not be repeated.',
    };
  }
}

/**
 * A recorded `native.result`: the success record as stored, or the error it
 * described. A settled open call keeps the artifact locator the earlier attempt
 * stored, so the replay still names it (D4).
 */
function recordedResult(result: UnknownRecord): ToolResult | undefined {
  if (result.status === 'success') {
    const { artifact, ...rest } = result;

    return {
      ...rest,
      status: 'success',
      ...(isArtifactLocator(artifact) && { artifact }),
    };
  }

  if (result.status !== 'error') return undefined;

  if (!isString(result.type) || !isString(result.message)) return undefined;
  const { artifact, leftDirectory } = result;

  return {
    status: 'error',
    type: result.type,
    message: result.message,
    ...(isArtifactLocator(artifact) && { artifact }),
    ...(isString(leftDirectory) && { leftDirectory }),
  };
}

function executorUnavailable(): ToolResult {
  return {
    status: 'error',
    type: 'executor_unavailable',
    message: 'This Run cannot use this native executor.',
  };
}
