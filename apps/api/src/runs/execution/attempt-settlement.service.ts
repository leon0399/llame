import { Inject, Injectable } from '@nestjs/common';
import { errorMessageWithoutParams } from '../../db/loggable-error';
import { type Db } from '../../db/tenant-db.service';
import { type Message, type Run } from '../../db/schema';
import { InstanceConfigService } from '../../instance-config/instance-config.service';
import { modelRequestFailure } from '../errors/model-request-failure';
import {
  finalizeRunReply,
  type AssistantTurnTelemetry,
} from '../run-reply-finalizer';
import { RunEventsRepository } from '../runs-repository';
import { type TerminalRunStatus } from '../run-status';
import { PostTurnWork } from './post-turn-work.service';
import {
  abortedRunMessage,
  classifyAbortedRun,
} from './run-abort-classification';
import { RunNotRunnableError } from './run-not-runnable.error';
import {
  RunSettlement,
  type FinishRunInput,
  type FinishRunResult,
} from './run-settlement.service';
import type { InstanceConfigWithIdentity } from '../run-execution.service';

/**
 * Settles a Run from the points of an attempt that hold no live collector: the
 * claim transaction, an abort observed before streaming, a model call that
 * threw before its stream started, and a delta write that failed. Each one
 * ends the Run through `RunSettlement`.
 */
@Injectable()
export class AttemptSettlement {
  constructor(
    @Inject(InstanceConfigService)
    private readonly instanceConfig: InstanceConfigWithIdentity,
    private readonly postTurnWork: PostTurnWork,
    private readonly runSettlement: RunSettlement,
  ) {}

  /**
   * Finalizes the reply of a Run the claim transaction just ended, and
   * records its terminal event. Returns the reply it wrote, so the caller
   * touches and reindexes the chat once the claim commits.
   */
  async settleAtClaim(
    tx: Db,
    finished: Run | undefined,
    status: TerminalRunStatus,
    message: string,
  ): Promise<Message | undefined> {
    if (!finished) return undefined;

    const reply = await finalizeRunReply(tx, {
      run: finished,
      status,
      models: this.instanceConfig.config.models,
    });

    await new RunEventsRepository(tx).append(finished.id, `run.${status}`, {
      message,
    });

    return reply;
  }

  /**
   * Settles a Run from an attempt that does not hold its live collector: the
   * reply is rebuilt in place from the log and keeps its creation time, so
   * only the chat touch and reindex after the commit make its settled content
   * searchable.
   */
  async finishRunWithoutCollector(
    input: FinishRunInput,
  ): Promise<FinishRunResult> {
    const finish = await this.runSettlement.finishRun(input);
    await this.postTurnWork.afterAssistantTurn(
      finish.assistantMessage,
      input.userId,
    );

    return finish;
  }

  /** Settle an observed abort before streaming and suppress queue retries only
   * after the terminal state + matching event are durably visible. Fenced by
   * `attemptId`: only the attempt that observed the abort may settle it, so a
   * reclaimed attempt's late abort cannot cancel the live attempt's run. */
  async settleIfAborted(
    input: {
      userId: string;
      runId: string;
      abortSignal?: AbortSignal;
    },
    attemptId: string,
  ): Promise<void> {
    if (!input.abortSignal?.aborted) return;

    await this.settleAbortedRun(input, attemptId);
  }

  private async settleAbortedRun(
    input: {
      userId: string;
      runId: string;
      abortSignal?: AbortSignal;
    },
    attemptId: string,
  ): Promise<never> {
    const status = classifyAbortedRun(input.abortSignal);
    const message = abortedRunMessage(status, input.abortSignal);

    const finish = await this.finishRunWithoutCollector({
      userId: input.userId,
      runId: input.runId,
      status,
      attemptId,
      runPayload: { status, message },
      error: { message },
    });

    if (finish.outcome === 'errored') {
      throw new Error(
        `Could not durably settle aborted run ${input.runId}; retry required.`,
      );
    }

    throw new RunNotRunnableError(input.runId);
  }

  /**
   * Settle the run as failed because its own progress could not be persisted.
   *
   * Reached from four points in the stream lifecycle — `onError` and
   * `onFinish`, each before and after the assistant turn is written. Once a
   * delta write has failed the durable log no longer matches what the model
   * produced, so the run must not settle as anything but failed, and it must
   * settle the same way from every one of those points.
   */
  async settleProgressWriteFailure(input: {
    userId: string;
    runId: string;
    attemptId: string;
    telemetry: AssistantTurnTelemetry;
  }): Promise<void> {
    const message = 'Run progress could not be persisted.';
    await this.runSettlement.settleTerminalRun({
      userId: input.userId,
      runId: input.runId,
      status: 'failed',
      attemptId: input.attemptId,
      telemetry: input.telemetry,
      runPayload: { status: 'failed', message },
      error: { message },
    });
  }

  async failRunProgressPersistence(input: {
    userId: string;
    runId: string;
    attemptId: string;
    telemetry: AssistantTurnTelemetry;
  }): Promise<void> {
    const message = 'Run progress could not be persisted.';

    try {
      await this.runSettlement.settleTerminalRun({
        userId: input.userId,
        runId: input.runId,
        status: 'failed',
        attemptId: input.attemptId,
        telemetry: input.telemetry,
        runPayload: { status: 'failed', message },
        error: { message },
      });
    } catch {
      // Leave the run nonterminal when even the fallback settlement cannot
      // durably synthesize the missing tool completion.
    }
  }

  /** Records a model call that threw before its stream started as a failed Run. */
  async failSynchronousThrow(
    input: { userId: string; runId: string },
    attemptId: string,
    error: unknown,
  ): Promise<void> {
    const message = errorMessageWithoutParams(error);
    const failure = modelRequestFailure(error);

    const details = {
      message,
      code: failure.code,
      ...(failure.resetsAt !== undefined && { resetsAt: failure.resetsAt }),
      ...(failure.hintMs !== undefined && { hintMs: failure.hintMs }),
    };

    await this.finishRunWithoutCollector({
      userId: input.userId,
      runId: input.runId,
      status: 'failed',
      attemptId,
      runPayload: { status: 'failed', ...details },
      error: details,
    });
  }
}
