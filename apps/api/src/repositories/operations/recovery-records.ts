import { and, eq } from 'drizzle-orm';

import {
  chats,
  checkoutRemovalOperations,
  checkouts,
  executionPathUses,
  runs,
  type ChatJob,
  type ChatCreationAttempt,
  type CheckoutRemovalOperation,
  type ExecutionPathUse,
} from '../../db/schema';
import { TenantDbService } from '../../db/tenant-db.service';
import { ChatCreationRecordRepository } from '../../chats/chat-creation-record.repository';
import { ChatsRepository } from '../../chats/chats-repository';
import { ChatJobsRepository } from '../../jobs/chat-jobs.repository';
import { RunsRepository } from '../../runs/runs-repository';
import { RepositoriesRepository } from '../repositories.repository';

export type RemovalRecord = {
  readonly operation: CheckoutRemovalOperation;
  readonly checkout?: typeof checkouts.$inferSelect;
  readonly parent?: typeof checkouts.$inferSelect;
};

export type RunUseRecord = {
  readonly use: ExecutionPathUse & {
    readonly kind: Exclude<ExecutionPathUse['kind'], 'chat_creation'>;
    readonly runId: string;
    readonly chatId: null;
  };
  readonly run: typeof runs.$inferSelect;
  readonly jobs: ReadonlyArray<ChatJob>;
};

export type ChatCreationUseRecord = {
  readonly use: ExecutionPathUse & {
    readonly kind: 'chat_creation';
    readonly runId: null;
    readonly chatId: string;
  };
  readonly chat: typeof chats.$inferSelect;
  readonly attempts: ReadonlyArray<ChatCreationAttempt>;
};

export type UseRecord = RunUseRecord | ChatCreationUseRecord;

function isChatCreationUse(
  use: ExecutionPathUse,
): use is ChatCreationUseRecord['use'] {
  return (
    use.kind === 'chat_creation' &&
    use.runId === null &&
    typeof use.chatId === 'string'
  );
}

function isRunUse(use: ExecutionPathUse): use is RunUseRecord['use'] {
  return (
    use.kind !== 'chat_creation' &&
    typeof use.runId === 'string' &&
    use.chatId === null
  );
}

export function isChatCreationUseRecord(
  record: UseRecord,
): record is ChatCreationUseRecord {
  return record.use.kind === 'chat_creation';
}

export function readRemoval(
  tenantDb: TenantDbService,
  owner: string,
  operationId: string,
): Promise<RemovalRecord | undefined> {
  return tenantDb.runAs(owner, async (tx) => {
    const [operation] = await tx
      .select()
      .from(checkoutRemovalOperations)
      .where(
        and(
          eq(checkoutRemovalOperations.id, operationId),
          eq(checkoutRemovalOperations.ownerUserId, owner),
        ),
      )
      .limit(1);

    if (operation === undefined) return undefined;

    if (operation.checkoutId === null) return { operation };

    const repository = new RepositoriesRepository(tx);

    const checkout = await repository.findCheckout(owner, operation.checkoutId);

    const parent =
      checkout?.parentCheckoutId === null || checkout === undefined
        ? undefined
        : await repository.findCheckout(owner, checkout.parentCheckoutId);

    return { operation, checkout, parent };
  });
}

export function readUse(
  tenantDb: TenantDbService,
  owner: string,
  useId: string,
): Promise<UseRecord | undefined> {
  return tenantDb.runAs(owner, async (tx) => {
    const [use] = await tx
      .select()
      .from(executionPathUses)
      .where(
        and(
          eq(executionPathUses.id, useId),
          eq(executionPathUses.ownerUserId, owner),
        ),
      )
      .limit(1);

    if (use === undefined) return undefined;

    if (isChatCreationUse(use)) {
      const chat = await new ChatsRepository(tx).findById(use.chatId, owner);

      if (chat === undefined) return undefined;

      const attempts = await new ChatCreationRecordRepository(tx).findAttempts(
        owner,
        use.chatId,
      );

      return { use, chat, attempts };
    }

    if (!isRunUse(use)) return undefined;

    const run = await new RunsRepository(tx).findById(use.runId, owner);

    if (run === undefined) return undefined;

    const jobs = (
      await new ChatJobsRepository(tx).listBindingsByChat(run.chatId, owner)
    ).filter((job) => job.executionPathUseId === use.id);

    return { use, run, jobs };
  });
}
