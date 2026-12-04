import type { SdkRefusal } from '../../models/model-client';
import { invalidCallResult, refusalResult } from '../../tools/runner';
import { splitToolIntent } from '../../tools/tool-intent';
import type { AttemptState } from './attempt-state';
import type { ToolCallRecord, ToolsPort } from './model-call';

/**
 * The `onToolCall` of one model call: a validated call the model requested.
 * Every complete tool-call part ends the output a failed send keeps, before the
 * call's own part exists (D3).
 */
export function requestToolCall(
  state: AttemptState,
  deps: ToolsPort,
  call: ToolCallRecord,
): void {
  const { deferredWaitCalls, executeDeclaredTool, persistCutAnchor } = deps;

  persistCutAnchor();

  const deferredWaitDeclaration = deps.deferredWaitDeclaration();

  if (call.toolName !== 'wait' || deferredWaitDeclaration === undefined) return;

  state.markDeferredWaitStep();
  deferredWaitCalls.push(
    executeDeclaredTool(deferredWaitDeclaration, call).then(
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

/**
 * The `onUnavailableToolCall` of one model call: a call the model requested
 * that never passed the gate or schema check, recorded as a non-fatal tool
 * error (D3/D6).
 */
export function refuseToolCall(
  deps: ToolsPort,
  call: ToolCallRecord & {
    readonly reason: 'not_available' | 'invalid_input';
    readonly sdkRefusal: SdkRefusal;
  },
): void {
  const { toolName, input: callInput, reason, sdkRefusal } = call;

  const {
    persistCutAnchor,
    reserveToolRequest,
    emitToolRequested,
    recordToolCompleted,
  } = deps;

  // A refused call is a complete tool-call part of this send too,
  // so it ends the kept output the same way (D3).
  persistCutAnchor();

  const { intent } = splitToolIntent(toolName, callInput);

  const result =
    reason === 'not_available'
      ? refusalResult(toolName)
      : invalidCallResult(toolName);

  // No 'tool.started': the call never genuinely ran (a refusal
  // is distinguished downstream by requested+completed with no
  // started in between). No permission decision: an unavailable or
  // invalid call is not a permission rejection.
  reserveToolRequest(call, {
    sdkRefusal,
    intent,
  });
  emitToolRequested(call, undefined);
  recordToolCompleted(call, result);
}
