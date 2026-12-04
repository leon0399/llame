import type { LanguageModelUsage } from 'ai';
import {
  aggregateTurnTelemetry,
  type TurnTelemetry,
} from '../../chats/turn-telemetry';
import type { PermissionMode } from '../../db/schema/permission-mode';
import type { ExecuteRunInput } from '../run-execution.service';
import type { AssistantTurnTelemetry } from '../run-reply-finalizer';
import type { AttemptState } from './attempt-state';

export interface AttemptTelemetryDeps {
  readonly state: AttemptState;
  readonly input: ExecuteRunInput;
  readonly attemptId: string;
  readonly effort: string | undefined;
  readonly permissionMode: PermissionMode;
}

/**
 * What one attempt measures about its model requests: the usage receipt of each
 * provider request, the stream's first-delta and chunk counts, and the
 * telemetry every terminal writer stamps on the reply. One instance per
 * attempt, created when the stream clock starts.
 */
export class AttemptTelemetry {
  readonly requestUsageReceipts: Array<LanguageModelUsage> = [];
  readonly #streamStartedAt = Date.now();
  readonly #deps: AttemptTelemetryDeps;

  constructor(deps: AttemptTelemetryDeps) {
    this.#deps = deps;
  }

  // Stream performance for the turn (#155): the first streamed output delta's
  // offset, how many arrived, and the generation time the throughput divides
  // by. The first two are stamped from the SAME baseline `streamStartedAt`
  // that `latencyMs` is measured from, so the usage card's Total and First
  // token rows are comparable. A delta counts (and stamps the first) only
  // when it carries text: an empty reasoning delivery is a part boundary
  // whose text the provider withheld, not streamed output. `generationMs` is
  // the model client's own sum over the attempt's provider requests — each
  // one's window from its first delta, or from the request itself when it
  // streamed none, to that request's finish — so the rate measures
  // generation, not the wall clock a step spent waiting on its tools.
  readonly noteOutputDelta = (text: string): void => {
    this.#deps.state.noteOutputDelta(text, this.#streamStartedAt);
  };

  readonly buildAssistantTelemetry = (
    finishReason: TurnTelemetry['finishReason'],
    status: TurnTelemetry['status'],
    stepCount?: number,
  ): AssistantTurnTelemetry => {
    const { state, input, attemptId, effort, permissionMode } = this.#deps;
    const { client } = input;

    const telemetry = aggregateTurnTelemetry({
      receipts: this.requestUsageReceipts,
      finishReason,
      status,
      modelId: client.model,
      effort,
      permissionMode,
      latencyMs: Date.now() - this.#streamStartedAt,
      firstTokenMs: state.firstOutputDeltaMs,
      chunkCount: state.outputDeltaCount,
      generationMs: state.generationMs,
      price: client.pricing,
      billing: client.billing,
      stepCount,
    });

    if (state.discardedSend) {
      telemetry.complete = false;
      delete telemetry.tokensPerSecond;
    }

    return { ...telemetry, runId: input.runId, attemptId };
  };
}
