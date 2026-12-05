import {
  deliverPendingSteering,
  persistFirstEpochBaselines,
  type BoundaryDelivery,
  type DeliveredBoundary,
  type DeliveryInput,
} from '../control/segment-delivery';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { loggableError } from '../../db/loggable-error';
import { TenantDbService, type Db } from '../../db/tenant-db.service';
import { runs, type Message, type Run } from '../../db/schema';
import type { SupersededModelOutput } from '../stream-bridge/superseded-output';
import {
  ChatsRepository,
  MessagesRepository,
} from '../../chats/chats-repository';
import {
  finalizeRunReply,
  ownsLiveReply,
  persistReply,
  type AssistantTurnTelemetry,
  type AssistantTurnWrite,
} from '../run-reply-finalizer';
import { markCompactItemsDelivered } from '../compaction/mark-compact-items-delivered';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { RunEventsRepository, RunsRepository } from '../runs-repository';
import { finalizeUsageCompleteness } from '../persistence/usage-completeness';
import { ModelsService } from '../../models/models.service';
import { isTerminalRunStatus, type TerminalRunStatus } from '../run-status';
import { promoteNextQueueItem } from '../queue-promotion';
import {
  RunDispatchService,
  type RunDispatcher,
} from '../run-dispatch.service';
import { type RunJob } from '../run-queues';
import { type QuotaRequestState } from '../quota-wake-projection';
import { workerDeadAfterSeconds } from '../../jobs/worker-liveness';
import type {
  InstanceConfigWithIdentity,
  RunModelCapability,
  SkillCatalogFreeze,
} from '../run-execution.service';
import { retryAbortedTransaction } from './retry-aborted-transaction';
import { PostTurnWork } from './post-turn-work.service';

export type FinishRunInput = {
  userId: string;
  runId: string;
  status: TerminalRunStatus;
  attemptId?: string;
  /** Fence a queue-originated terminal write by its observed queue identity. */
  expectedQueueIdentity?: {
    currentJobId: string | null;
    wakeGeneration: number;
  };
  modelCompleted?: {
    usage?: unknown;
    finishReason: unknown;
    telemetry?: AssistantTurnTelemetry;
  };
  runPayload?: unknown;
  error?: unknown;
  assistantTurn?: AssistantTurnWrite;
  synthesizedTurnTelemetry?: AssistantTurnTelemetry;
  skillCatalogFreeze?: SkillCatalogFreeze;
  boundaryCompaction?: NonNullable<DeliveryInput['boundaryCompaction']>;
  quotaRequest?: QuotaRequestState;
  stepBudgetUsed?: number;
  /**
   * The cut a failed send left, written in this terminal transaction
   * (continue-after-broken-send D6): the reply already holds the kept parts
   * and the notice, and this event names the dropped output.
   */
  superseded?: SupersededModelOutput;
};

export type FinishRunResult =
  | {
      outcome: 'won' | 'errored';
      assistantMessage?: Message;
      /** The Run a completed Run's transaction created for a queue item. */
      promoted?: RunJob;
    }
  | { outcome: 'lost'; finalStatus?: string; assistantMessage?: Message }
  | {
      /**
       * A pending item kept the Run live: the segment's reply is closed and
       * the Run moved onto the delivered message under a new attempt.
       */
      outcome: 'delivered';
      assistantMessage?: Message;
      delivery: DeliveredBoundary;
    };

export function hasNoCommittedAssistantTurn(finish: FinishRunResult): boolean {
  return (
    (finish.outcome === 'errored' && !finish.assistantMessage) ||
    (finish.outcome === 'lost' && finish.finalStatus !== 'expired')
  );
}

/**
 * The durable write that ends a Run: its terminal status, its events, and the
 * reply the turn produced commit in one transaction, and the Run that a
 * completion promotes from the Chat's queue is enqueued after that commit.
 * `settleTerminalRun` is the worker-facing entry that adds the post-turn work.
 */
@Injectable()
export class RunSettlement {
  private readonly logger = new Logger(RunSettlement.name);

