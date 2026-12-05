import type { Logger } from '@nestjs/common';
import type { ToolSet } from 'ai';
import { retainedPartsBase64 } from '../../media/retained-media';
import type { ToolContext } from '../../tools/types';
import type { AttemptToolBinding } from '../../tools/attempt-tool-additions';
import type { RunSegmentRegistrar } from '../control/run-abort-registry';
import type {
  ExecuteAttemptInput,
  ModelSwitchDecision,
  PreparedAttemptExecution,
  RunModelCapability,
} from '../run-execution.service';
import { AttemptCallStream } from './attempt-call-stream';
import { AttemptFailedSend } from './attempt-failed-send';
import { AttemptInstructionReads } from './attempt-instruction-reads';
import {
  beginInRunAttempt,
  type InRunProducerServices,
} from './attempt-in-run-producer';
import { AttemptModelSwitch } from './attempt-model-switch';
import {
  recordInterruptedMcpResult,
  storeInRunSnapshot,
} from './attempt-run-records';
import type { AttemptSettlement } from './attempt-settlement.service';
import type { AttemptState } from './attempt-state';
import type { AttemptTelemetry } from './attempt-telemetry';
import {
  buildToolContext,
  type ToolContextServices,
} from './attempt-tool-context';
import type { AttemptWorkspace } from './attempt-workspace.service';
import type { CallDeps } from './call-delivery';
import type { CompactionBoundary } from './compaction-boundary.service';
import { boundaryCompactionPlan } from './compaction-boundary-plan';
import type { CompactionTrigger } from './compaction-trigger.service';
import type { PostTurnWork } from './post-turn-work.service';
import type { ProgressLog } from './progress-log';
import type { RunSettlement } from './run-settlement.service';
import type { RunSuspension } from './run-suspension.service';
import { StepBoundary } from './step-boundary';
import { ToolExecution } from './tool-execution';
import { ToolLifecycle } from './tool-lifecycle';
import { ToolTermination } from './tool-termination';

/**
 * The singletons one attempt's call graph is wired from, handed over by the
 * service. The tool side is `ToolContextServices`; the rest is what the step,
 * settlement and failover collaborators reach.
 */
export type AttemptCallServices = ToolContextServices &
  InRunProducerServices & {
    readonly logger: Logger;
    readonly models: RunModelCapability;
    readonly attemptSettlement: AttemptSettlement;
    readonly runSettlement: RunSettlement;
    readonly runSuspension: RunSuspension;
    readonly postTurnWork: PostTurnWork;
    readonly compactionBoundary: CompactionBoundary;
    readonly compactionTrigger: CompactionTrigger;
    readonly attemptWorkspace: AttemptWorkspace;
    readonly segmentAborts: RunSegmentRegistrar | undefined;
    readonly decideModelSwitch: ModelSwitchDecision;
  };

/** What one attempt contributes to its call graph. */
export interface AttemptCallScope {
  readonly attempt: ExecuteAttemptInput;
  readonly execution: PreparedAttemptExecution;
  readonly state: AttemptState;
  readonly telemetry: AttemptTelemetry;
  readonly progress: ProgressLog;
  /** The step the Run's own parts start at, past a Continue Run's kept ones. */
  readonly stepOffset: number;
  readonly applyCompactionFailure: CallDeps['applyCompactionFailure'];
}

type ToolStack = {
  readonly toolContext: ToolContext;
  readonly tools: ToolLifecycle;
  readonly termination: ToolTermination;
  readonly attemptFailedSend: AttemptFailedSend;
};

type ToolRunnerStack = {
  readonly inRunProducer: ReturnType<typeof beginInRunAttempt>;
  readonly toolRunner: ToolExecution;
  readonly toolSet: ToolSet;
};

type StepControl = {
  readonly stepBoundary: StepBoundary;
  readonly attemptModelSwitch: AttemptModelSwitch;
};

