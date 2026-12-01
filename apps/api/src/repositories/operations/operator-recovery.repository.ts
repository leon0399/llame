import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { type Db } from '../../db/tenant-db.service';

/** Available only in the operator command's narrow application context. */
@Injectable()
export class OperatorRecoveryRepository {
  constructor(
    @Inject('DB_DEV')
    private readonly db: Db,
  ) {}

  async findOwner(
    kind: 'use' | 'removal',
    id: string,
  ): Promise<string | undefined> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.current_user_id', '', true)`);
      await tx.execute(
        sql`select set_config('app.repositories_operator', 'true', true)`,
      );

      const result = await tx.execute<{ owner: string | null }>(
        sql`select public.llame_execution_path_owner(${kind}, ${id}::uuid) as owner`,
      );

      return [...result][0]?.owner ?? undefined;
    });
  }
}
