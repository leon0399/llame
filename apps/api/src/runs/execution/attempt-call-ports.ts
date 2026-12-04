import type { ModelMessage } from 'ai';
import { loadMediaSizing } from '../../media/epoch-admission';
import type { InRunAttemptProducer } from '../in-run-context-items';
import { mediaAdmissionContext } from './media-admission-context';
import type { AttemptFailedSend } from './attempt-failed-send';
import type { AttemptModelSwitch } from './attempt-model-switch';
import type { CallDeps } from './call-delivery';
import type { CallStream } from './call-stream';
import type { ModelCallErrorDeps } from './model-call-error';
import type { ModelCallFinishDeps } from './model-call-finish';
import type {
  PartsPort,
  ProgressPort,
  StepContextPort,
  TelemetryPort,
  ToolCallRecord,
  ToolsPort,
} from './model-call';
import type { StepBoundary } from './step-boundary';
import type { ToolExecution } from './tool-execution';

export interface CallPortsDeps {
  readonly callDeps: CallDeps;
  readonly noteOutputDelta: TelemetryPort['noteOutputDelta'];
  readonly toolRunner: Pick<ToolExecution, 'startDeferredWait'>;
  readonly stepBoundary: Pick<
    StepBoundary,
    'suspendedByThisAttempt' | 'suspendPendingWait'
  >;
  readonly attemptFailedSend: Pick<
    AttemptFailedSend,
    'persistCutAnchor' | 'settleErrorOutcome'
  >;
  readonly attemptModelSwitch: Pick<
    AttemptModelSwitch,
    'trySwitchStreamFailure'
  >;
  readonly inRunProducer: InRunAttemptProducer | undefined;
  readonly storeInRunSnapshot: StepContextPort['storeInRunSnapshot'];
  readonly callStream: CallStream;
}

/** What the callbacks of one model call read, built once per attempt. */
export interface CallPorts {
  readonly stepStartPorts: ProgressPort & StepContextPort;
  readonly deltaPorts: ProgressPort & TelemetryPort & PartsPort;
  readonly toolsPort: ToolsPort;
  readonly finishDeps: ModelCallFinishDeps;
  readonly errorDeps: ModelCallErrorDeps;
}

function stepContextPortOf(deps: CallPortsDeps): StepContextPort {
  const { callDeps, inRunProducer, storeInRunSnapshot } = deps;
  const { progress, execution, instanceConfig } = callDeps;
  const { client } = callDeps.input;

  return {
    persistStepStartSequence: progress.persistStepStartSequence,
    workspaceRoot: execution.workspaceRoot,
    inRunProducer,
    storeInRunSnapshot,
    compactionStartedThisAttempt: execution.compactionStartedThisAttempt,
    loadProgressCheckMedia: (progressMessages: Array<ModelMessage>) =>
      loadMediaSizing(
        progressMessages,
        execution.media,
        mediaAdmissionContext(client, instanceConfig),
      ),
  };
}

function toolsPortOf(deps: CallPortsDeps): ToolsPort {
  const { attemptFailedSend, toolRunner, callDeps } = deps;

  return {
    persistCutAnchor: attemptFailedSend.persistCutAnchor,
    startDeferredWait: (call: ToolCallRecord) => {
      toolRunner.startDeferredWait(call);
    },
    recordRefusedCall: (call, result, options) => {
      callDeps.tools.recordRefusedCall(call, result, options);
    },
  };
}

function finishDepsOf(
  deps: CallPortsDeps,
  progressPort: ProgressPort,
): ModelCallFinishDeps {
  const { callDeps, stepBoundary, callStream } = deps;
  const { input, attemptId, execution, attempt, progress } = callDeps;

  return {
    input,
    attemptId,
    buildAssistantTelemetry: callDeps.buildAssistantTelemetry,
    ...progressPort,
    attemptSettlement: callDeps.attemptSettlement,
    termination: callDeps.termination,
    tenantDb: callDeps.tenantDb,
    runSettlement: callDeps.runSettlement,
    postTurnWork: callDeps.postTurnWork,
    compactionBoundary: callDeps.compactionBoundary,
    untitled: execution.prepared.untitled,
    recordQuotaRecovery: progress.recordQuotaRecovery,
    suspendedByThisAttempt: stepBoundary.suspendedByThisAttempt,
    suspendPendingWait: stepBoundary.suspendPendingWait,
    effort: callDeps.effort,
    createdMessage: attempt.createdMessage,
    startDelivered: execution.startDelivered,
    stepBudgetOffset: execution.stepBudgetOffset,
    wakeStepOffset: execution.wakeStepOffset,
    continued: execution.continued,
    wakeCompaction: execution.wakeCompaction,
    workspaceRoot: execution.workspaceRoot,
    media: execution.media,
    prepared: execution.prepared,
    attemptContext: execution.attemptContext,
    stepOffset: callDeps.stepOffset,
    tools: callDeps.tools,
    callStream,
  };
}

function errorDepsOf(
  deps: CallPortsDeps,
  progressPort: ProgressPort,
): ModelCallErrorDeps {
  const { callDeps, attemptFailedSend, attemptModelSwitch } = deps;
  const { input, attemptId, instanceConfig } = callDeps;

  return {
    input,
    attemptId,
    buildAssistantTelemetry: callDeps.buildAssistantTelemetry,
    ...progressPort,
    attemptSettlement: callDeps.attemptSettlement,
    termination: callDeps.termination,
    logger: callDeps.logger,
    quotaWaitMaxSeconds: instanceConfig.config.runs.quotaWaitMaxSeconds,
    trySwitchStreamFailure: attemptModelSwitch.trySwitchStreamFailure,
    settleErrorOutcome: attemptFailedSend.settleErrorOutcome,
  };
}

/**
 * The ports every callback of the attempt's model calls reads. Built once per
 * attempt, inside `executePreparedAttempt`, never on the service.
 */
export function assembleCallPorts(deps: CallPortsDeps): CallPorts {
  const { callDeps, noteOutputDelta } = deps;
  const { progress, stepOffset, buildAssistantTelemetry } = callDeps;

  const progressPort = {
    deltas: progress.deltas,
    reasoningDeltas: progress.reasoningDeltas,
    persistDelta: progress.persistDelta,
    persistReasoning: progress.persistReasoning,
  };

  const telemetryPort = { buildAssistantTelemetry, noteOutputDelta };

  const partsPort = {
    stepOffset,
    persistTextMetadata: progress.persistTextMetadata,
    persistReasoningMetadata: progress.persistReasoningMetadata,
  };

  return {
    stepStartPorts: { ...progressPort, ...stepContextPortOf(deps) },
    deltaPorts: { ...progressPort, ...telemetryPort, ...partsPort },
    toolsPort: toolsPortOf(deps),
    finishDeps: finishDepsOf(deps, progressPort),
    errorDeps: errorDepsOf(deps, progressPort),
  };
}
