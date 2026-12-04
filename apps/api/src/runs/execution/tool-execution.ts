import { tool, type ToolSet } from 'ai';
import type { ModelToolDeclaration, PermissionDecision } from '../../db/schema';
import type { ReadMediaRef, ToolMediaRef } from '../../media/epoch-admission';
import {
  isUnstoredMedia,
  mediaResultRef,
  submittedLocator,
} from '../../media/epoch-admission';
import type { RetainedMedia } from '../../media/attempt-media';
import { AttemptToolAdditions } from '../../tools/attempt-tool-additions';
import type { AttemptToolBinding } from '../../tools/attempt-tool-additions';
import { isCancelledBeforeExecution } from '../../tools/cancelled-before-execution';
import {
  modelToolOutput,
  renderToolResultForModel,
} from '../../tools/model-text';
import { interruptFateOf } from '../../tools/registry';
import { runTool } from '../../tools/runner';
import { toFlexibleSchema } from '../../tools/schema-utils';
import { splitToolIntent } from '../../tools/tool-intent';
import type { Tool, ToolContext, ToolResult } from '../../tools/types';
import type { InRunAttemptProducer } from '../in-run-context-items';
import type {
  ExecuteRunInput,
  PreparedAttemptExecution,
} from '../run-execution.service';
import { WAIT_SUSPENSION } from '../run-wait-suspension';
import { interruptSettlementOf } from '../tool-settlement';
import type { AttemptState } from './attempt-state';
import type { ToolCallRecord } from './model-call';
import type { OpenToolCall, ToolLifecycle } from './tool-lifecycle';

/** The Run's own signal, with a call's interrupt signal when its fate is `cancel`. */
export function callAbortSignal(
  run: AbortSignal | undefined,
  interrupt: AbortSignal | undefined,
): AbortSignal | undefined {
  if (run === undefined) return interrupt;

  return interrupt === undefined ? run : AbortSignal.any([run, interrupt]);
}

/**
 * The media reference a live `read` sends the model: its stored locator, or the
 * keyed marker of an unstored file, emitted only while this attempt holds the
 * entry its key names. A result without either is text alone.
 */
function retainedReadRef(
  retainedMedia: ReadonlyMap<string, RetainedMedia>,
  toolCallId: string,
  ref: ReadMediaRef | undefined,
): ToolMediaRef | undefined {
  if (ref === undefined || !isUnstoredMedia(ref)) return ref;

  return retainedMedia.has(toolCallId)
    ? { ...ref, key: toolCallId }
    : undefined;
}

export interface ToolExecutionDeps {
  readonly lifecycle: ToolLifecycle;
  readonly state: AttemptState;
  readonly input: ExecuteRunInput;
  readonly toolContext: ToolContext;
  readonly callTimeoutSeconds: number;
  readonly allowedToolRules: ReadonlyArray<string>;
  readonly boundExecutables: Map<string, AttemptToolBinding>;
  readonly inRunProducer: InRunAttemptProducer | undefined;
  readonly workspaceRoot: PreparedAttemptExecution['workspaceRoot'];
  readonly retainedMedia: Map<string, RetainedMedia>;
  /** Drains both delta buffers into the progress log. */
  readonly flushDeltas: () => void;
  readonly recordInterruptedMcpResult: (
    toolCallId: string,
    result: ToolResult,
  ) => Promise<void>;
}

/**
 * Runs the attempt's tool calls through the lifecycle's bookkeeping: the AI
 * SDK's tool definitions, one call's execution, and its settlement against an
 * owner interrupt or a parent abort.
 */
export class ToolExecution {
  readonly #deps: ToolExecutionDeps;
  readonly #additions: AttemptToolAdditions;

