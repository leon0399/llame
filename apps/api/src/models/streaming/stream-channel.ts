import type { LanguageModelV3 } from '@ai-sdk/provider';
import { type streamText, type ToolSet } from 'ai';

import {
  captureRequestFailure,
  promiseFailureOverrides,
} from '../provider-failure/provider-failure-middleware';
import type {
  ModelFailureSanitizer,
  ModelStreamInput,
  ModelStreamResult,
} from '../model-client';
import { consumeStreamParts } from './stream-parts';
import {
  gateToolExecution,
  refuseUnavailableToolCalls,
  type ToolCallGate,
} from './tool-call-gate';
import { wrapStreamTextResult } from '../stream-text-result-proxy';
import { toolLoopStopWhen } from '../step-composer';

/** Tracks abort completion after stream terminal callbacks settle. */
export interface AbortSettlement {
  onAbort: () => void;
  /** Resolves after the terminal callbacks and all deferred side effects settle. */
  wait: () => Promise<void>;
}

type TerminalCallbackOptions = Pick<
  Parameters<typeof streamText>[0],
  'onError' | 'onFinish'
>;

export interface DeferredTerminals {
  /** Serializes asynchronous terminal callbacks behind stream consumption. */
  defer: (task: () => void | PromiseLike<void>) => void;
  /** Records the stream-consumption promise used to release deferred callbacks. */
  bind: (consumption: Promise<void>) => void;
  /** Waits for all callbacks queued before stream consumption completes. */
  wait: () => Promise<void>;
}

// Strict provider schemas reject constructs in Stead's generated tool schemas.
function disableStrictToolSchemas(tools: ToolSet): ToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => [
      name,
      definition.type === 'provider'
        ? definition
        : { ...definition, strict: false },
    ]),
  );
}

export function applyToolCallingOptions(
  streamOptions: Parameters<typeof streamText>[0],
  input: ModelStreamInput,
  gate: ToolCallGate,
): void {
  if (!input.tools) return;

  streamOptions.tools = gateToolExecution(
    disableStrictToolSchemas(input.tools),
    gate,
  );
  input.onToolSet?.(streamOptions.tools);

  if (input.toolChoice !== undefined) {
    streamOptions.toolChoice = input.toolChoice;
  }

  // Do not retain full provider request bodies in SDK telemetry (D1).
  streamOptions.experimental_include = { requestBody: false };
  streamOptions.stopWhen = toolLoopStopWhen(input);
  streamOptions.experimental_repairToolCall = refuseUnavailableToolCalls(
    input.onUnavailableToolCall,
    gate,
  );
}

function createDeferredTerminals(): DeferredTerminals {
  let gate = Promise.resolve();
  let chain = Promise.resolve();
  let failure: { error: unknown } | undefined;

  const drain = async (): Promise<void> => {
    await gate;
    await chain;
  };

  return {
    defer: (task) => {
      chain = chain.then(async () => {
        await gate;

        try {
          await task();
        } catch (error) {
          failure ??= { error };
        }
      });
    },
    bind: (consumption) => {
      gate = consumption;
    },
    wait: async () => {
      await drain();

      if (failure !== undefined) throw failure.error;
    },
  };
}

export function hasStreamChannel(input: ModelStreamInput): boolean {
  return (
    input.onTextDelta !== undefined ||
    input.onReasoningDelta !== undefined ||
    input.onToolCallMetadata !== undefined ||
    input.onToolCall !== undefined
  );
}

export function deferTerminalCallbacks(
  streamOptions: TerminalCallbackOptions,
): DeferredTerminals {
  const terminals = createDeferredTerminals();
  const onFinish = streamOptions.onFinish;

  if (onFinish !== undefined) {
    streamOptions.onFinish = (event) => {
      terminals.defer(() => onFinish(event));
    };
  }

  const onError = streamOptions.onError;

  if (onError !== undefined) {
    streamOptions.onError = (event) => {
      terminals.defer(() => onError(event));
    };
  }

  return terminals;
}

