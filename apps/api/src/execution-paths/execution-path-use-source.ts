import { and, eq } from 'drizzle-orm';

import { chatJobs } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { ExecutionPathConflictError } from './execution-path-errors';
import { type BeginExecutionPathUseInput } from './execution-path-uses.repository';

/** Validates the owner-scoped record that authorizes a background-job use. */
export async function validateExecutionPathSource(
  db: Db,
  input: BeginExecutionPathUseInput,
): Promise<void> {
  if (input.source.kind === 'chat_creation') return;

  if (input.source.kind !== 'background_job') return;

  if (input.runId === null) throw new ExecutionPathConflictError();

  const [job] = await db
    .select({ id: chatJobs.id })
    .from(chatJobs)
    .where(
      and(
        eq(chatJobs.id, input.source.jobId),
        eq(chatJobs.ownerUserId, input.ownerUserId),
        eq(chatJobs.chatId, input.chatId),
        eq(chatJobs.runId, input.runId),
      ),
    )
    .limit(1);

  if (job === undefined) throw new ExecutionPathConflictError();
}