  constructor(deps: ToolExecutionDeps) {
    this.#deps = deps;
    this.#additions = new AttemptToolAdditions({
      allowedToolRules: deps.allowedToolRules,
      callTimeoutSeconds: deps.callTimeoutSeconds,
      boundExecutables: deps.boundExecutables,
      createTool: (declaration) => this.createModelToolDefinition(declaration),
    });
    Object.assign(deps.toolContext, { toolAdditions: this.#additions });
  }

  bindToolRecord(record: ToolSet): void {
    this.#additions.bindToolRecord(record);
  }

  /**
   * A `wait` call the SDK declared without an executor runs once its step has
   * requested it; its result settles when the step's call ends.
   */
  startDeferredWait(call: ToolCallRecord): void {
    const { lifecycle, state } = this.#deps;
    const { deferredWaitDeclaration } = lifecycle;

    if (call.toolName !== 'wait' || deferredWaitDeclaration === undefined)
      return;

    state.markDeferredWaitStep();
    lifecycle.deferredWaitCalls.push(
      this.executeDeclaredTool(deferredWaitDeclaration, call).then(
        (): PromiseFulfilledResult<void> => ({
          status: 'fulfilled',
          value: undefined,
        }),
        (error: unknown): PromiseRejectedResult => ({
          status: 'rejected',
          reason: error,
        }),
      ),
    );
  }

  /** The context one call's executor runs with. */
  #callContext(
    declaration: ModelToolDeclaration,
    toolCallId: string,
    open: OpenToolCall | undefined,
    interruptSignal: AbortSignal | undefined,
  ): ToolContext {
    const { lifecycle, input, toolContext, recordInterruptedMcpResult } =
      this.#deps;

    return {
      ...toolContext,
      toolCallId,
      ...(open?.intent !== undefined && { toolIntent: open.intent }),
      yieldSignal: lifecycle.segmentYield,
      abortSignal: callAbortSignal(input.abortSignal, interruptSignal),
      onDerivedDecision: (decision) =>
        lifecycle.recordDerivedDecision(toolCallId, decision),
      onMcpDispatchRecorded: () => {
        if (open !== undefined) open.mcpDispatched = true;

        // The attempt committed after the interrupt settled the call as
        // not run: record its result so a retry finds no bare attempt.
        if (lifecycle.isSettled(toolCallId)) {
          lifecycle.lateMcpWrites.push(
            recordInterruptedMcpResult(
              toolCallId,
              interruptSettlementOf({
                toolName: declaration.id,
                started: true,
                mcpDispatched: true,
              }).result,
            ),
          );
        }
      },
    };
  }

  /** The admission a call commits before its executor starts. */
  async #admitCall(
    call: ToolCallRecord,
    decision: PermissionDecision,
    executor: Tool,
  ): Promise<void> {
    const { lifecycle, inRunProducer, workspaceRoot } = this.#deps;

    // The interrupt already settled a call that was not admitted yet.
    if (lifecycle.isSettled(call.toolCallId)) return;
    await lifecycle.admit(call, decision, executor.classification);

    if (decision.decision === 'allow') {
      // The trigger follows admission, not the result: a call that is
      // allowed loads its directory whether or not it then failed, and a
      // denied or never-admitted call loads nothing.
      inRunProducer?.observeToolCall?.({
        toolName: call.toolName,
        input: call.input,
        workspaceRoot: workspaceRoot.current(),
      });
    }
  }

  /** Runs one call's executor; `call.input` is the input without its intent. */
  async #executeBound(
    declaration: ModelToolDeclaration,
    call: ToolCallRecord,
  ): Promise<{ executor: Tool; result: ToolResult }> {
    const { lifecycle, toolContext, callTimeoutSeconds, flushDeltas } =
      this.#deps;

    const { toolCallId, input: args } = call;
    // Reasoning that directly precedes a call has no text to cross-flush
    // it, so drain both buffers before the call's events.
    flushDeltas();
    const executor = this.#additions.executorFor(declaration.id);

    if (executor === undefined) {
      throw new Error(`Tool "${declaration.id}" has no executor.`);
    }

    // A `cancel` call also stops on its segment's interrupt signal, which is
    // separate from the Run's cancellation (run-steering D7).
    const open = lifecycle.openCall(toolCallId);

    // The fate is decided from the call's own target, never from its tool
    // name: a host command yields, and a remote one is stopped (D13).
    const fate = interruptFateOf(executor, args, {
      ...toolContext,
      toolCallId,
    });

    const interruptSignal =
      fate === 'cancel' ? lifecycle.segment?.signal : undefined;

    if (open !== undefined) open.fate = fate;

    if (open !== undefined && interruptSignal !== undefined) {
      open.interruptSignal = interruptSignal;
    }

    const result = await runTool(
      executor,
      args,
      this.#callContext(declaration, toolCallId, open, interruptSignal),
      callTimeoutSeconds,
      (decision) => this.#admitCall(call, decision, executor),
    );

    return { executor, result };
  }

  /** Settles a call an owner interrupt aborted, by what the tool can prove. */
  async #settleInterruptedCall(
    declaration: ModelToolDeclaration,
    call: ToolCallRecord,
    executor: Tool,
    result: ToolResult,
  ): Promise<void> {
    const { lifecycle } = this.#deps;
    // An owner interrupt aborted this call. A tool with a settlement grace
    // gets its bounded chance to report its own proven result, which the
    // interrupt marks; every other
    // call is settled by the interrupt settlement (run-steering D7). A
    // call the abort reached between admission and spawn never ran.
    const neverRan = isCancelledBeforeExecution(result, declaration.id);

    const provenResult =
      executor.settlementGraceMs !== undefined &&
      !neverRan &&
      !(result.status === 'error' && result.type === 'outcome_unknown');

    if (neverRan && executor.settlementGraceMs !== undefined) {
      lifecycle.recordCompleted(
        call,
        interruptSettlementOf({
          toolName: declaration.id,
          started: false,
          mcpDispatched: false,
        }).result,
        true,
      );
    } else if (provenResult) {
      lifecycle.stoppedCalls.push({
        toolName: declaration.id,
        toolCallId: call.toolCallId,
      });
      lifecycle.recordCompleted(call, result, true);
    } else {
      await lifecycle.interruptSettlement;
    }
  }

  /** Settles a call whose Run aborted while it ran. */
  async #settleAfterAbort(
    call: ToolCallRecord,
    executor: Tool,
    result: ToolResult,
  ): Promise<void> {
    // A tool with a settlement grace gets a bounded chance to report its
    // own proven result after cancellation. Other tools are settled
    // synchronously by the parent-abort listener. An unknown result
    // remains owned by that listener's synthetic settlement.
    const settledAfterAbort =
      executor.settlementGraceMs !== undefined &&
      !(result.status === 'error' && result.type === 'outcome_unknown');

    if (settledAfterAbort) {
      this.#deps.lifecycle.recordCompleted(call, result);
    } else {
      await this.#deps.state.parentAbortSettlement;
    }
  }

  /** Settles a call after its executor returned; `call.input` is as submitted. */
  async #settleBound(
    declaration: ModelToolDeclaration,
    call: ToolCallRecord,
    executor: Tool,
    result: ToolResult,
  ): Promise<ToolResult> {
    const { lifecycle, state, input, inRunProducer, workspaceRoot } =
      this.#deps;

    // The settled observation is what names an entry's canonical root: only
    // the result knows whether the binding was established or switched.
    inRunProducer?.observeToolCall?.({
      toolName: declaration.id,
      input: splitToolIntent(declaration.id, call.input).input,
      workspaceRoot: workspaceRoot.current(),
      result,
    });
    const open = lifecycle.openCall(call.toolCallId);

    if (open?.interruptSignal?.aborted && !input.abortSignal?.aborted) {
      await this.#settleInterruptedCall(declaration, call, executor, result);
    } else if (input.abortSignal?.aborted) {
      await this.#settleAfterAbort(call, executor, result);
    } else {
      lifecycle.recordCompleted(call, result);
    }

    // Live bash and MCP unknowns stay observations; only uncertain native
    // file mutations (edit/write) abort the model loop here.
    if (
      executor.stopsRunOnUnknownOutcome === true &&
      result.status === 'error' &&
      result.type === 'outcome_unknown'
    ) {
      await state.deltaWrites;
      throw new Error(
        'Host command or mutation outcome is unknown; the Run cannot continue.',
      );
    }

    return result;
  }

  executeDeclaredTool(
    declaration: ModelToolDeclaration,
    call: ToolCallRecord,
  ): Promise<ToolResult> {
    const { lifecycle, state, input } = this.#deps;
    const { toolCallId, input: submitted } = call;

    const { input: args, intent } = splitToolIntent(declaration.id, submitted);

    lifecycle.reserveRequest(
      { toolCallId, toolName: declaration.id, input: submitted },
      { intent },
    );

    const completion = Promise.withResolvers<void>();
    const open = lifecycle.openCall(toolCallId);

    if (open !== undefined) open.done = completion.promise;

    return this.#executeBound(declaration, {
      toolCallId,
      toolName: declaration.id,
      input: args,
    })
      .then(({ executor, result }) => {
        if (
          declaration.id === 'wait' &&
          result === WAIT_SUSPENSION &&
          state.waitRequest?.toolCallId === toolCallId &&
          !input.abortSignal?.aborted &&
          !open?.interruptSignal?.aborted &&
          !lifecycle.isSettled(toolCallId)
        ) {
          state.markWaitPending();

          return WAIT_SUSPENSION;
        }

        return this.#settleBound(
          declaration,
          { toolCallId, toolName: declaration.id, input: submitted },
          executor,
          result,
        );
      })
      .finally(completion.resolve);
  }

  createModelToolDefinition(
    declaration: ModelToolDeclaration,
  ): ToolSet[string] {
    const { lifecycle, boundExecutables, retainedMedia } = this.#deps;
    const initialExecutor = boundExecutables.get(declaration.id)?.executor;

    if (initialExecutor === undefined) {
      throw new Error(`Tool "${declaration.id}" has no executor.`);
    }

    if (declaration.id === 'wait') {
      lifecycle.deferredWaitDeclaration = declaration;

      return tool({
        description: declaration.description,
        inputSchema: toFlexibleSchema(declaration.inputSchema)!,
        strict: false,
      });
    }

    // Every result reaches the model through the one rendering: a native
    // file tool as its serialized text — the SDK output type its media
    // reference needs — and every other tool as its JSON value. An image
    // result adds only its reference, which the step composer projects on
    // every step (vision-media D6), so no bytes stay in the Run's response
    // messages.
    const definition = tool<unknown, ToolResult>({
      description: declaration.description,
      inputSchema: toFlexibleSchema(declaration.inputSchema)!,
      execute: (args, { toolCallId }) =>
        this.executeDeclaredTool(declaration, {
          toolCallId,
          toolName: declaration.id,
          input: args,
        }),
      toModelOutput: ({ input: call, output, toolCallId }) =>
        modelToolOutput(
          renderToolResultForModel(declaration.id, output),
          // A result without a stored locator is a reference only while
          // this attempt holds its bytes: the step composer then attaches
          // them or the matching placeholder (D2).
          retainedReadRef(
            retainedMedia,
            toolCallId,
            mediaResultRef(output, submittedLocator(call)),
          ),
        ),
    });

    return definition.type === 'provider'
      ? definition
      : { ...definition, strict: false };
  }
}
