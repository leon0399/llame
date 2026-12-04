import {
  REPLACE_TARGET_MISSING_MESSAGE,
  readResolvedFile,
  serializeNativeModelOutput,
  type NativeReadOptions,
} from '@workspace/native-file-tools';
import { NativeFilesRepository } from '../../runs/native-files-repository';
import { RunEventsRepository } from '../../runs/runs-repository';
import { type NativeCall } from '../../tools/locator-reader';
import {
  performMutation,
  serializeNativeMutation,
} from '../../tools/machine-files';
import { readAttributionReserve } from '../../tools/model-text';
import { type ToolContext, type ToolResult } from '../../tools/types';
import {
  knowledgeResultEnvelope,
  resolveKnowledgeLocator,
  type ResolvedKnowledgeTarget,
} from '../knowledge-locator';

type NativeMutationCall = Exclude<NativeCall, { operation: 'read' }>;

/** Replace asserts its target exists; create mode may create one. The flag is
 *  absent or false for every create, so only an explicit `true` replaces. */
function replacing(call: NativeCall): boolean {
  return call.operation === 'write' && call.input.replace === true;
}

export async function executeKnowledge(
  context: ToolContext,
  call: NativeCall,
  rest: string,
): Promise<ToolResult> {
  context.abortSignal?.throwIfAborted();

  // Reads reach the native miss handler for sibling suggestions; a create may
  // create a missing leaf or parent, while a replace asserts the leaf exists.
  // All still prove ancestor containment.
  const target = await resolveKnowledgeLocator(
    context,
    call.input.path,
    rest,
    call.operation !== 'edit' && !replacing(call),
  );

  if ('status' in target)
    return replacing(call) && target.type === 'not_found'
      ? { ...target, message: REPLACE_TARGET_MISSING_MESSAGE }
      : target;

  if (call.operation === 'read') return readKnowledge(context, target);
  // A `const` keeps the narrowing across the closure the queue runs later.
  const mutation = call;

  return serializeNativeMutation(() =>
    mutateKnowledge(context, mutation, target),
  );
}

async function readKnowledge(
  context: ToolContext,
  target: ResolvedKnowledgeTarget,
): Promise<ToolResult> {
  const escaped = await target.assertInsideSpace();

  if (escaped) return escaped;
  const envelope = knowledgeResultEnvelope(target);

  const options: NativeReadOptions = {
    displayPath: target.locator,
    reserveCodeUnits: readAttributionReserve(envelope),
    // A Knowledge result exposes no resolved host path, so a link entry
    // renders without its target.
    linkTargets: false,
    signal: context.abortSignal,
    media: context.media?.readMedia(target.locator, context.toolCallId),
  };

  const result = await readResolvedFile(
    target.hostPath,
    target.selector === undefined
      ? options
      : { ...options, selector: target.selector },
  );

  return result.status === 'success' ? { ...result, ...envelope } : result;
}

/**
 * A `kb://` mutation takes the same durable pre-effect fence as an absolute
 * path, minus the executor bind: the attempt records the locator, never the
 * resolved host path, so a queue retry on another worker replays the outcome
 * instead of failing on an executor it never needed.
 */
async function mutateKnowledge(
  context: ToolContext,
  call: NativeMutationCall,
  target: ResolvedKnowledgeTarget,
): Promise<ToolResult> {
  const { runId, toolCallId, userId } = context;

  if (!runId || !toolCallId) return knowledgeFenceUnavailableResult();

  if (target.selector !== undefined) return selectorOnMutationResult();

  const prior = await context.tenantDb.runAs(userId, (db) =>
    new NativeFilesRepository(db).begin({
      runId,
      userId,
      fence: { bound: false },
      deliverySequence: context.nativeDeliverySequence,
      attemptId: context.attemptId,
      toolCallId,
      operation: call.operation,
      path: target.locator,
    }),
  );

  if (prior) return prior;
  context.abortSignal?.throwIfAborted();
  const settled = await settleKnowledgeMutation(context, call, target);
  await context.tenantDb.runAs(userId, async (db) => {
    await new RunEventsRepository(db).append(runId, 'native.result', {
      toolCallId,
      // Persist what the model is given: recovery replays this event, and an
      // unattributed result would settle the turn differently from the first.
      result: settled,
    });
  });

  return settled;
}

/** Runs after the attempt is durably recorded, so a refused selector or a
 *  stale delivery leaves no directories behind. A replace never creates one:
 *  its target exists by precondition, and creating a missing parent would
 *  contradict the assertion that failed. */
async function settleKnowledgeMutation(
  context: ToolContext,
  call: NativeMutationCall,
  target: ResolvedKnowledgeTarget,
): Promise<ToolResult> {
  const blocked =
    call.operation === 'write' && !replacing(call)
      ? await target.createDirectories()
      : undefined;

  if (blocked) return blocked;
  const escaped = await target.assertInsideSpace();

  if (escaped) return escaped;
  const envelope = knowledgeResultEnvelope(target);

  const result = await performMutation(call, target.hostPath, {
    signal: context.abortSignal,
    displayPath: target.locator,
    // Edit and write still render as JSON here; the reads reserve text width.
    reserveCodeUnits: serializeNativeModelOutput(envelope).length,
  });

  return result.status === 'success' ? { ...result, ...envelope } : result;
}

function knowledgeFenceUnavailableResult(): ToolResult {
  return {
    status: 'error',
    type: 'executor_unavailable',
    message: 'A Knowledge mutation needs a trusted Run context.',
  };
}

/** The locator parsed and resolved; the selector is what does not apply. That
 *  is `invalid_selector`, the same type a `:raw` directory read returns —
 *  `invalid_path` means the locator string itself was malformed. */
function selectorOnMutationResult(): ToolResult {
  return {
    status: 'error',
    type: 'invalid_selector',
    message: 'A line selector cannot be used with edit or write.',
  };
}