  constructor(
    private readonly tenantDb: TenantDbService,
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    @Inject(ModelsService)
    private readonly models: RunModelCapability,
    private readonly postTurnWork: PostTurnWork,
    // Enqueues the Run a completed Run promotes from the Chat's queue. Absent
    // only where no queue exists (unit fixtures): nothing is promoted then.
    @Optional()
    @Inject(RunDispatchService)
    private readonly runDispatch?: Pick<RunDispatcher, 'dispatch'>,
  ) {}

  /**
   * Terminal bookkeeping with a tri-state outcome, so callers can tell an
   * idempotent loss (another writer finished the run — read its status to
   * decide what the turn means) from a swallowed DB error.
   *
   * When `assistantTurn` is supplied the message is persisted in THIS
   * transaction, so "run is terminal" and "the answer is readable" become
   * atomic (#261). They used to be two commits, and every reader that landed
   * between them — a resume probe (204: no active run) followed by a history
   * refetch (no assistant message) — lost the answer with nothing left to
   * trigger another fetch.
   *
   * The coupling runs both ways, deliberately: a failure in ANY step here —
   * not only the message write — now rolls back the whole turn, and since the
   * deadman sweep EXPIRES a stranded run rather than re-running it, the
   * streamed answer is then gone rather than merely unacknowledged. That is
   * the accepted cost. What it replaces is worse: a run reporting an answer it
   * never stored, equally unrecoverable and, unlike this, on the normal path.
   */
  async finishRun(input: FinishRunInput): Promise<FinishRunResult> {
    const finish = await this.commitFinishRun(input);

    if (
      finish.outcome === 'won' &&
      finish.promoted !== undefined &&
      this.runDispatch !== undefined
    ) {
      await this.dispatchPromotedRun(this.runDispatch, finish.promoted);
    }

    return finish;
  }