function createFailureHandling(
  services: AttemptCallServices,
  scope: AttemptCallScope,
  tools: ToolLifecycle,
  toolContext: ToolContext,
): Pick<ToolStack, 'termination' | 'attemptFailedSend'> {
  const { attempt, state, telemetry, progress, stepOffset } = scope;
  const { input, attemptId } = attempt;

  const termination = new ToolTermination({
    lifecycle: tools,
    state,
    input,
    attemptId,
    tenantDb: services.tenantDb,
    toolContext,
    attemptSettlement: services.attemptSettlement,
    runSettlement: services.runSettlement,
    buildAssistantTelemetry: telemetry.buildAssistantTelemetry,
    applyFailedSendCut: () => attemptFailedSend.applyFailedSendCut(),
    recordInterruptedMcpResult: (toolCallId, result) =>
      recordInterruptedMcpResult(services, input, toolCallId, result),
  });

  const attemptFailedSend = new AttemptFailedSend({
    state,
    progress,
    input,
    attemptId,
    stepOffset,
    termination,
    runSettlement: services.runSettlement,
    postTurnWork: services.postTurnWork,
  });

  return { termination, attemptFailedSend };
}

function assembleToolStack(
  services: AttemptCallServices,
  scope: AttemptCallScope,
): ToolStack {
  const { attempt, execution, state, progress, stepOffset } = scope;
  const { input, attemptId } = attempt;
  const { media, continued } = execution;

  const toolContext = buildToolContext(services, { attempt, execution, state });

  // The reply's tool bookkeeping. The retained base64 this reply's message
  // already holds is the kept parts of a Continue Run, which the settled
  // reads add to.
  const tools = new ToolLifecycle({
    state,
    input,
    attemptId,
    stepOffset,
    retainedMedia: media.retainedMedia,
    retainedBytesUsed: retainedPartsBase64(continued?.parts ?? []),
    tenantDb: services.tenantDb,
    enqueueEvent: progress.enqueueEvent,
  });

  const { termination, attemptFailedSend } = createFailureHandling(
    services,
    scope,
    tools,
    toolContext,
  );

  return { toolContext, tools, termination, attemptFailedSend };
}

function bindExecutables(
  tools: PreparedAttemptExecution['prepared']['tools'],
): Map<string, AttemptToolBinding> {
  return new Map(
    tools.map(({ declaration, executor, server }) => [
      declaration.id,
      {
        declaration,
        executor,
        ...(server !== undefined && { server, available: true }),
      },
    ]),
  );
}

// The attempt-local catalog is the authority for what the model sees.
function createToolSet(
  tools: PreparedAttemptExecution['prepared']['tools'],
  toolRunner: Pick<ToolExecution, 'createModelToolDefinition'>,
): ToolSet {
  return Object.fromEntries(
    tools.map(({ declaration }) => [
      declaration.id,
      toolRunner.createModelToolDefinition(declaration),
    ]),
  );
}

function createInRunProducer(
  services: AttemptCallServices,
  scope: AttemptCallScope,
  stack: ToolStack,
): ToolRunnerStack['inRunProducer'] {
  const { attempt, execution } = scope;
  const { turnInstructions } = execution;
  const { callTimeoutSeconds } = services.instanceConfig.config.tools;

  const instructionReads = new AttemptInstructionReads({
    tools: stack.tools,
    toolContext: stack.toolContext,
    turnInstructions,
    callTimeoutSeconds,
  });

  return beginInRunAttempt(services, {
    input: attempt.input,
    turn: turnInstructions,
    turnGit: execution.turnGit,
    workspaceRoot: execution.workspaceRoot,
    readPage: instructionReads.readPage,
    admitsRead: instructionReads.admitsRead,
  });
}

function assembleToolRunner(
  services: AttemptCallServices,
  scope: AttemptCallScope,
  stack: ToolStack,
): ToolRunnerStack {
  const { attempt, execution, progress, state } = scope;
  const { input } = attempt;
  const { workspaceRoot, media } = execution;
  const inRunProducer = createInRunProducer(services, scope, stack);

  const toolRunner = new ToolExecution({
    lifecycle: stack.tools,
    state,
    input,
    toolContext: stack.toolContext,
    callTimeoutSeconds: services.instanceConfig.config.tools.callTimeoutSeconds,
    allowedToolRules: services.instanceConfig.config.tools.allowed,
    boundExecutables: bindExecutables(execution.prepared.tools),
    inRunProducer,
    workspaceRoot,
    retainedMedia: media.retainedMedia,
    flushDeltas: progress.flushDeltas,
    recordInterruptedMcpResult: (toolCallId, result) =>
      recordInterruptedMcpResult(services, input, toolCallId, result),
  });

  return {
    inRunProducer,
    toolRunner,
    toolSet: createToolSet(execution.prepared.tools, toolRunner),
  };
}

