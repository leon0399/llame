import { sql } from 'drizzle-orm';

import { type Db } from '../db/tenant-db.service';

export async function hasExecutionPathConflict(
  db: Db,
  targetKind: 'use',
  targetId: string,
): Promise<boolean> {
  const rows = await db.execute<{ conflict: boolean }>(
    sql`select public.llame_execution_path_conflict(${targetKind}, ${targetId}::uuid) as conflict`,
  );

  return [...rows][0]?.conflict !== false;
}
