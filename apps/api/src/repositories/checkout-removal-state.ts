import { and, eq, inArray } from 'drizzle-orm';

import { checkoutRemovalOperations } from '../db/schema';
import { type Db } from '../db/tenant-db.service';

export type CheckoutRemovalState = 'pending' | 'unknown' | 'incomplete' | null;

export async function readCheckoutRemovalStates(
  db: Db,
  ownerUserId: string,
  checkoutIds: ReadonlyArray<string>,
): Promise<Map<string, CheckoutRemovalState>> {
  if (checkoutIds.length === 0) return new Map();

  const rows = await db
    .select({
      checkoutId: checkoutRemovalOperations.checkoutId,
      state: checkoutRemovalOperations.state,
    })
    .from(checkoutRemovalOperations)
    .where(
      and(
        eq(checkoutRemovalOperations.ownerUserId, ownerUserId),
        inArray(checkoutRemovalOperations.checkoutId, [...checkoutIds]),
      ),
    );

  const states = new Map<string, CheckoutRemovalState>();

  for (const row of rows) {
    if (row.checkoutId === null) continue;

    const state = toCheckoutRemovalState(row.state);

    if (state !== null || !states.has(row.checkoutId)) {
      states.set(row.checkoutId, state);
    }
  }

  return states;
}

function toCheckoutRemovalState(
  state: NonNullable<typeof checkoutRemovalOperations.$inferSelect.state>,
): CheckoutRemovalState {
  if (state === 'pending' || state === 'sealed') return 'pending';

  if (state === 'unknown') return 'unknown';

  if (state === 'incomplete') return 'incomplete';

  return null;
}
