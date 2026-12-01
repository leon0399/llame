import { sql } from 'drizzle-orm';

import { type Db } from '../db/tenant-db.service';

/** Short transaction fence shared by admission, settlement, and removal. */
export async function tryExecutionPathLock(
  tx: Db,
  machineInstanceId: string,
): Promise<boolean> {
  const key = `execution-path:${machineInstanceId.toLowerCase()}`;

  const rows = await tx.execute<{ locked: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as locked`,
  );

  return [...rows][0]?.locked === true;
}
