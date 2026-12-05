import { runTool } from '../../tools/runner';
import { previewCall } from '../../tools/permissions';
import { systemReadTool } from '../../tools/registry';
import type { ToolContext, ToolResult } from '../../tools/types';
import type { TurnInstructions } from '../run-execution.service';
import { ORIGIN_INSTRUCTIONS } from '../run-events/tool-activity-origin';
import type { ToolLifecycle } from './tool-lifecycle';

export interface AttemptInstructionReadsDeps {
  readonly tools: Pick<
    ToolLifecycle,
    'reserveRequest' | 'admit' | 'recordCompleted' | 'recordDerivedDecision'
  >;
  readonly toolContext: ToolContext;
  readonly turnInstructions: Pick<TurnInstructions, 'nextToolCallId'>;
  readonly callTimeoutSeconds: number;
}

/**
 * The reads the in-Run instruction and git producers make. Instruction reads
 * go through the same closure as the model's own calls: reserved before
 * admission, settled through `recordCompleted`, and carrying the
 * `instructions` origin so abort and finish settlement close them and the
 * assistant transcript never gains a fabricated tool part. The attempt-scoped
 * allocator is shared with the accepted-turn load, so the two never collide in
 * the event log.
 */
export class AttemptInstructionReads {
  readonly #deps: AttemptInstructionReadsDeps;

  constructor(deps: AttemptInstructionReadsDeps) {
    this.#deps = deps;
  }

  readonly readPage = async (
    selectorPath: string,
    canonicalPath?: string,
  ): Promise<ToolResult> => {
    const { tools, toolContext, turnInstructions, callTimeoutSeconds } =
      this.#deps;

    const toolCallId = turnInstructions.nextToolCallId();
    const toolInput = { path: selectorPath };
    const call = { toolCallId, toolName: 'read', input: toolInput };
    tools.reserveRequest(call, { origin: ORIGIN_INSTRUCTIONS });

    const result = await runTool(
      systemReadTool(),
      toolInput,
      {
        ...toolContext,
        toolCallId,
        canonicalReadPath: canonicalPath,
        onDerivedDecision: (decision) =>
          tools.recordDerivedDecision(toolCallId, decision),
      },
      callTimeoutSeconds,
      (decision) =>
        tools.admit(
          call,
          decision,
          systemReadTool().classification,
          ORIGIN_INSTRUCTIONS,
        ),
    );

    tools.recordCompleted(call, result);

    return result;
  };

  readonly admitsRead = (path: string): boolean =>
    previewCall(systemReadTool(), { path }, this.#deps.toolContext);
}
