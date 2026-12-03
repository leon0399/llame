import type { ModelToolDeclaration, PermissionDecision } from '../../db/schema';
import type { SdkRefusal } from '../../models/model-client';
import { invalidCallResult, refusalResult } from '../../tools/runner';
import { splitToolIntent } from '../../tools/tool-intent';
import type { ToolResult } from '../../tools/types';
import type { AttemptState } from './attempt-state';

/** A tool call as the model requested it. */
export interface ToolCallRecord {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
}

/** What a model call's tool-call observations share with the attempt. */
export interface ToolCallDeps {
  readonly persistCutAnchor: () => void;
  readonly deferredWaitDeclaration: () => ModelToolDeclaration | undefined;
  readonly deferredWaitCalls: Array<Promise<PromiseSettledResult<void>>>;
  readonly executeDeclaredTool: (
    declaration: ModelToolDeclaration,
    call: ToolCallRecord,
  ) => Promise<ToolResult>;
  readonly reserveToolRequest: (
    call: ToolCallRecord,
    options: { sdkRefusal?: SdkRefusal; intent?: string },
  ) => void;
  readonly emitToolRequested: (
    call: ToolCallRecord,
    permission: PermissionDecision | undefined,
  ) => void;
  readonly recordToolCompleted: (
    call: ToolCallRecord,
    result: ToolResult,
  ) => void;
}

/**
 * The `onToolCall` of one model call: a validated call the model requested.
 * Every complete tool-call part ends the output a failed send keeps, before the
 * call's own part exists (D3).
 */
export function requestToolCall(
  state: AttemptState,
  deps: ToolCallDeps,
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
  deps: ToolCallDeps,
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
