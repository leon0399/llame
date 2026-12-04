import * as Sentry from '@sentry/nestjs';
import type { Logger } from '@nestjs/common';
import { CredentialStoreError } from '../../credential-store/credential-refresh-options';
import { loggableError } from '../../db/loggable-error';
import {
  ProviderFailure,
  type ProviderFailureSuperseded,
} from '../../models/provider-failure';
import { quotaWaitForFailure } from '../quota-wait';
import type { AwaitingQuota } from '../../db/schema';
import type { AttemptRun } from '../run-execution.service';
import { turnStatusForTerminalRun } from '../run-reply-finalizer';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import type { TerminalRunStatus } from '../run-status';
import type { AttemptState } from './attempt-state';
import { classifyAbortedRun } from './run-abort-classification';
import type { CallEndPort, ModelCall, ModelCallDeps } from './model-call';

/** How an errored call recovers: another model, a quota wait, or a failed Run. */
export interface ErrorRecoveryPort {
  readonly logger: Pick<Logger, 'error'>;
  readonly quotaWaitMaxSeconds: number;
  readonly trySwitchStreamFailure: (
    error: unknown,
    callSignal: AbortSignal | undefined,
  ) => Promise<AttemptRun | undefined>;
  readonly settleErrorOutcome: (
    error: unknown,
    status: Exclude<TerminalRunStatus, 'completed'>,
    assistantTelemetry: AssistantTurnTelemetry,
    progressFailureTelemetry: AssistantTurnTelemetry,
  ) => Promise<void>;
}

export interface ModelCallErrorDeps
  extends ModelCallDeps, CallEndPort, ErrorRecoveryPort {}

export interface ModelCallError extends ModelCall {
  readonly settlePendingAbort: (cancelRequested: boolean) => Promise<boolean>;
  readonly recoverSupersededSend: (
    failure: ProviderFailure,
    superseded: ProviderFailureSuperseded,
  ) => Promise<void>;
  readonly suspendQuotaSend: (awaiting: AwaitingQuota) => Promise<void>;
}

export function rethrowCredentialStoreError(error: unknown): void {
  if (error instanceof CredentialStoreError) throw error;
}

/** Settles the Run when a stream error is not the failed send itself. */
export async function handleModelCallError(
  state: AttemptState,
  deps: ModelCallErrorDeps,
  call: ModelCallError,
  { error }: { error: unknown },
): Promise<void> {
  const {
    input,
    attemptId,
    logger,
    quotaWaitMaxSeconds,
    attemptSettlement,
    termination,
    deltas,
    reasoningDeltas,
    buildAssistantTelemetry,
    persistDelta,
    persistReasoning,
    trySwitchStreamFailure,
    settleErrorOutcome,
  } = deps;

  const {
    closeSegment,
    settlePendingAbort,
    recoverSupersededSend,
    suspendQuotaSend,
  } = call;

  // The send failure itself is not an outcome: the Run has already
  // recorded it, its calls still settle, and `onFinish` decides
  // (D2). Any other error — an abort reason, a later failure — takes
  // the shipped path below.
  if (state.sendFailure !== undefined && error === state.sendFailure.failure)
    return;

  const restarting =
    error instanceof ProviderFailure &&
    error.superseded !== undefined &&
    !call.signal?.aborted &&
    !input.abortSignal?.aborted;

  if (!restarting) {
    state.endWorkspaceAttempt();
    termination.unwatchParentAbort();
    closeSegment();
  }

  if (await settlePendingAbort(false)) return;

  if (restarting) {
    await recoverSupersededSend(error, error.superseded);

    return;
  }

  const switched = await trySwitchStreamFailure(error, call.signal);

  if (switched !== undefined) {
    call.setNextCall(() => Promise.resolve(switched));

    return;
  }

  rethrowCredentialStoreError(error);

  if (error instanceof ProviderFailure && !call.signal?.aborted) {
    const awaiting = quotaWaitForFailure(
      error,
      quotaWaitMaxSeconds,
      state.quotaRequest,
    );

    if (awaiting !== undefined) {
      await suspendQuotaSend(awaiting);

      return;
    }
  }

  // On the request thread the stream has already sent HTTP headers, so
  // this error can't reach an exception filter — log + record it.
  logger.error(`Stream error for chat ${input.chatId}`, loggableError(error));

  const status = input.abortSignal?.aborted
    ? classifyAbortedRun(input.abortSignal)
    : 'failed';

  // A cancelled or superseded Run is not a fault.
  if (status === 'failed') {
    Sentry.captureException(error, {
      tags: {
        'stead.run_id': input.runId,
        'stead.chat_id': input.chatId,
      },
    });
  }

  const assistantTelemetry = buildAssistantTelemetry(
    null,
    turnStatusForTerminalRun(status),
  );

  const progressFailureTelemetry =
    status === 'failed'
      ? assistantTelemetry
      : buildAssistantTelemetry(null, 'error');

  persistReasoning(reasoningDeltas.flush());
  persistDelta(deltas.flush());
  await state.deltaWrites;

  if (state.progressWriteFailed) {
    await attemptSettlement.settleProgressWriteFailure({
      userId: input.userId,
      runId: input.runId,
      attemptId,
      telemetry: progressFailureTelemetry,
    });

    return;
  }

  await settleErrorOutcome(
    error,
    status,
    assistantTelemetry,
    progressFailureTelemetry,
  );
}