function assembleStepControl(
  services: AttemptCallServices,
  scope: AttemptCallScope,
  tools: ToolLifecycle,
): StepControl {
  const { attempt, execution, state, telemetry, progress, stepOffset } = scope;
  const { input, attemptId } = attempt;

  const stepBoundary = new StepBoundary({
    state,
    progress,
    tools,
    input,
    attemptId,
    stepOffset,
    execution,
    requestUsageReceipts: telemetry.requestUsageReceipts,
    compactableRange:
      boundaryCompactionPlan(
        execution.attemptContext,
        input.userMessage.seq,
      ) !== null,
    tenantDb: services.tenantDb,
    compactionTrigger: services.compactionTrigger,
    runSuspension: services.runSuspension,
  });

  const attemptModelSwitch = new AttemptModelSwitch({
    state,
    progress,
    attempt,
    startDelivered: execution.startDelivered,
    buildAssistantTelemetry: telemetry.buildAssistantTelemetry,
    tenantDb: services.tenantDb,
    instanceConfig: services.instanceConfig,
    models: services.models,
    decideModelSwitch: services.decideModelSwitch,
    postTurnWork: services.postTurnWork,
  });

  return { stepBoundary, attemptModelSwitch };
}

function createCallDeps(
  services: AttemptCallServices,
  scope: AttemptCallScope,
  stack: ToolStack,
  control: StepControl,
): CallDeps {
  const { attempt, execution, state, telemetry, progress, stepOffset } = scope;
  const { input, attemptId, effort } = attempt;

  return {
    state,
    attempt,
    input,
    attemptId,
    effort,
    stepOffset,
    execution,
    progress,
    tools: stack.tools,
    termination: stack.termination,
    tenantDb: services.tenantDb,
    logger: services.logger,
    instanceConfig: services.instanceConfig,
    compactionBoundary: services.compactionBoundary,
    postTurnWork: services.postTurnWork,
    attemptSettlement: services.attemptSettlement,
    runSettlement: services.runSettlement,
    runSuspension: services.runSuspension,
    buildAssistantTelemetry: telemetry.buildAssistantTelemetry,
    applyFailedSendCut: stack.attemptFailedSend.applyFailedSendCut,
    resolveFailedStepBoundary: control.stepBoundary.resolveFailedStepBoundary,
    switchProviderFailure: control.attemptModelSwitch.switchProviderFailure,
    applyCompactionFailure: scope.applyCompactionFailure,
  };
}

/**
 * Wires one attempt's model-call graph, in the order its parts depend on each
 * other: tools and their settlement, the tool runner and in-Run producer, the
 * step boundary and failover, then the stream that drives them. Starts nothing.
 */
export function assembleAttemptCallStream(
  services: AttemptCallServices,
  scope: AttemptCallScope,
): AttemptCallStream {
  const { attempt, telemetry } = scope;
  const { input, attemptId } = attempt;
  const stack = assembleToolStack(services, scope);
  const runner = assembleToolRunner(services, scope, stack);
  const control = assembleStepControl(services, scope, stack.tools);

  return new AttemptCallStream({
    callDeps: createCallDeps(services, scope, stack, control),
    noteOutputDelta: telemetry.noteOutputDelta,
    toolRunner: runner.toolRunner,
    stepBoundary: control.stepBoundary,
    attemptFailedSend: stack.attemptFailedSend,
    attemptModelSwitch: control.attemptModelSwitch,
    inRunProducer: runner.inRunProducer,
    storeInRunSnapshot: (parts, superseded) =>
      storeInRunSnapshot(
        services.tenantDb,
        { input, attemptId },
        parts,
        superseded,
      ),
    toolSet: runner.toolSet,
    requestUsageReceipts: telemetry.requestUsageReceipts,
    attemptWorkspace: services.attemptWorkspace,
    segmentAborts: services.segmentAborts,
  });
}
