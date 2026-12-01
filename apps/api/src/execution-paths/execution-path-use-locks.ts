import { and, eq } from 'drizzle-orm';

import { executionPathUses, runs, type ExecutionPathUse } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { ChatsRepository } from '../chats/chats-repository';
import { nonTerminalRun } from '../runs/run-status';
import { tryExecutionPathLock } from './execution-path-lock';
import {
  ExecutionPathConflictError,
  ExecutionPathLockBusyError,
} from './execution-path-errors';
import {
  type BeginExecutionPathUseInput,
  type SettleExecutionPathUseInput,
  type AdmitExecutionPathUseInput,
} from './execution-path-uses.repository';

export type LockedUse = {
  readonly use: ExecutionPathUse;
  readonly run: typeof runs.$inferSelect | undefined;
};

export async function lockBeginLifecycle(
  db: Db,
  input: BeginExecutionPathUseInput,
): Promise<void> {
  if (input.source.kind === 'chat_creation') {
    if (
      (await new ChatsRepository(db).lock(input.chatId, input.ownerUserId)) ===
      undefined
    )
      throw new ExecutionPathConflictError();
  } else {
    if (input.runId === null) throw new ExecutionPathConflictError();
    await lockChatAndRun(db, input.ownerUserId, input.chatId, input.runId);
  }

  await lockMachine(db, input.machineInstanceId);
}

export async function lockAdmissionLifecycle(
  db: Db,
  input: AdmitExecutionPathUseInput,
): Promise<void> {
  const located = await locateUse(db, input.ownerUserId, input.useId);

  if (located === undefined) throw new ExecutionPathConflictError();

  if (
    located.use.machineName !== input.machineName ||
    located.use.machineInstanceId !== input.machineInstanceId
  )
    throw new ExecutionPathConflictError();

  if (located.use.kind === 'chat_creation') {
    const chatId = located.use.chatId;

    if (
      chatId === null ||
      (await new ChatsRepository(db).lock(chatId, input.ownerUserId)) ===
        undefined
    )
      throw new ExecutionPathConflictError();
  } else {
    if (located.run === undefined) throw new ExecutionPathConflictError();
    await lockChatAndRun(
      db,
      input.ownerUserId,
      located.run.chatId,
      located.run.id,
    );
  }

  await lockMachine(db, input.machineInstanceId);
}

export async function locateUse(
  db: Db,
  ownerUserId: string,
  useId: string,
): Promise<LockedUse | undefined> {
  const [use] = await db
    .select({ use: executionPathUses })
    .from(executionPathUses)
    .where(
      and(
        eq(executionPathUses.id, useId),
        eq(executionPathUses.ownerUserId, ownerUserId),
      ),
    )
    .limit(1);

  if (use === undefined) return undefined;

  if (use.use.kind === 'chat_creation') return { use: use.use, run: undefined };

  if (use.use.runId === null) return undefined;

  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, use.use.runId), eq(runs.userId, ownerUserId)))
    .limit(1);

  return run === undefined ? undefined : { use: use.use, run };
}

export async function lockUseLifecycle(
  db: Db,
  input: SettleExecutionPathUseInput,
): Promise<LockedUse | undefined> {
  const located = await locateUse(db, input.ownerUserId, input.useId);

  if (located === undefined) return undefined;

  const chatId =
    located.use.kind === 'chat_creation'
      ? located.use.chatId
      : located.run?.chatId;

  if (
    chatId === null ||
    chatId === undefined ||
    (await new ChatsRepository(db).lock(chatId, input.ownerUserId)) ===
      undefined
  )
    return undefined;

  const run =
    located.use.kind === 'chat_creation'
      ? undefined
      : await lockRun(db, located.run?.id ?? '', input.ownerUserId, chatId);

  if (located.use.kind !== 'chat_creation' && run === undefined)
    return undefined;

  await lockMachine(db, located.use.machineInstanceId);
  const use = await lockUse(db, input.ownerUserId, input.useId);

  return use === undefined ? undefined : { use, run };
}

async function lockChatAndRun(
  db: Db,
  ownerUserId: string,
  chatId: string,
  runId: string,
): Promise<void> {
  if ((await new ChatsRepository(db).lock(chatId, ownerUserId)) === undefined)
    throw new ExecutionPathConflictError();

  if ((await lockNonTerminalRun(db, runId, ownerUserId, chatId)) === undefined)
    throw new ExecutionPathConflictError();
}

async function lockNonTerminalRun(
  db: Db,
  runId: string,
  ownerUserId: string,
  chatId: string,
): Promise<typeof runs.$inferSelect | undefined> {
  const [run] = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.userId, ownerUserId),
        eq(runs.chatId, chatId),
        nonTerminalRun(),
      ),
    )
    .for('update')
    .limit(1);

  return run;
}

async function lockRun(
  db: Db,
  runId: string,
  ownerUserId: string,
  chatId: string,
): Promise<typeof runs.$inferSelect | undefined> {
  const [run] = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.userId, ownerUserId),
        eq(runs.chatId, chatId),
      ),
    )
    .for('update')
    .limit(1);

  return run;
}

async function lockUse(
  db: Db,
  ownerUserId: string,
  useId: string,
): Promise<ExecutionPathUse | undefined> {
  const [use] = await db
    .select()
    .from(executionPathUses)
    .where(
      and(
        eq(executionPathUses.id, useId),
        eq(executionPathUses.ownerUserId, ownerUserId),
      ),
    )
    .for('update')
    .limit(1);

  return use;
}

async function lockMachine(db: Db, machineInstanceId: string): Promise<void> {
  if (!(await tryExecutionPathLock(db, machineInstanceId)))
    throw new ExecutionPathLockBusyError();
}
