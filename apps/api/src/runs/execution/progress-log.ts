import type { Logger } from '@nestjs/common';
import type { ProviderMetadata } from 'ai';
import { RunEventsRepository } from '../runs-repository';
import type { RunEventType } from '../runs-repository';
import { ChatsRepository } from '../../chats/chats-repository';
import { loggableError } from '../../db/loggable-error';
import type { Db, TenantRunner } from '../../db/tenant-db.service';
import type { ModelRequestRetry } from '../../models/model-client';
import { createDeltaBuffer } from '../stream-bridge/delta-buffer';
import type { QuotaRequestState } from '../quota-wake-projection';
import type { ExecuteRunInput } from '../run-execution.service';
import { RunRowFenceRepository } from '../persistence/run-row-fence.repository';
import type { TerminalRunStatus } from '../run-status';
import { retryRunTransaction } from '../run-transaction';
import type { SupersededModelOutput } from '../stream-bridge/superseded-output';
import type { AttemptState } from './attempt-state';
import { RunNotRunnableError } from './run-not-runnable.error';

export interface ProgressLogDeps {
  readonly state: AttemptState;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly tenantDb: TenantRunner;
  readonly logger: Pick<Logger, 'error'>;
}

/**
 * The attempt's append-only progress log: every event whose position matters
 * for replay (`model.delta`, `reasoning.delta`, tool events) goes through one
 * serialized chain in `AttemptState`, so the insert order that assigns
 * `run_events.sequence` matches stream order. One instance per attempt, never
 * shared across attempts: a paused worker whose attempt another worker has
 * claimed keeps writing to its own chain only. The persisters are arrow
 * properties because the model-call callbacks take them as plain functions.
 */
export class ProgressLog {
  readonly deltas = createDeltaBuffer();
  readonly reasoningDeltas = createDeltaBuffer();
  readonly #deps: ProgressLogDeps;

  constructor(deps: ProgressLogDeps) {
    this.#deps = deps;
  }

