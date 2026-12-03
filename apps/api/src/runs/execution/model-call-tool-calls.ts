import type { SdkRefusal } from '../../models/model-client';
import { invalidCallResult, refusalResult } from '../../tools/runner';
import { splitToolIntent } from '../../tools/tool-intent';
import type { ToolCallRecord, ToolsPort } from './model-call';

/**
 * The `onToolCall` of one model call: a validated call the model requested.
 * Every complete tool-call part ends the output a failed send keeps, before the
 * call's own part exists (D3).
 */
export function requestToolCall(deps: ToolsPort, call: ToolCallRecord): void {
  deps.persistCutAnchor();
  deps.startDeferredWait(call);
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

  // A refused call is a complete tool-call part of this send too,
  // so it ends the kept output the same way (D3).
  deps.persistCutAnchor();

  const { intent } = splitToolIntent(toolName, callInput);

  const result =
    reason === 'not_available'
      ? refusalResult(toolName)
      : invalidCallResult(toolName);

  deps.recordRefusedCall(call, result, { sdkRefusal, intent });
}
