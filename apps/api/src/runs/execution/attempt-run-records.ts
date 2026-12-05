import type { Logger } from '@nestjs/common';
import { RunningReplyRepository } from '../../chats/running-reply-repository';
import type { MessagePart } from '../../chats/context-builder';
import type { TenantRunner } from '../../db/tenant-db.service';
import type { ToolResult } from '../../tools/types';
import type { ExecuteRunInput } from '../run-execution.service';
import { RunEventsRepository, RunsRepository } from '../runs-repository';
import type { SupersededModelOutput } from '../stream-bridge/superseded-output';
import { RunNotRunnableError } from './run-not-runnable.error';

/**
 * Records the `native.result` of an MCP call that an interrupt stopped after
 * its dispatch, so a later retry of the call finds a result, not a bare
 * attempt. A failed write leaves the attempt, which a retry reads as unknown.
 */
export async function recordInterruptedMcpResult(
  services: {
    readonly tenantDb: TenantRunner;
    readonly logger: Pick<Logger, 'warn'>;
  },
  input: ExecuteRunInput,
  toolCallId: string,
  result: ToolResult,
): Promise<void> {
  try {
    await services.tenantDb.runAs(input.userId, (tx) =>
      new RunEventsRepository(tx).append(input.runId, 'native.result', {
        toolCallId,
        result,
      }),
    );
  } catch (error) {
    services.logger.warn(
      `Could not record the result of interrupted MCP call ${toolCallId}: ${error instanceof Error ? error.message : 'unknown'}`,
    );
  }
}

/**
 * Writes an in-Run item onto the running reply with the collector's part
 * snapshot, in one transaction fenced by the attempt, before the request
 * that first carries it (design D3). A lost fence or a reply no longer
 * running under this attempt fails the step. The `superseded` cut of a
 * failed send rides the same transaction, so a reply never stores one
 * without the other (continue-after-broken-send D4/D6).
 */
export async function storeInRunSnapshot(
  tenantDb: TenantRunner,
  attempt: { readonly input: ExecuteRunInput; readonly attemptId: string },
  parts: Array<MessagePart>,
  superseded?: SupersededModelOutput,
): Promise<void> {
  const { input, attemptId } = attempt;

  await tenantDb.runAs(input.userId, async (tx) => {
    const fenced = await new RunsRepository(tx).updateForAttempt(
      input.runId,
      input.userId,
      attemptId,
      { activeAttemptId: attemptId },
    );

    const stored =
      fenced !== undefined &&
      (await new RunningReplyRepository(tx).updateRunningReplyParts({
        chatId: input.chatId,
        inReplyTo: input.userMessage.id,
        attemptId,
        parts,
      }));

    if (!stored) throw new RunNotRunnableError(input.runId);

    if (superseded !== undefined) {
      await new RunEventsRepository(tx).append(
        input.runId,
        'model.superseded',
        superseded,
      );
    }
  });
}
