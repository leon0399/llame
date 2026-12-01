import { and, eq, sql } from 'drizzle-orm';

import { checkoutRemovalOperations, type Checkout } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import {
  isMachineLocator,
  parseMachineLocator,
} from '../machines/machine-locator';
import { lockCheckoutForRemoval } from '../repositories/checkout-removal-fence';
import { tryExecutionPathLock } from './execution-path-lock';

const conflict = () => new Error('Worktree removal protection conflict');

function checkoutPath(checkout: Checkout): string {
  if (!isMachineLocator(checkout.path)) return checkout.path;
  const parsed = parseMachineLocator(checkout.path);

  if (
    parsed.kind !== 'path' ||
    parsed.name !== checkout.executorId ||
    parsed.selector !== undefined
  )
    throw conflict();

  return parsed.path;
}

type RemovalSeal = {
  id: string;
  ownerUserId: string;
  machineInstanceId: string;
  daemonEpoch: string;
  evidenceId: string;
};

export class RemovalOperationsRepository {
  constructor(private readonly tx: Db) {}

  async reserve(input: {
    id: string;
    ownerUserId: string;
    checkoutId: string;
    machineName: string;
    machineInstanceId: string;
    canonicalPath: string;
    force: boolean;
  }): Promise<void> {
    const checkout = await lockCheckoutForRemoval(
      this.tx,
      input.ownerUserId,
      input.checkoutId,
    );

    if (
      !checkout ||
      checkout.kind !== 'worktree' ||
      checkout.executorId !== input.machineName ||
      checkoutPath(checkout) !== input.canonicalPath
    )
      throw conflict();

    if (!(await tryExecutionPathLock(this.tx, input.machineInstanceId)))
      throw conflict();

    const [existing] = await this.tx
      .select({ id: checkoutRemovalOperations.id })
      .from(checkoutRemovalOperations)
      .where(
        and(
          eq(checkoutRemovalOperations.ownerUserId, input.ownerUserId),
          eq(checkoutRemovalOperations.checkoutId, input.checkoutId),
          sql`${checkoutRemovalOperations.state} not in ('succeeded', 'failed')`,
        ),
      )
      .limit(1);

    if (existing) throw conflict();
    await this.tx.insert(checkoutRemovalOperations).values(input);
    await this.refuseConflict(input.id);
  }

  private async lockPending(input: RemovalSeal) {
    const owned = and(
      eq(checkoutRemovalOperations.id, input.id),
      eq(checkoutRemovalOperations.ownerUserId, input.ownerUserId),
    );

    const [operation] = await this.tx
      .select()
      .from(checkoutRemovalOperations)
      .where(owned);

    if (
      !operation ||
      operation.state !== 'pending' ||
      operation.machineInstanceId !== input.machineInstanceId ||
      !operation.checkoutId
    )
      throw conflict();

    if (
      !(await lockCheckoutForRemoval(
        this.tx,
        input.ownerUserId,
        operation.checkoutId,
      ))
    )
      throw conflict();

    if (!(await tryExecutionPathLock(this.tx, input.machineInstanceId)))
      throw conflict();

    return owned;
  }

  async seal(input: RemovalSeal): Promise<void> {
    const owned = await this.lockPending(input);

    const updated = await this.tx
      .update(checkoutRemovalOperations)
      .set({
        state: 'sealed',
        daemonEpoch: input.daemonEpoch,
        evidenceId: input.evidenceId,
      })
      .where(and(owned, eq(checkoutRemovalOperations.state, 'pending')))
      .returning({ id: checkoutRemovalOperations.id });

    if (updated.length !== 1) throw conflict();
    await this.refuseConflict(input.id);
  }

  private async refuseConflict(id: string): Promise<void> {
    const rows = await this.tx.execute<{ conflict: boolean }>(
      sql`select public.llame_execution_path_conflict('removal', ${id}::uuid) as conflict`,
    );

    if ([...rows][0]?.conflict !== false) throw conflict();
  }

  async recordOutcome(input: {
    id: string;
    ownerUserId: string;
    machineInstanceId: string;
    state: 'unknown' | 'incomplete' | 'succeeded' | 'failed';
  }): Promise<void> {
    const active = and(
      eq(checkoutRemovalOperations.id, input.id),
      eq(checkoutRemovalOperations.ownerUserId, input.ownerUserId),
      eq(checkoutRemovalOperations.machineInstanceId, input.machineInstanceId),
      sql`${checkoutRemovalOperations.state} not in ('succeeded', 'failed')`,
    );

    const [operation] = await this.tx
      .select()
      .from(checkoutRemovalOperations)
      .where(active);

    if (!operation?.checkoutId) throw conflict();

    if (
      !(await lockCheckoutForRemoval(
        this.tx,
        input.ownerUserId,
        operation.checkoutId,
      ))
    )
      throw conflict();

    if (!(await tryExecutionPathLock(this.tx, input.machineInstanceId)))
      throw conflict();
    const terminal = input.state === 'succeeded' || input.state === 'failed';

    const changed = await this.tx
      .update(checkoutRemovalOperations)
      .set({ state: input.state, completedAt: terminal ? new Date() : null })
      .where(active)
      .returning({ id: checkoutRemovalOperations.id });

    if (changed.length !== 1) throw conflict();
  }
}
