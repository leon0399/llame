import type { LanguageModelUsage } from 'ai';
import { ChatDeliveriesRepository } from '../../chats/chat-deliveries.repository';
import type { Db, TenantRunner } from '../../db/tenant-db.service';
import type {
  ExecuteRunInput,
  FailedStepCause,
  PreparedAttemptExecution,
  StepEndSignal,
} from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import { RunEventsRepository } from '../runs-repository';
import { retryRunTransaction } from '../run-transaction';
import type { AttemptState } from './attempt-state';
import type { CompactionTrigger } from './compaction-trigger.service';
import type { ProgressLog } from './progress-log';
import type { RunSuspension } from './run-suspension.service';
import type { ToolLifecycle } from './tool-lifecycle';

export interface StepBoundaryDeps {
  readonly state: AttemptState;
  readonly progress: ProgressLog;
  readonly tools: Pick<
    ToolLifecycle,
    'isSettled' | 'openCall' | 'completePendingWait'
  >;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly stepOffset: number;
  readonly execution: PreparedAttemptExecution;
  readonly requestUsageReceipts: ReadonlyArray<LanguageModelUsage>;
  readonly compactableRange: boolean;
  readonly tenantDb: TenantRunner;
  readonly compactionTrigger: Pick<
    CompactionTrigger,
    'automaticCompactionDueAtBoundary'
  >;
  readonly runSuspension: Pick<RunSuspension, 'waitService'>;
}

/**
 * What one attempt decides when a step ends: the cause the boundary records
 * (a delivery, a cancellation, a suspension, or the compaction the step owes),
 * whether the SDK loop stops, and whether a `wait` call suspends the Run.
 */
export class StepBoundary {
  readonly #deps: StepBoundaryDeps;

  constructor(deps: StepBoundaryDeps) {
    this.#deps = deps;
  }

  readonly #automaticCompactionDueAtBoundary = async (): Promise<boolean> => {
    const { state, input, execution, requestUsageReceipts } = this.#deps;
    const { prepared, compactionThreshold, media } = execution;
    const { client } = input;

    const projectedParts = state.collector
      .parts()
      .slice(state.step.resultStart);

    return this.#deps.compactionTrigger.automaticCompactionDueAtBoundary({
      hasBoundary:
        state.step.toolsCompleted > 0 &&
        !state.automaticCompactionDisabled &&
        this.#deps.compactableRange,
      replyParts: projectedParts,
      // A failed send reports no usage, so the last receipt is an earlier
      // request's and cannot measure this step's request (D4).
      latestRequestContextTokens:
        state.sendFailure === undefined
          ? requestUsageReceipts.at(-1)?.inputTokens
          : undefined,
      requestMessages: state.step.boundaryMessages,
      system: prepared.system,
      toolDeclarations: prepared.toolDeclarations,
      thresholdTokens: compactionThreshold,
      client,
      media,
    });
  };

  readonly suspendedByThisAttempt = async (tx: Db): Promise<boolean> => {
    const { input, attemptId } = this.#deps;

    const events = await new RunEventsRepository(tx).listByRunId(
      input.runId,
      input.userId,
      { eventTypes: ['run.suspended'], attemptId, limit: 1 },
    );

    return events.length !== 0;
  };

  // The suspension belongs to this attempt even if a waker already queued
  // or claimed the Run again.
  readonly #resolveStepEndSignal = async (): Promise<StepEndSignal> => {
    const { input } = this.#deps;

    return retryRunTransaction(() =>
      this.#deps.tenantDb.runAs(input.userId, async (tx) => {
        if (await this.suspendedByThisAttempt(tx)) return 'suspend';

        return new ChatDeliveriesRepository(tx).stepEndSignal({
          runId: input.runId,
          chatId: input.chatId,
          userId: input.userId,
        });
      }),
    );
  };

  /**
   * The cause a step end records: the Run's own signal, or the compaction
   * the step owes when nothing outranks it (D1/D4). A cancellation or
   * suspension outranks the compaction, and a spent boundary leaves the
   * cause undefined.
   */
  readonly #resolveBoundaryCause = async (): Promise<FailedStepCause> => {
    const signal = await this.#resolveStepEndSignal();

    if (
      signal === 'cancel' ||
      signal === 'suspend' ||
      !(await this.#automaticCompactionDueAtBoundary())
    )
      return signal;

    this.#deps.state.recordAutomaticCompactionAtBoundary();

    return signal ?? 'compact';
  };

  /**
   * The boundary cause of a step whose send failed after a started call,
   * decided once (D1/D4): the SDK asks `stopWhenExtra` after a started call
   * settles, but a `wait` call has no output, so the loop ends without asking
   * and `onFinish` computes the same cause here.
   */
  readonly resolveFailedStepBoundary = async (): Promise<FailedStepCause> => {
    return this.#deps.state.settleFailedStepBoundary(
      this.#resolveBoundaryCause,
    );
  };

  readonly stopWhenExtra = async (): Promise<boolean> => {
    const { state, progress } = this.#deps;

    // A failed step ends the SDK loop with its own cause: the delivery,
    // cancellation, suspension, and compaction checks keep their shipped
    // meaning, `stopCause` is left alone, and no quota recovery is recorded
    // (the counts carry over, D1).
    if (state.sendFailure !== undefined) {
      state.recordFailedStepBoundary(await this.#resolveBoundaryCause());

      return true;
    }

    await progress.recordQuotaRecovery('completed');
    state.recordStopCause(await this.#resolveBoundaryCause());

    return state.stopCause !== undefined;
  };

  readonly suspendPendingWait = async (
    telemetry: AssistantTurnTelemetry,
  ): Promise<'suspended' | 'cancelled' | 'ready'> => {
    const { state, tools } = this.#deps;

    if (
      !state.pendingWait ||
      state.waitRequest === undefined ||
      tools.isSettled(state.waitRequest.toolCallId)
    )
      return 'ready';

    const request = state.waitRequest;
    const open = tools.openCall(request.toolCallId);

    const suspension = await this.#deps.runSuspension.waitService().suspend({
      runId: this.#deps.input.runId,
      chatId: this.#deps.input.chatId,
      userId: this.#deps.input.userId,
      attemptId: this.#deps.attemptId,
      ...request,
      parts: state.collector.parts(),
      steps: {
        [request.toolCallId]:
          open?.step ?? this.#deps.stepOffset + state.currentStepNumber,
      },
      telemetry,
    });

    if (suspension.kind === 'suspended') return 'suspended';

    if (suspension.cause === 'cancelled') return 'cancelled';

    await tools.completePendingWait(request, suspension.cause);

    return 'ready';
  };
}