  /**
   * Progress events are the replay source of truth. A failed write is logged
   * and reported to the caller, which suppresses the assistant-message
   * projection so history cannot claim a transcript the durable event log
   * cannot replay.
   */
  async #recordProgress(
    write: (
      tx: Parameters<Parameters<TenantRunner['runAs']>[1]>[0],
    ) => Promise<void>,
  ): Promise<boolean> {
    const { input, tenantDb, logger } = this.#deps;

    try {
      await tenantDb.runAs(input.userId, write);

      return true;
    } catch (error) {
      logger.error(
        `Failed to record run progress for run ${input.runId}`,
        loggableError(error),
      );

      return false;
    }
  }

  readonly enqueueEvent = <Payload extends object>(
    eventType: RunEventType,
    payload: Payload,
    payloadInTransaction?: (tx: Db) => Promise<Payload>,
  ): void => {
    const { state, input, tenantDb, logger } = this.#deps;

    void state.chainDeltaWrite(async () => {
      const append = async (tx: Db) => {
        const storedPayload = payloadInTransaction
          ? await payloadInTransaction(tx)
          : payload;

        await new RunEventsRepository(tx).append(
          input.runId,
          eventType,
          storedPayload,
        );
      };

      let recorded: boolean;

      if (payloadInTransaction) {
        try {
          await retryRunTransaction(() => tenantDb.runAs(input.userId, append));
          recorded = true;
        } catch (error) {
          logger.error(
            `Failed to record run progress for run ${input.runId}`,
            loggableError(error),
          );
          recorded = false;
        }
      } else {
        recorded = await this.#recordProgress(append);
      }

      if (!recorded) state.recordProgressWriteFailed();
    });
  };

  readonly persistFencedModelEvent = (
    eventType: 'model.retrying' | 'model.superseded' | 'run.quota_recovered',
    payload:
      | ModelRequestRetry
      | SupersededModelOutput
      | Pick<QuotaRequestState, 'generation' | 'resumeAt'>,
  ): void => {
    const { state, input, attemptId } = this.#deps;

    this.enqueueEvent(eventType, payload, async (tx) => {
      if (state.progressWriteFailed)
        throw new Error('A preceding model progress write failed.');

      if (
        !(await new RunRowFenceRepository(tx).lockForDelivery(
          input.runId,
          input.userId,
          attemptId,
        ))
      )
        throw new RunNotRunnableError(input.runId);

      if (!(await new ChatsRepository(tx).lock(input.chatId, input.userId)))
        throw new RunNotRunnableError(input.runId);

      return payload;
    });
  };

  readonly recordQuotaRecovery = async (
    status: TerminalRunStatus,
  ): Promise<void> => {
    const { state, input } = this.#deps;

    if (
      status !== 'completed' ||
      input.abortSignal?.aborted ||
      state.quotaRequest === undefined
    )
      return;
    const { generation, resumeAt } = state.quotaRequest;
    state.clearQuotaRequest();
    this.persistFencedModelEvent('run.quota_recovered', {
      generation,
      resumeAt,
    });
    await state.deltaWrites;

    if (state.progressWriteFailed)
      throw new Error('The quota recovery could not be recorded.');
  };

  /**
   * Queues a `latestSequence() + 1` read behind every progress write already
   * made, so the number it reports is the one the next event will carry, and
   * hands it to `record` once it is known. A failed read fails the Run's
   * progress writes, as every other queued write does.
   */
  readonly queueNextSequence = (
    label: string,
    record: (sequence: number) => void,
  ): Promise<void> => {
    const { state, input, tenantDb, logger } = this.#deps;

    return state.chainDeltaWrite(async () => {
      try {
        record(
          await retryRunTransaction(() =>
            tenantDb.runAs(
              input.userId,
              async (tx) =>
                (await new RunEventsRepository(tx).latestSequence(
                  input.runId,
                  input.userId,
                )) + 1,
            ),
          ),
        );
      } catch (error) {
        state.recordProgressWriteFailed();
        logger.error(
          `Failed to record the ${label} for run ${input.runId}`,
          loggableError(error),
        );
      }
    });
  };

  readonly persistStepStartSequence = async (): Promise<number> => {
    const { state } = this.#deps;

    await this.queueNextSequence('model request boundary', (sequence) => {
      state.step.recordStartSequence(sequence);
    });

    if (state.progressWriteFailed)
      throw new Error('Failed to record the model request boundary.');

    return state.step.startSequence;
  };

  readonly disableAutomaticCompaction = (): void => {
    if (this.#deps.state.markCompactionDisabled()) {
      this.enqueueEvent('run.compaction_disabled', {});
    }
  };

  // Each buffered `model.delta` event carries the part id of the text it
  // holds, so the durable reconstructor rebuilds the same part boundaries the
  // live collector saw (design A7) and the live bridge can open the same
  // parts. The buffer is drained before the id is switched, so one event never
  // spans two ids.
  //
  // A wire may keep one text id for a whole step (Chat Completions sends `0`
  // across a tool call), while a tool-call part always ends the text part
  // (D3). Text the wire streams after a call then gets an id of its own, so
  // the part it opens starts at its own sequence and a failed send's cut can
  // name it in the live view too.
  readonly persistDelta = (text: string | null): void => {
    const { state } = this.#deps;

    if (text !== null) {
      this.enqueueEvent('model.delta', {
        text,
        ...(state.cursors.textPartId !== undefined && {
          partId: state.cursors.textPartId,
        }),
        stepNumber: state.currentStepNumber,
      });
    }
  };

  // A text part's opaque provider metadata (design A7) rides its own
  // `model.delta`, keyed by the part's adapter id: the Responses wire attaches
  // the item id to the part's start and end, never to a delta, so there is
  // nothing to buffer — only the id the metadata binds to.
  readonly persistTextMetadata = (
    partId: string | undefined,
    providerMetadata: ProviderMetadata,
  ): void => {
    this.enqueueEvent('model.delta', {
      ...(partId !== undefined && { partId }),
      providerMetadata,
      stepNumber: this.#deps.state.currentStepNumber,
    });
  };

  // Reasoning ("thinking") deltas are coalesced in their own buffer and
  // appended through the same chain as `model.delta`, so reasoning and text
  // land in stream order (reasoning precedes text). Each buffered
  // `reasoning.delta` event carries the adapter part id of the text it holds,
  // so the durable reconstructor can rebuild the same part boundaries the live
  // collector saw (design D8).
  readonly persistReasoning = (text: string | null): void => {
    const { state } = this.#deps;

    if (text !== null) {
      this.enqueueEvent('reasoning.delta', {
        text,
        ...(state.cursors.reasoningPartId !== undefined && {
          partId: state.cursors.reasoningPartId,
        }),
        stepNumber: state.currentStepNumber,
      });
    }
  };

  // A reasoning part's opaque provider metadata (design D15) is recorded on
  // its own `reasoning.delta` event: a wire attaches it to a part's start, to
  // an empty delta (the withheld block's signature), or to the part's END, so
  // there is nothing to buffer — only the part id the metadata is bound to.
  readonly persistReasoningMetadata = (
    partId: string | undefined,
    providerMetadata: ProviderMetadata,
  ): void => {
    this.enqueueEvent('reasoning.delta', {
      ...(partId !== undefined && { partId }),
      providerMetadata,
      stepNumber: this.#deps.state.currentStepNumber,
    });
  };

  /** Drains both delta buffers, reasoning first, into the log. */
  readonly flushDeltas = (): void => {
    this.persistReasoning(this.reasoningDeltas.flush());
    this.persistDelta(this.deltas.flush());
  };
}
