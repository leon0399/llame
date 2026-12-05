import { type UnknownRecord } from '@workspace/runtime-safety';

import { NativeFilesRepository } from '../../runs/native-files-repository';
import { RunEventsRepository } from '../../runs/runs-repository';
import { capHeadResult } from '../../tools/artifacts';
import { type ToolContext } from '../../tools/types';
import {
  type McpCallOutcome,
  type McpToolExecutor,
} from '../client/mcp-server-client';

/** Records MCP dispatches before invocation for Run recovery. */
export async function executeMcpDispatch(
  context: ToolContext,
  args: UnknownRecord,
  toolId: string,
  execute: McpToolExecutor,
): Promise<McpCallOutcome> {
  const runId = context.runId;
  const toolCallId = context.toolCallId ?? toolId;

  if (runId !== undefined) {
    context.abortSignal?.throwIfAborted();

    const prior = await context.tenantDb.runAs(context.userId, (db) =>
      new NativeFilesRepository(db).begin({
        runId,
        userId: context.userId,
        fence: { bound: false },
        deliverySequence: context.nativeDeliverySequence,
        attemptId: context.attemptId,
        toolCallId,
        operation: 'mcp',
        path: toolId,
      }),
    );

    if (prior !== undefined) {
      return { disposition: 'none', result: prior };
    }

    context.onMcpDispatchRecorded?.();
    context.abortSignal?.throwIfAborted();
  }

  const outcome = await execute(args, {
    toolCallId,
    messages: [],
    abortSignal: context.abortSignal,
  });

  const observed = {
    ...outcome,
    result: await capHeadResult(context, toolId, outcome.result),
  };

  if (runId === undefined) return observed;

  return persistMcpResult(context, runId, toolCallId, observed);
}

async function persistMcpResult(
  context: ToolContext,
  runId: string,
  toolCallId: string,
  outcome: McpCallOutcome,
): Promise<McpCallOutcome> {
  try {
    await context.tenantDb.runAs(context.userId, (db) =>
      new RunEventsRepository(db).append(runId, 'native.result', {
        toolCallId,
        result: outcome.result,
      }),
    );

    return outcome;
  } catch {
    return {
      disposition: outcome.disposition,
      result: {
        status: 'error',
        type: 'outcome_unknown',
        message:
          'The MCP operation may have executed; inspect the current state before retrying. It will not be repeated automatically.',
      },
    };
  }
}