export function bindStreamChannel(
  terminals: DeferredTerminals,
  result: Pick<ModelStreamResult, 'fullStream'>,
  input: ModelStreamInput,
  gate: ToolCallGate,
): void {
  if (!hasStreamChannel(input)) return;

  gate.attach();
  terminals.bind(consumeStreamParts(result.fullStream, input, gate));
}

export function trackAbortSettlement(
  input: ModelStreamInput,
  terminals: DeferredTerminals = createDeferredTerminals(),
): AbortSettlement {
  let settlement = Promise.resolve();
  let settlementError: { error: unknown } | undefined;

  return {
    onAbort: () => {
      terminals.defer(() =>
        input.onError?.({
          error:
            input.abortSignal?.reason ??
            new DOMException('Aborted', 'AbortError'),
        }),
      );
      settlement = terminals.wait().catch((error: unknown) => {
        settlementError = { error };
      });
    },
    wait: async () => {
      await settlement;

      if (settlementError) throw settlementError.error;
    },
  };
}

async function throwAfterTerminalCompletion(
  terminals: DeferredTerminals,
  error: unknown,
  sanitizeError?: ModelFailureSanitizer,
): Promise<never> {
  await terminals.wait();

  throw sanitizeError?.(error) ?? error;
}

async function awaitTextAfterSettlement(
  text: PromiseLike<string>,
  settlement: AbortSettlement,
  terminals: DeferredTerminals,
  sanitizeError?: ModelFailureSanitizer,
): Promise<string> {
  let value: string;

  try {
    value = await text;
    await settlement.wait();
  } catch (error) {
    try {
      await settlement.wait();
    } catch (settlementError) {
      await terminals.wait();
      throw settlementError;
    }

    return throwAfterTerminalCompletion(terminals, error, sanitizeError);
  }

  await terminals.wait();

  return value;
}

/**
 * Await settlement only after the SDK has consumed the stream. Waiting before
 * consumption deadlocks: settlement depends on terminal callbacks that run
 * while the stream is being consumed (D18).
 */
export function awaitSettlementAfter(
  result: ModelStreamResult,
  settlement: AbortSettlement,
  sanitizeError?: ModelFailureSanitizer,
  terminals: DeferredTerminals = createDeferredTerminals(),
): ModelStreamResult {
  return wrapStreamTextResult(result, {
    ...promiseFailureOverrides(sanitizeError),
    consumeStream: (target) => ({
      value: async (...args: Parameters<typeof target.consumeStream>) => {
        try {
          await target.consumeStream(...args);
        } catch (error) {
          await settlement.wait();
          await throwAfterTerminalCompletion(terminals, error, sanitizeError);
        }

        await settlement.wait();
        await terminals.wait();
      },
    }),
    text: (target) => ({
      value: awaitTextAfterSettlement(
        target.text,
        settlement,
        terminals,
        sanitizeError,
      ),
    }),
  });
}

type StreamOptions = Parameters<typeof streamText>[0];

export function runStreamChannel(run: {
  streamOptions: StreamOptions & { model: LanguageModelV3 };
  input: ModelStreamInput;
  gate: ToolCallGate;
  runStreamText: (options: StreamOptions) => ModelStreamResult;
  sanitizeError?: ModelFailureSanitizer;
}): ModelStreamResult {
  const { streamOptions, input, gate, runStreamText, sanitizeError } = run;
  const terminals = deferTerminalCallbacks(streamOptions);

  const requestSanitizer = captureRequestFailure(
    streamOptions,
    sanitizeError,
    input.onSendFailed,
  );

  const settlement = trackAbortSettlement(input, terminals);
  streamOptions.onAbort = settlement.onAbort;
  const result = runStreamText(streamOptions);
  bindStreamChannel(terminals, result, input, gate);

  return awaitSettlementAfter(result, settlement, requestSanitizer, terminals);
}
