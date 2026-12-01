import { and, eq, inArray, notInArray } from 'drizzle-orm';

import { checkoutRemovalOperations, checkouts } from '../db/schema';
import { type Db } from '../db/tenant-db.service';

/** Reservation creation and unregister must hold this same row fence. */
export async function lockCheckoutForRemoval(
  tx: Db,
  ownerUserId: string,
  checkoutId: string,
) {
  const [checkout] = await tx
    .select()
    .from(checkouts)
    .where(
      and(eq(checkouts.ownerUserId, ownerUserId), eq(checkouts.id, checkoutId)),
    )
    .for('update');

  return checkout;
}

/** Metadata-only; the caller deletes the checkout in this same transaction. */
export async function prepareCheckoutUnregister(
  tx: Db,
  ownerUserId: string,
  checkoutId: string,
): Promise<'ready' | 'not_found' | 'protected'> {
  if (!(await lockCheckoutForRemoval(tx, ownerUserId, checkoutId)))
    return 'not_found';

  const owned = and(
    eq(checkoutRemovalOperations.ownerUserId, ownerUserId),
    eq(checkoutRemovalOperations.checkoutId, checkoutId),
  );

  const terminal = ['succeeded', 'failed'] as const;

  const [protectedOperation] = await tx
    .select({ id: checkoutRemovalOperations.id })
    .from(checkoutRemovalOperations)
    .where(
      and(owned, notInArray(checkoutRemovalOperations.state, [...terminal])),
    )
    .limit(1);

  if (protectedOperation) return 'protected';

  await tx
    .update(checkoutRemovalOperations)
    .set({ checkoutId: null })
    .where(and(owned, inArray(checkoutRemovalOperations.state, terminal)));

  return 'ready';
}
