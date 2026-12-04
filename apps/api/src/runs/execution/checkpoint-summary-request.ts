import type { CompactionCapability } from '../../compaction/compaction.service';
import type { PreparedExecutionContext } from '../run-execution.service';
import type { CompactionTrigger } from './compaction-trigger.service';
import type {
  FirstStepInput,
  FirstStepServices,
} from './first-step-preparation';

type CheckpointTrigger = NonNullable<
  Awaited<ReturnType<CompactionTrigger['evaluateCompactionTrigger']>>
>;

type CheckpointSummaryRequest = Parameters<
  CompactionCapability['summarizeCheckpoint']
>[0];

export function checkpointSummaryRequest(
  s: FirstStepServices,
  input: FirstStepInput,
  trigger: CheckpointTrigger,
  estimated: PreparedExecutionContext,
): CheckpointSummaryRequest {
  return trigger.variant === 'window'
    ? windowSummaryRequest(s, input, trigger)
    : thresholdSummaryRequest(s, input, trigger, estimated);
}

function windowSummaryRequest(
  s: FirstStepServices,
  input: FirstStepInput,
  trigger: CheckpointTrigger,
): CheckpointSummaryRequest {
  return {
    variant: 'window',
    chatId: input.run.chatId,
    userId: input.run.userId,
    triggeringUserSeq: input.run.userMessage.seq,
    plan: trigger.plan,
    reservedOutputTokens: s.instanceConfig.config.runs.maxOutputTokens,
    abortSignal: input.run.abortSignal,
    media: input.media,
    onRetry: (retry) =>
      s.compactionBoundary.recordModelRetry(
        { ...input.run, attemptId: input.attemptId },
        retry,
      ),
    // The window variant may summarize through the source Run's
    // model instead; only this exact entry carries the current
    // Run's quota policy.
    quotaWait: {
      maxSeconds: s.instanceConfig.config.runs.quotaWaitMaxSeconds,
      request: input.quotaRequest,
      modelId: input.run.client.model,
    },
  };
}

function thresholdSummaryRequest(
  s: FirstStepServices,
  input: FirstStepInput,
  trigger: CheckpointTrigger,
  estimated: PreparedExecutionContext,
): CheckpointSummaryRequest {
  return {
    variant: 'threshold',
    chatId: input.run.chatId,
    userId: input.run.userId,
    triggeringUserSeq: input.run.userMessage.seq,
    plan: trigger.plan,
    client: input.run.client,
    // The pre-re-bake render: the summary request continues the
    // prefix this very pass produced, cache included.
    system: estimated.system,
    toolDeclarations: estimated.toolDeclarations,
    ...(input.effort !== undefined && { effort: input.effort }),
    reservedOutputTokens: s.instanceConfig.config.runs.maxOutputTokens,
    abortSignal: input.run.abortSignal,
    onRetry: (retry) =>
      s.compactionBoundary.recordModelRetry(
        { ...input.run, attemptId: input.attemptId },
        retry,
      ),
    media: input.media,
    quotaWait: {
      maxSeconds: s.instanceConfig.config.runs.quotaWaitMaxSeconds,
      request: input.quotaRequest,
    },
  };
}
