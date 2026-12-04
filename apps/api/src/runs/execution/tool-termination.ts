import { isRecord } from '@workspace/runtime-safety';
import type { TenantRunner } from '../../db/tenant-db.service';
import { isHostBashCall } from '../../tools/bash-target';
import { BASH_SETTLEMENT_GRACE_MS } from '../../tools/bash-limits';
import type { InterruptFate, ToolContext, ToolResult } from '../../tools/types';
import type { ExecuteRunInput, FailedSendCut } from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import { turnStatusForTerminalRun } from '../run-reply-finalizer';
import type { TerminalRunStatus } from '../run-status';
import {
  interruptSettlementOf,
  toolTerminationMessage,
  toolTerminationResult,
} from '../tool-settlement';
import type { AttemptSettlement } from './attempt-settlement.service';
import type { AttemptState } from './attempt-state';
import type { TelemetryPort } from './model-call';
import { NativeFilesRepository } from '../native-files-repository';
import { retryAbortedTransaction } from './retry-aborted-transaction';
import {
  classifyAbortedRun,
  expiredRunMessage,
} from './run-abort-classification';
import type { RunSettlement } from './run-settlement.service';
import type { OpenToolCall, ToolLifecycle } from './tool-lifecycle';

async function recoverHostPromotionWithRetry(
  tenantDb: TenantRunner,
  input: {
    runId: string;
    userId: string;
    attemptId: string;
    toolCallId: string;
    result: ToolResult;
  },
): Promise<ToolResult> {
  return (
    await retryAbortedTransaction(() =>
      tenantDb.runAs(input.userId, (tx) =>
        new NativeFilesRepository(tx).recoverHostPromotion(input),
      ),
    )
  ).result;
}

export interface ToolTerminationDeps {
  readonly lifecycle: ToolLifecycle;
  readonly state: AttemptState;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly tenantDb: TenantRunner;
  readonly toolContext: ToolContext;
  readonly attemptSettlement: AttemptSettlement;
  readonly runSettlement: RunSettlement;
  readonly buildAssistantTelemetry: TelemetryPort['buildAssistantTelemetry'];
  readonly applyFailedSendCut: () => Promise<FailedSendCut | undefined>;
  readonly recordInterruptedMcpResult: (
    toolCallId: string,
    result: ToolResult,
  ) => Promise<void>;
}

/**
 * Settles the attempt's open tool calls when the Run terminates or an owner
 * interrupt cuts the model call in flight. The bookkeeping stays in the
 * lifecycle; this holds the grace windows and the terminal writes.
 */
export class ToolTermination {
  readonly #deps: ToolTerminationDeps;
  readonly #lifecycle: ToolLifecycle;

  constructor(deps: ToolTerminationDeps) {
    this.#deps = deps;
    this.#lifecycle = deps.lifecycle;
  }

