import { and, eq, isNotNull, sql } from 'drizzle-orm';

import {
  chats,
  executionPathUses,
  runs,
  type ExecutionPathUse,
} from '../db/schema';
import { type Db } from '../db/tenant-db.service';

export class ExecutionPathRootUsesRepository {
  constructor(private readonly db: Db) {}

  async findActive(
    ownerUserId: string,
    runId: string,
  ): Promise<
    { readonly use: ExecutionPathUse; readonly chatId: string } | undefined
  > {
    const [located] = await this.db
      .select({ use: executionPathUses, chatId: runs.chatId })
      .from(executionPathUses)
      .innerJoin(runs, eq(executionPathUses.runId, runs.id))
      .where(
        and(
          eq(executionPathUses.ownerUserId, ownerUserId),
          eq(executionPathUses.runId, runId),
          eq(executionPathUses.kind, 'run_root'),
          eq(runs.userId, ownerUserId),
          sql`${executionPathUses.state} <> 'settled'`,
        ),
      )
      .limit(1);

    return located;
  }

  async listAdmitted(
    ownerUserId: string,
    runId: string,
  ): Promise<ReadonlyArray<string>> {
    const rows = await this.db
      .select({ id: executionPathUses.id })
      .from(executionPathUses)
      .where(
        and(
          eq(executionPathUses.ownerUserId, ownerUserId),
          eq(executionPathUses.runId, runId),
          eq(executionPathUses.kind, 'run_root'),
          eq(executionPathUses.state, 'admitted'),
        ),
      );

    return rows.map(({ id }) => id);
  }

  async hasBoundMachineRoot(
    ownerUserId: string,
    runId: string,
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(chats, eq(chats.id, runs.chatId))
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.userId, ownerUserId),
          eq(chats.ownerUserId, ownerUserId),
          isNotNull(chats.workspaceRoot),
          isNotNull(chats.workspaceExecutorId),
        ),
      )
      .limit(1);

    return row !== undefined;
  }
}
