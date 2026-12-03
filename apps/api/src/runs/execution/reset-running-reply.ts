import { RunningReplyRepository } from '../../chats/running-reply-repository';
import { type Db } from '../../db/tenant-db.service';
import { type PermissionMode } from '../../db/schema/permission-mode';
import { runningReplyUsage } from '../run-reply-finalizer';
import type { ExecuteRunInput } from '../run-execution.service';

/**
 * The dispatch found the reply already completed: a salvaged answer stored it
 * while the Run stayed live. The dispatch transaction rolls back on it.
 */
export class ReplyAlreadyCompletedError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} already has a completed reply.`);
    this.name = 'ReplyAlreadyCompletedError';
  }
}

/**
 * Creates or resets the reply as this attempt's `running` usage. A dispatch
 * and a boundary delivery both need it: whichever write reaches the reply
 * first owns it, and the delivered segment's dispatch owns the next one.
 */
export async function resetRunningReply(
  tx: Db,
  input: {
    run: Pick<
      ExecuteRunInput,
      'runId' | 'chatId' | 'userId' | 'followUpAction' | 'userMessage'
    >;
    attemptId: string;
    modelId: string;
    effort: string | undefined;
    permissionMode: PermissionMode;
  },
): Promise<void> {
  const reply = await new RunningReplyRepository(tx).upsertRunningReply({
    chatId: input.run.chatId,
    inReplyTo: input.run.userMessage.id,
    usage: runningReplyUsage({
      runId: input.run.runId,
      attemptId: input.attemptId,
      modelId: input.modelId,
      effort: input.effort,
      permissionMode: input.permissionMode,
    }),
    followUpAction: input.run.followUpAction ?? null,
  });

  if (!reply) throw new ReplyAlreadyCompletedError(input.run.runId);
}