  /** Execute terminal bookkeeping within the caller's tenant transaction. */
  async finishRunInTransaction(
    tx: Db,
    input: FinishRunInput,
  ): Promise<FinishRunResult> {
    const runsRepo = new RunsRepository(tx);
    let current: Run | undefined;

    if (input.expectedQueueIdentity !== undefined) {
      const [candidate] = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.id, input.runId), eq(runs.userId, input.userId)))
        .limit(1);

      if (
        !candidate ||
        !(await new ChatsRepository(tx).lock(candidate.chatId, input.userId))
      ) {
        return { outcome: 'lost', finalStatus: candidate?.status };
      }

      [current] = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.id, input.runId), eq(runs.userId, input.userId)))
        .for('update');

      if (
        !current ||
        isTerminalRunStatus(current.status) ||
        current.finishedAt !== null ||
        current.currentJobId !== input.expectedQueueIdentity.currentJobId ||
        current.wakeGeneration !== input.expectedQueueIdentity.wakeGeneration
      ) {
        return { outcome: 'lost', finalStatus: current?.status };
      }
    }

    let finalAssistantMessage: Message | undefined;

    if (input.status === 'completed' && input.attemptId !== undefined) {
      const finalRun =
        current ?? (await runsRepo.findById(input.runId, input.userId));

      if (finalRun?.kind === 'turn') {
        const finalDelivery = await deliverPendingSteering(tx, {
          run: { runId: input.runId, userId: input.userId },
          attemptId: input.attemptId,
          modelCompleted: input.modelCompleted,
          live: input.assistantTurn,
          telemetry: input.synthesizedTurnTelemetry,
          models: this.instanceConfig.config.models,
          deadWorkerAfterSeconds: workerDeadAfterSeconds(
            this.instanceConfig.config,
          ),
          baselines: input,
          finalAnswer: true,
          stepBudgetUsed: input.stepBudgetUsed,
          boundaryCompaction: input.boundaryCompaction,
        });

        if (
          finalDelivery.kind !== 'cancelled' &&
          finalDelivery.kind !== 'fenced' &&
          (input.boundaryCompaction?.summary == null ||
            finalDelivery.kind === 'nothing-pending')
        ) {
          await this.appendQuotaRecovered(tx, input.runId, input.quotaRequest);
        }

        if (finalDelivery.kind === 'delivered') {
          return {
            outcome: 'delivered',
            assistantMessage: finalDelivery.closedReply,
            delivery: finalDelivery,
          };
        }

        if (finalDelivery.kind === 'final-compacted') {
          finalAssistantMessage = await this.finishFinalCompaction(
            tx,
            input,
            finalRun,
            finalDelivery,
          );
        }
      }
    }

    const finished = await runsRepo.markFinished(
      input.runId,
      input.userId,
      input.status,
      { error: input.error, attemptId: input.attemptId },
    );

    if (!finished) {
      return this.handleLostFinish(tx, input, runsRepo);
    }

    return this.finishRunAfterDelivery({
      tx,
      input,
      finished,
      finalAssistantMessage,
    });
  }

  /**
   * Enqueue the Run a completion promoted, after its commit. `dispatch` fails
   * that Run when the enqueue fails, which frees the Chat for the owner, and
   * logs it; the completed Run behind it stays completed, so the error is not
   * propagated.
   */
  async dispatchPromotedRun(
    dispatcher: Pick<RunDispatcher, 'dispatch'>,
    job: RunJob,
  ): Promise<void> {
    try {
      await dispatcher.dispatch(job);
    } catch {
      // Already logged and the promoted Run already failed by `dispatch`.
    }
  }

  async appendQuotaRecovered(
    tx: Db,
    runId: string,
    request: QuotaRequestState | undefined,
  ): Promise<void> {
    if (request === undefined) return;

    await new RunEventsRepository(tx).append(runId, 'run.quota_recovered', {
      generation: request.generation,
      resumeAt: request.resumeAt,
    });
  }

  private async finishFinalCompaction(
    tx: Db,
    input: FinishRunInput,
    run: Run,
    compaction: Extract<BoundaryDelivery, { kind: 'final-compacted' }>,
  ): Promise<Message> {
    await this.finalizeAssistantTurnTelemetry(tx, input, run);

    const message = await finalizeRunReply(tx, {
      run,
      status: 'completed',
      attemptId: input.attemptId,
      live: input.assistantTurn,
      telemetry: input.synthesizedTurnTelemetry,
      models: this.instanceConfig.config.models,
    });

    if (message === undefined) {
      throw new Error('Final compaction has no assistant reply.');
    }

    await persistFirstEpochBaselines(tx, run, input);
    await compaction.compaction.publishCheckpoint(tx, message);

    await markCompactItemsDelivered(
      tx,
      compaction.commandItems,
      input.userId,
      input.runId,
    );

    return message;
  }

  /**
   * Another writer won the terminal transition. While the Run is terminal or
   * still names this attempt, the attempt's live turn finalizes a reply left
   * `running` under it, and after an expiry salvages what streamed; a newer
   * attempt holding the live Run owns the reply, and a cancellation or an
   * already-recorded answer intentionally gets nothing.
   */
  private async handleLostFinish(
    tx: Db,
    input: FinishRunInput,
    runsRepo: RunsRepository,
  ): Promise<FinishRunResult> {
    const current = await runsRepo.findById(input.runId, input.userId);
    const turn = input.assistantTurn;

    const assistantMessage =
      turn === undefined ||
      current === undefined ||
      (current.activeAttemptId !== input.attemptId &&
        !isTerminalRunStatus(current.status))
        ? undefined
        : await this.persistAttemptTurn(
            tx,
            input,
            current,
            turn,
            current.status === 'expired',
          );

    return {
      outcome: 'lost',
      finalStatus: current?.status,
      assistantMessage,
    };
  }

  private async finishRunAfterDelivery(context: {
    tx: Db;
    input: FinishRunInput;
    finished: Run;
    finalAssistantMessage: Message | undefined;
  }): Promise<FinishRunResult> {
    const { tx, input, finished, finalAssistantMessage } = context;

    if (finalAssistantMessage === undefined) {
      // Completeness reads the reply before the finalizer settles it.
      await this.finalizeAssistantTurnTelemetry(tx, input, finished);
    }

    const assistantMessage =
      finalAssistantMessage ??
      (await finalizeRunReply(tx, {
        run: finished,
        status: input.status,
        attemptId: input.attemptId,
        live: input.assistantTurn,
        telemetry: input.synthesizedTurnTelemetry,
        models: this.instanceConfig.config.models,
      }));

    const events = new RunEventsRepository(tx);

    // The cut this attempt's failed send left: the reply written above holds
    // the kept parts and the notice, and this event names the dropped output
    // (continue-after-broken-send D6). It precedes `model.completed` because
    // the live bridge prunes the step's part starts at `model.completed`, so
    // a cut arriving after it would survive in the live view until reload
    // (design D7).
    if (input.superseded !== undefined) {
      await events.append(input.runId, 'model.superseded', input.superseded);
    }

    if (input.modelCompleted) {
      await events.append(
        input.runId,
        'model.completed',
        assistantMessage === undefined
          ? input.modelCompleted
          : { ...input.modelCompleted, telemetry: assistantMessage.usage },
      );
    }

    // The baselines only the winning turn establishes live in the system
    // prompt, so they ride this attempt-fenced transaction; a losing attempt
    // can never freeze a prompt the winner never rendered.
    if (input.status === 'completed' && finalAssistantMessage === undefined) {
      await persistFirstEpochBaselines(tx, finished, input);
    }

    await events.append(input.runId, `run.${input.status}`, input.runPayload);

    // A recorded cancellation means the owner asked to stop: nothing starts.
    const promoted =
      input.status === 'completed' &&
      finished.cancelRequestedAt === null &&
      this.runDispatch !== undefined
        ? await promoteNextQueueItem(tx, {
            completed: finished,
            models: this.models,
            enabledPermissionModes:
              this.instanceConfig.config.tools.permissionModes,
          })
        : undefined;

    return {
      outcome: 'won',
      assistantMessage,
      promoted,
    };
  }

  /** Finalizes usage completeness against owner-scoped Run and reply state. */
  private async finalizeAssistantTurnTelemetry(
    tx: Db,
    input: Pick<
      FinishRunInput,
      'userId' | 'runId' | 'attemptId' | 'assistantTurn' | 'modelCompleted'
    >,
    run: Run | undefined,
    assistantTurn: AssistantTurnWrite | undefined = input.assistantTurn,
  ): Promise<void> {
    // Telemetry-bearing writers share one object between the completed event
    // and assistant turn, so finalizing the event's object finalizes both.
    const telemetry = input.modelCompleted?.telemetry;

    if (!telemetry) {
      return;
    }

    await finalizeUsageCompleteness(tx, {
      userId: input.userId,
      runId: input.runId,
      attemptId: input.attemptId,
      run,
      chatId: assistantTurn?.chatId ?? run?.chatId,
      inReplyTo: assistantTurn?.inReplyTo ?? run?.messageId,
      telemetry,
    });
  }

  /**
   * Writes an attempt's live turn outside its own terminal transition, where
   * `ownsLiveReply` admits it: onto a reply still `running` under this
   * attempt, and when `salvage` also onto a missing reply or one this attempt
   * dispatched that another writer settled.
   */
  private async persistAttemptTurn(
    tx: Db,
    input: Pick<
      FinishRunInput,
      'userId' | 'runId' | 'attemptId' | 'assistantTurn' | 'modelCompleted'
    >,
    run: Run | undefined,
    turn: AssistantTurnWrite,
    salvage: boolean,
  ): Promise<Message | undefined> {
    const messagesRepo = new MessagesRepository(tx);

    const state = await messagesRepo.findTurnState(
      turn.chatId,
      input.userId,
      turn.inReplyTo,
    );

    if (!ownsLiveReply(state.assistantMessage, input.attemptId, salvage)) {
      return undefined;
    }

    await this.finalizeAssistantTurnTelemetry(tx, input, run, turn);

    return persistReply(messagesRepo, state, {
      chatId: turn.chatId,
      inReplyTo: turn.inReplyTo,
      parts: turn.parts,
      usage: turn.telemetry,
    });
  }

  private async commitFinishRun(
    input: FinishRunInput,
  ): Promise<FinishRunResult> {
    try {
      return await retryAbortedTransaction(() =>
        this.tenantDb.runAs(input.userId, (tx) =>
          this.finishRunInTransaction(tx, input),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Failed to finish run ${input.runId}`,
        loggableError(error),
      );

      // The whole turn rolled back, including an answer the user already
      // watched stream. Atomicity is a guarantee about what readers can
      // OBSERVE, not a reason to throw the answer away when the bookkeeping
      // half is what failed — so salvage it in its own transaction, which is
      // exactly what this path did before the two writes were joined. The run
      // stays non-terminal either way (the single-flight admission path expires
      // it on the chat's next message), so this can only add back a readable
      // answer, never publish a terminal run without one.
      return {
        outcome: 'errored',
        assistantMessage: await this.salvageAssistantMessage(input),
      };
    }
  }

  /** Best-effort standalone persist after the terminal transaction rolled back. */
  private async salvageAssistantMessage(
    input: Pick<
      FinishRunInput,
      'userId' | 'runId' | 'attemptId' | 'assistantTurn' | 'modelCompleted'
    >,
  ): Promise<Message | undefined> {
    const turn = input.assistantTurn;

    if (!turn) {
      return undefined;
    }

    try {
      return await this.tenantDb.runAs(input.userId, async (tx) => {
        const run = await new RunsRepository(tx).findById(
          input.runId,
          input.userId,
        );

        // The terminal transaction rolled back: the reply still holds this
        // attempt's `running` row unless a later attempt has reset it.
        return this.persistAttemptTurn(tx, input, run, turn, true);
      });
    } catch (error) {
      this.logger.error(
        `Failed to salvage the assistant turn for run ${input.runId}`,
        loggableError(error),
      );

      return undefined;
    }
  }

  /**
   * Terminalize work that can outlive its executor (notably retry exhaustion)
   * through the same durable settlement transaction as executor callbacks.
   * Throws when that transaction cannot commit so callers never acknowledge
   * queue work whose terminal state is not durable.
   *
   * A settler holding the attempt's live collector (parent-abort cancellation
   * and expiry) passes `assistantTurn`; every other caller leaves the reply to
   * be rebuilt from the events of the attempt it names (design D3).
   */
  async settleTerminalRun(input: {
    userId: string;
    runId: string;
    status: TerminalRunStatus;
    /** Fence the terminal write by this attempt when one is known. */
    attemptId?: string;
    /** Fence queue-driven expiry by the queue identity it observed. */
    expectedQueueIdentity?: {
      currentJobId: string | null;
      wakeGeneration: number;
    };
    runPayload?: unknown;
    error?: unknown;
    telemetry?: AssistantTurnTelemetry;
    assistantTurn?: AssistantTurnWrite;
    /**
     * The cut this terminal write closes (continue-after-broken-send D6): the
     * reply carries the kept parts and the notice, and this names the dropped
     * output in the same transaction.
     */
    superseded?: SupersededModelOutput;
  }) {
    const { telemetry, ...terminalInput } = input;

    const settlement = await this.finishRun({
      ...terminalInput,
      ...(telemetry !== undefined && {
        modelCompleted: {
          finishReason: telemetry.finishReason,
          telemetry,
        },
      }),
      synthesizedTurnTelemetry: telemetry,
    });

    if (settlement.outcome === 'errored') {
      throw new Error(`Could not durably settle terminal run ${input.runId}.`);
    }

    await this.postTurnWork.afterAssistantTurn(
      settlement.assistantMessage,
      input.userId,
      telemetry,
    );

    return settlement;
  }
}
