import { isRecord, type UnknownRecord } from '@workspace/runtime-safety';
import { safeParseArgs } from './schema-utils';
import { hasValidTrustedTimeout } from './turn-tool-catalog';
import { cancelledBeforeExecution } from './cancelled-before-execution';
import { type Tool, type ToolContext, type ToolResult } from './types';
import { admitCall } from './permissions';
import { permissionDeniedResult } from './permissions/messages';
import { executeAdmittedTool } from './runner/admitted-tool-execution';
import type { PermissionDecision } from '../db/schema';

export { unknownMcpExecution } from './runner/admitted-tool-execution';

type SubmittedToolArguments = UnknownRecord;

/** Structured refusal for a tool the model requested but is unavailable (D3/D6). */
export function refusalResult(toolName: string): ToolResult {
  return {
    status: 'error',
    type: 'not_available',
    message: `Tool "${toolName}" is not available.`,
  };
}

/** Structured error for a hallucinated/invalid tool call the SDK couldn't parse. */
export function invalidCallResult(toolName: string): ToolResult {
  return {
    status: 'error',
    type: 'invalid_input',
    message: `The call to "${toolName}" had invalid arguments.`,
  };
}

/**
 * Execute a tool end-to-end: absent-identity fail-closed (D4), input
 * validation against the tool's own schema (2.2), the timeout wrapper (D6),
 * failure-to-structured-error (never throws), and result truncation. Never
 * throws — always resolves to a `ToolResult` the run loop can persist/stream.
 */
export async function runTool(
  tool: Tool,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- validated by `admitToolCall`'s own `safeParseArgs(tool.inputSchema, args)` call, reached via the very first statement of this function's body.
  args: unknown,
  context: ToolContext | undefined,
  callTimeoutSeconds: number,
  /**
   * Fired after identity/schema checks and the permission decision, before any
   * executor dispatch. The run wrapper records the trusted decision durably and
   * only then emits `tool.started` for an allowed call. Direct callers that
   * omit it still cannot bypass the gate: the decision is evaluated here
   * regardless, and an absent trusted policy rejects.
   */
  onAdmitted?: (decision: PermissionDecision) => void | Promise<void>,
): Promise<ToolResult> {
  const admitted = admitToolCall(tool, args, context, callTimeoutSeconds);

  if ('result' in admitted) return admitted.result;
  const { context: validContext, args: validArgs, submittedArgs } = admitted;
  const admission = await admitCall(tool, submittedArgs, validContext);

  if (admission.kind === 'refused') return admission.result;

  if (admission.kind === 'no_policy') return permissionDeniedResult('no_allow');
  const { decision } = admission;

  if (onAdmitted !== undefined) await onAdmitted(decision);

  if (decision.decision === 'reject')
    return permissionDeniedResult(decision.reason);

  return executeAdmittedTool(
    tool,
    validArgs,
    admission.context,
    callTimeoutSeconds,
  );
}

type AdmittedArguments = {
  readonly args: UnknownRecord;
  readonly submittedArgs: SubmittedToolArguments;
};

function invalidToolArguments(tool: Tool): ToolResult {
  return {
    status: 'error',
    type: 'invalid_input',
    message: `Invalid arguments for tool "${tool.id}".`,
  };
}

function parseToolArguments(
  tool: Tool,
  args: SubmittedToolArguments,
): AdmittedArguments | ToolResult {
  const parsed = safeParseArgs(tool.inputSchema, args);

  if (!parsed.success || !isRecord(parsed.data)) {
    return invalidToolArguments(tool);
  }

  return { args: parsed.data, submittedArgs: args };
}

/**
 * The D4/D6 fail-closed guards (resolvable identity, not already cancelled,
 * a trusted timeout) plus schema validation (2.2), run before anything is
 * executed. Returns the narrowed context and validated args to proceed with,
 * or the `ToolResult` to return immediately.
 */
function admitToolCall(
  tool: Tool,
  // eslint-disable-next-line anti-slop/no-unknown-parameters -- validated via `safeParseArgs(tool.inputSchema, args)` a few statements down, after three unrelated guard checks (identity, abort, timeout) that must run first; genuinely validated, just not as this function's *first* statement, which the structural exemption doesn't cover.
  args: unknown,
  context: ToolContext | undefined,
  callTimeoutSeconds: number,
):
  | {
      context: ToolContext;
      args: UnknownRecord;
      submittedArgs: SubmittedToolArguments;
    }
  | { result: ToolResult } {
  if (!context?.userId) {
    // Defensive: the run loop always resolves an owner before offering
    // tools. A call with no resolvable identity must fail closed — no reads.
    return {
      result: {
        status: 'error',
        type: 'no_context',
        message: 'Tool execution requires a resolvable run owner.',
      },
    };
  }

  if (context.abortSignal?.aborted) {
    return { result: cancelledBeforeExecution(tool.id) };
  }

  if (!hasValidTrustedTimeout(tool.timeoutSeconds, callTimeoutSeconds)) {
    return { result: refusalResult(tool.id) };
  }

  if (!isRecord(args)) {
    return { result: invalidToolArguments(tool) };
  }

  const parsed = parseToolArguments(tool, args);

  if ('status' in parsed) return { result: parsed };

  return { context, ...parsed };
}
