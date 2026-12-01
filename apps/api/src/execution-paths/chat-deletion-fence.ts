import { ServiceUnavailableException } from '@nestjs/common';
import { and, asc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';

import { executionPathUses, runs } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { isTerminalRunStatus } from '../runs/run-status';
import {
  ExecutionPathUsesRepository,
  type SettledExecutionPathHandle,
} from './execution-path-uses.repository';
import { tryExecutionPathLock } from './execution-path-lock';

async function lockStoppedRuns(
  tx: Db,
  ownerUserId: string,
  chatId: string,
): Promise<Array<string>> {
  const rows = await tx
    .select({ id: runs.id, status: runs.status })
    .from(runs)
    .where(and(eq(runs.userId, ownerUserId), eq(runs.chatId, chatId)))
    .orderBy(asc(runs.id))
    .for('update');

  if (rows.some((run) => !isTerminalRunStatus(run.status)))
    throw new ServiceUnavailableException(
      'The Chat has a Run that has not stopped.',
    );

  return rows.map((run) => run.id);
}

async function lockChatPathMachines(tx: Db, owned: SQL): Promise<void> {
  const uses = await tx
    .select({ machine: executionPathUses.machineInstanceId })
    .from(executionPathUses)
    .where(owned);

  for (const machine of [...new Set(uses.map((use) => use.machine))].sort()) {
    if (!(await tryExecutionPathLock(tx, machine)))
      throw new ServiceUnavailableException(
        'The Chat execution paths are busy. Retry deletion.',
      );
  }
}

function ownedChatPaths(
  ownerUserId: string,
  chatId: string,
  runIds: ReadonlyArray<string>,
): SQL {
  const chatCreationPaths = eq(executionPathUses.chatId, chatId);

  const runPaths =
    runIds.length === 0
      ? chatCreationPaths
      : (or(chatCreationPaths, inArray(executionPathUses.runId, runIds)) ??
        chatCreationPaths);

  return sql`${eq(executionPathUses.ownerUserId, ownerUserId)} AND ${runPaths}`;
}

async function releasableChatPathIds(
  tx: Db,
  owned: SQL,
  releasedUseIds: ReadonlySet<string>,
): Promise<Array<string>> {
  const rows = await tx
    .select({
      id: executionPathUses.id,
      state: executionPathUses.state,
      daemonEpoch: executionPathUses.daemonEpoch,
      evidenceId: executionPathUses.evidenceId,
    })
    .from(executionPathUses)
    .where(owned);

  if (
    rows.some(
      (row) =>
        row.state !== 'settled' ||
        (row.daemonEpoch !== null && !releasedUseIds.has(row.id)),
    )
  )
    throw new ServiceUnavailableException(
      'The Chat has execution paths whose settlement is unconfirmed.',
    );

  return rows
    .filter((row) => row.daemonEpoch === null || releasedUseIds.has(row.id))
    .map((row) => row.id);
}

/** Caller holds the Chat row fence for this transaction. */
export async function assertChatPathsSettled(
  tx: Db,
  ownerUserId: string,
  chatId: string,
  releasedUseIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  const runIds = await lockStoppedRuns(tx, ownerUserId, chatId);
  const owned = ownedChatPaths(ownerUserId, chatId, runIds);

  await lockChatPathMachines(tx, owned);

  const releasableIds = await releasableChatPathIds(tx, owned, releasedUseIds);

  if (releasableIds.length === 0) return;

  await tx
    .delete(executionPathUses)
    .where(
      and(
        owned,
        eq(executionPathUses.state, 'settled'),
        inArray(executionPathUses.id, releasableIds),
      ),
    );
}

export async function listSettledChatPaths(
  tx: Db,
  ownerUserId: string,
  chatId: string,
): Promise<Array<SettledExecutionPathHandle>> {
  return new ExecutionPathUsesRepository(tx).listSettledByChat(
    ownerUserId,
    chatId,
  );
}
