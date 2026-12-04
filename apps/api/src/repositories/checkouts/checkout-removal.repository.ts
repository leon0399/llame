import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';

import {
  chats,
  chatJobs,
  checkouts,
  runs,
  worktreeLeases,
  type Checkout,
} from '../../db/schema';
import { type Db } from '../../db/tenant-db.service';
import { nonTerminalRun } from '../../runs/run-status';

/** Existing lifecycle rows and locks used during one owner removal transaction. */
export class CheckoutRemovalRepository {
  constructor(private readonly db: Db) {}

  async lockCheckout(
    ownerUserId: string,
    checkoutId: string,
  ): Promise<Checkout | undefined> {
    const [checkout] = await this.db
      .select()
      .from(checkouts)
      .where(
        and(
          eq(checkouts.ownerUserId, ownerUserId),
          eq(checkouts.id, checkoutId),
        ),
      )
      .for('update');

    return checkout;
  }

  async parentPath(
    ownerUserId: string,
    checkout: Checkout,
  ): Promise<string | undefined> {
    if (checkout.parentCheckoutId === null) return undefined;

    const [parent] = await this.db
      .select({ path: checkouts.path })
      .from(checkouts)
      .where(
        and(
          eq(checkouts.ownerUserId, ownerUserId),
          eq(checkouts.id, checkout.parentCheckoutId),
          eq(checkouts.repositoryId, checkout.repositoryId),
          eq(checkouts.kind, 'main'),
          eq(checkouts.executorId, checkout.executorId),
        ),
      );

    return parent?.path;
  }

  /** Hold the existing Chat admission fence through removal, including its lease Chat. */
  async lockCheckoutChats(
    ownerUserId: string,
    checkout: Checkout,
  ): Promise<Array<string>> {
    const leaseChats = this.db
      .select({ chatId: worktreeLeases.chatId })
      .from(worktreeLeases)
      .where(
        and(
          eq(worktreeLeases.ownerUserId, ownerUserId),
          eq(worktreeLeases.checkoutId, checkout.id),
        ),
      );

    const rows = await this.db
      .select({ id: chats.id })
      .from(chats)
      .where(
        and(
          eq(chats.ownerUserId, ownerUserId),
          or(
            eq(chats.workspaceRoot, checkout.path),
            sql`starts_with(${chats.workspaceRoot}, ${checkout.path + '/'})`,
            sql`starts_with(${checkout.path}, rtrim(${chats.workspaceRoot}, '/') || '/')`,
            inArray(chats.id, leaseChats),
          ),
        ),
      )
      .orderBy(asc(chats.id))
      .for('update');

    return rows.map((row) => row.id);
  }

  async hasActiveCheckoutWork(
    ownerUserId: string,
    chatIds: ReadonlyArray<string>,
  ): Promise<boolean> {
    if (chatIds.length === 0) return false;

    const [activeRuns, activeJobs] = await Promise.all([
      this.db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.userId, ownerUserId),
            inArray(runs.chatId, [...chatIds]),
            nonTerminalRun(),
          ),
        )
        .limit(1),
      this.db
        .select({ id: chatJobs.id })
        .from(chatJobs)
        .where(
          and(
            eq(chatJobs.ownerUserId, ownerUserId),
            inArray(chatJobs.chatId, [...chatIds]),
            eq(chatJobs.state, 'running'),
          ),
        )
        .limit(1),
    ]);

    return activeRuns.length > 0 || activeJobs.length > 0;
  }
}