  /**
   * Settle selected still-open tool calls when the run terminates (#293).
   * Runs through recordCompleted so each settlement emits its durable
   * `tool.completed` event AND fills its reserved part — the live stream,
   * the event log and history then agree. Host bash calls stay open during
   * the bounded parent-abort grace so a known result can win; after it, a
   * Run-row-fenced `native.result` arbitrates with any pending promotion
   * before the tool activity is completed.
   * The part collector ignores a genuine late result for an already-settled
   * call.
   */
  async settleOpenCalls(
    status: 'cancelled' | 'expired' | 'failed',
    shouldSettle: (toolName: string) => boolean = () => true,
  ): Promise<void> {
    const { state, input, attemptId, tenantDb, toolContext } = this.#deps;

    // recordCompleted deletes the current key; removing the entry being
    // visited is well-defined for a Map iterator.
    for (const [
      toolCallId,
      { toolName, toolInput, classification },
    ] of this.#lifecycle.openCalls()) {
      if (!shouldSettle(toolName)) continue;

      let result = toolTerminationResult(status, toolName);

      if (
        toolName === 'bash' &&
        classification !== undefined &&
        isRecord(toolInput) &&
        isHostBashCall(toolInput, toolContext)
      ) {
        await state.deltaWrites;
        result = await recoverHostPromotionWithRetry(tenantDb, {
          runId: input.runId,
          userId: input.userId,
          attemptId,
          toolCallId,
          result,
        });
      }

      this.#lifecycle.recordCompleted(
        { toolCallId, toolName, input: toolInput },
        result,
      );
    }
  }

  async settleOpenAndDrain(
    status: Exclude<TerminalRunStatus, 'completed'>,
    telemetry: AssistantTurnTelemetry,
  ): Promise<boolean> {
    const { state, input, attemptId, attemptSettlement } = this.#deps;

    await this.settleOpenCalls(status);
    // settleOpenCalls enqueued new events via recordCompleted.
    // Without this await, finishRun's terminal event can commit before the
    // settlement events, and a process kill in that window permanently loses them.
    await state.deltaWrites;

    if (!state.progressWriteFailed) return true;
    await attemptSettlement.settleProgressWriteFailure({
      userId: input.userId,
      runId: input.runId,
      attemptId,
      telemetry,
    });

    return false;
  }

  #settleInterruptedCall(
    toolCallId: string,
    call: OpenToolCall,
    started: boolean,
    mcpWrites: Array<Promise<void>>,
  ): void {
    const { result, stopped } = interruptSettlementOf({
      toolName: call.toolName,
      started,
      mcpDispatched: call.mcpDispatched === true,
    });

    if (stopped) {
      this.#lifecycle.stoppedCalls.push({
        toolName: call.toolName,
        toolCallId,
      });

      // A later retry of a sent MCP call must not find a bare attempt.
      if (call.toolName.startsWith('mcp__')) {
        mcpWrites.push(
          this.#deps.recordInterruptedMcpResult(toolCallId, result),
        );
      }
    }

    const record = {
      toolCallId,
      toolName: call.toolName,
      input: call.toolInput,
    };

    // A call still waiting on admission has no request event yet; the
    // stream and the event-rebuilt reply drop a completion without one.
    // No classification is set, so the call stays not started.
    if (call.requested !== true) {
      this.#lifecycle.emitRequested(record, undefined);
    }

    this.#lifecycle.recordCompleted(record, result, true);
  }

  #settleInterrupted(
    shouldSettle: (call: {
      toolName: string;
      started: boolean;
      fate?: InterruptFate;
    }) => boolean,
    mcpWrites: Array<Promise<void>>,
  ): void {
    for (const [toolCallId, call] of this.#lifecycle.openCalls()) {
      // System-origin reads finish on their own and are no model call.
      if (call.origin !== undefined) continue;
      const started = call.classification !== undefined;

      if (!shouldSettle({ toolName: call.toolName, started, fate: call.fate }))
        continue;

      this.#settleInterruptedCall(toolCallId, call, started, mcpWrites);
    }
  }

  /**
   * Settles the open calls once, by fate: a call that never started, and each
   * started `cancel` call but bash, at once; a `finish` or `background` call
   * after it completes (a host command returns when its segment yields);
   * bash after its bounded grace, so a proven result can win.
   */
  settleOnInterrupt(): Promise<void> {
    return this.#lifecycle.settleInterruptionOnce(async () => {
      const mcpWrites: Array<Promise<void>> = [];
      this.#settleInterrupted(
        (call) =>
          (call.fate ?? 'cancel') === 'cancel' &&
          (call.toolName !== 'bash' || !call.started),
        mcpWrites,
      );
      await Promise.all(
        this.#lifecycle
          .openList()
          .flatMap((call) =>
            call.done !== undefined && (call.fate ?? 'cancel') !== 'cancel'
              ? [call.done]
              : [],
          ),
      );

      if (
        this.#lifecycle
          .openList()
          .some(
            (call) =>
              call.origin === undefined && (call.fate ?? 'cancel') === 'cancel',
          )
      ) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, BASH_SETTLEMENT_GRACE_MS);
        });
        this.#settleInterrupted(
          (call) => (call.fate ?? 'cancel') === 'cancel',
          mcpWrites,
        );
      }

      await Promise.all(mcpWrites);
      await this.#deps.state.deltaWrites;
    });
  }

  async #failProgressPersistence(): Promise<void> {
    const { input, attemptId, attemptSettlement, buildAssistantTelemetry } =
      this.#deps;

    await attemptSettlement.failRunProgressPersistence({
      userId: input.userId,
      runId: input.runId,
      attemptId,
      telemetry: buildAssistantTelemetry(null, 'error'),
    });
  }

  async #settleTerminalAfterAbort(
    status: 'cancelled' | 'expired' | 'failed',
    message: string,
  ): Promise<void> {
    const { state, input, attemptId, runSettlement, buildAssistantTelemetry } =
      this.#deps;

    // A Stop or expiry during the wait for a failed send's calls keeps the
    // cut and the notice, and names the cut in the terminal write (D6).
    // The cut performs no write, and `await deltaWrites` above already
    // covered the anchor read, so no new progress failure can appear here.
    const cut = await this.#deps.applyFailedSendCut();

    const assistantTelemetry = buildAssistantTelemetry(
      null,
      turnStatusForTerminalRun(status),
    );

    try {
      await runSettlement.settleTerminalRun({
        userId: input.userId,
        runId: input.runId,
        status,
        attemptId,
        telemetry: assistantTelemetry,
        assistantTurn: {
          chatId: input.chatId,
          inReplyTo: input.userMessage.id,
          parts: state.collector.parts(),
          telemetry: assistantTelemetry,
        },
        runPayload: { status, message },
        error: { message },
        superseded: cut?.superseded,
      });
    } catch {
      await this.#failProgressPersistence();
    }
  }

  async #settleAfterParentAbort(
    status: 'cancelled' | 'expired' | 'failed',
    message: string,
    hasBashCall: boolean,
  ): Promise<void> {
    const { state } = this.#deps;

    await this.settleOpenCalls(status, (toolName) => toolName !== 'bash');

    if (hasBashCall) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, BASH_SETTLEMENT_GRACE_MS);
      });
    }

    await this.settleOpenCalls(status);

    await state.deltaWrites;

    if (state.progressWriteFailed) {
      await this.#failProgressPersistence();

      return;
    }

    await this.#settleTerminalAfterAbort(status, message);
  }

  // Reserve termination settlement synchronously on the PARENT run signal.
  // Ordinary tools settle immediately. Bash stays open for the bounded grace
  // so a proven cancellation can persist its own result before the unknown
  // fallback. A per-call timeout aborts only runTool's derived signal and
  // never reaches this listener, so ordinary timeout completions are
  // unchanged.
  readonly #onParentAbort = (): void => {
    const { state, input } = this.#deps;

    if (this.#lifecycle.openCount === 0 || state.parentAbortSettlement) {
      return;
    }

    const status = classifyAbortedRun(input.abortSignal);

    // An expired run's terminal message names its abort REASON (a configured
    // budget or the execution ceiling) rather than "a tool was interrupted",
    // so it reads like every other expired settlement.
    const message =
      status === 'expired'
        ? expiredRunMessage(input.abortSignal)
        : toolTerminationMessage(status);

    const hasBashCall = this.#lifecycle
      .openList()
      .some(({ toolName }) => toolName === 'bash');

    state.trackParentAbortSettlement(
      this.#settleAfterParentAbort(status, message, hasBashCall),
    );
  };

  /** A model call starts: settle now if the Run already aborted, else on abort. */
  watchParentAbort(): void {
    const { input } = this.#deps;

    if (input.abortSignal?.aborted) {
      this.#onParentAbort();
    } else {
      input.abortSignal?.addEventListener('abort', this.#onParentAbort, {
        once: true,
      });
    }
  }

  unwatchParentAbort(): void {
    this.#deps.input.abortSignal?.removeEventListener(
      'abort',
      this.#onParentAbort,
    );
  }
}
