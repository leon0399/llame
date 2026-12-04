import type {
  ExecuteAttemptInput,
  PreparedAttemptExecution,
  QuotaResumeAttemptResult,
} from '../run-execution.service';
import type { QuotaRequestState } from '../quota-wake-projection';
import type { AttemptState } from './attempt-state';
import type { AttemptTelemetry } from './attempt-telemetry';
import type { WakeBoundary } from './wake-boundary.service';

export interface QuotaBoundaryResumeDeps {
  readonly wakeBoundary: Pick<WakeBoundary, 'resumeQuotaAttempt'>;
  readonly state: AttemptState;
  readonly telemetry: Pick<AttemptTelemetry, 'buildAssistantTelemetry'>;
}

type ResumeQuotaInput = Parameters<WakeBoundary['resumeQuotaAttempt']>[0];

/** The quota request a wake resumes, and the boundary it resumes at. */
interface QuotaBoundaryWake {
  readonly quotaRequest: QuotaRequestState;
  readonly resumeAt: ResumeQuotaInput['resumeAt'];
  readonly closingStatus: 'completed' | 'aborted';
}

function quotaResumeInput(
  deps: QuotaBoundaryResumeDeps,
  attempt: ExecuteAttemptInput,
  execution: PreparedAttemptExecution,
  wake: QuotaBoundaryWake,
): ResumeQuotaInput {
  const { state, telemetry } = deps;
  const { input, attemptId, effort, createdMessage } = attempt;
  const { quotaRequest, resumeAt, closingStatus } = wake;

  return {
    run: input,
    attemptId,
    context: execution.attemptContext,
    prepared: execution.prepared,
    effort,
    media: execution.media,
    workspaceRoot: execution.workspaceRoot,
    replyParts: [],
    keptPartCount: execution.continued?.parts.length ?? 0,
    stepBudgetUsed: execution.stepBudgetOffset + execution.wakeStepOffset,
    quotaRequest,
    resumeAt,
    quotaParts: () => state.collector.parts(),
    telemetry: telemetry.buildAssistantTelemetry(null, closingStatus),
    createdMessage,
    quotaAssistantTurn: () => ({
      chatId: input.chatId,
      inReplyTo: input.userMessage.id,
      parts: state.collector.parts(),
      telemetry: telemetry.buildAssistantTelemetry(null, closingStatus),
    }),
    ...(quotaRequest.stoppedCalls !== undefined && {
      quotaStoppedCalls: quotaRequest.stoppedCalls,
    }),
    userId: input.userId,
    runId: input.runId,
    startDelivered: execution.startDelivered,
  };
}

/**
 * A boundary or final-answer quota wake finishes the summary the suspension
 * interrupted BEFORE the target request is dispatched. When that boundary
 * delivers or stops, this Run never sent the request, so the accepted-turn
 * items, told state and `model.requested` must not be committed for it; a
 * summary that resolves without a delivery then dispatches the request it
 * actually sends. The summary itself runs under the existing active-attempt
 * fence inside `prepareBoundaryCompaction`. Undefined when the attempt does
 * not wake at a boundary.
 */
export async function resumeQuotaBoundary(
  deps: QuotaBoundaryResumeDeps,
  attempt: ExecuteAttemptInput,
  execution: PreparedAttemptExecution,
): Promise<QuotaResumeAttemptResult | undefined> {
  const { state, wakeBoundary } = deps;
  const { quotaRequest } = state;

  if (
    quotaRequest?.resumeAt !== 'boundary' &&
    quotaRequest?.resumeAt !== 'finalAnswer'
  )
    return undefined;

  const resumed = await wakeBoundary.resumeQuotaAttempt(
    quotaResumeInput(deps, attempt, execution, {
      quotaRequest,
      resumeAt: quotaRequest.resumeAt,
      closingStatus:
        quotaRequest.stoppedCalls === undefined ? 'completed' : 'aborted',
    }),
  );

  if (resumed.kind === 'delivered') return resumed;

  state.clearQuotaRequest();

  return resumed;
}
