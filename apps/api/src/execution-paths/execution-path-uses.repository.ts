import { and, eq, inArray, or } from 'drizzle-orm';

import {
  chatJobs,
  executionPathUses,
  runs,
  type ExecutionPathUse,
} from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { hasExecutionPathConflict } from './execution-path-conflict';
import {
  ExecutionPathConflictError,
  ExecutionPathLockBusyError,
} from './execution-path-errors';
import {
  type LockedUse,
  lockAdmissionLifecycle,
  lockBeginLifecycle,
  lockUseLifecycle,
} from './execution-path-use-locks';
import { validateExecutionPathSource } from './execution-path-use-source';

export { ExecutionPathConflictError, ExecutionPathLockBusyError };

export type ExecutionPathSource =
  | { readonly kind: 'run_root' }
  | { readonly kind: 'native_attempt'; readonly toolCallId: string }
  | { readonly kind: 'chat_creation' }
  | {
      readonly kind: 'background_job';
      readonly toolCallId: string;
      readonly jobId: string;
    };

export type BeginExecutionPathUseInput = {
  readonly id: string;
  readonly ownerUserId: string;
  readonly chatId: string;
  readonly runId: string | null;
  readonly source: ExecutionPathSource;
  readonly machineName: string;
  readonly machineInstanceId: string;
  readonly canonicalPath: string;
};

export type AdmitExecutionPathUseInput = {
  readonly ownerUserId: string;
  readonly useId: string;
  readonly machineName: string;
  readonly machineInstanceId: string;
  readonly daemonEpoch: string;
  readonly evidenceId: string;
};

export type SettleExecutionPathUseInput = {
  readonly ownerUserId: string;
  readonly useId: string;
};

export type PromoteExecutionPathUseInput = SettleExecutionPathUseInput & {
  readonly jobId: string;
};

export type ExecutionPathSettlementHandle = {
  readonly useId: string;
  readonly ownerUserId: string;
  readonly machineName: string;
  readonly machineInstanceId: string;
  readonly ack: {
    readonly epoch: string;
    readonly evidenceId: string;
  };
};

export type SettledExecutionPathHandle = Omit<
  ExecutionPathSettlementHandle,
  'ack'
> & {
  readonly ack: ExecutionPathSettlementHandle['ack'] | null;
};

type ConfirmedExecutionPathState = 'admitted' | 'unknown';

function executionPathAck(
  use: ExecutionPathUse,
): ExecutionPathSettlementHandle['ack'] | null {
  if (use.daemonEpoch === null || use.evidenceId === null) return null;

  return { epoch: use.daemonEpoch, evidenceId: use.evidenceId };
}

function settlementHandle(
  ownerUserId: string,
  use: ExecutionPathUse,
): ExecutionPathSettlementHandle | undefined {
  const ack = executionPathAck(use);

  if (ack === null) return undefined;

  return {
    useId: use.id,
    ownerUserId,
    machineName: use.machineName,
    machineInstanceId: use.machineInstanceId,
    ack,
  };
}

function settledHandle(
  ownerUserId: string,
  use: ExecutionPathUse,
): SettledExecutionPathHandle {
  return {
    useId: use.id,
    ownerUserId,
    machineName: use.machineName,
    machineInstanceId: use.machineInstanceId,
    ack: executionPathAck(use),
  };
}

export class ExecutionPathUsesRepository {
  constructor(private readonly db: Db) {}

  async begin(input: BeginExecutionPathUseInput): Promise<ExecutionPathUse> {
    await this.lockBeginLifecycle(input);
    await validateExecutionPathSource(this.db, input);

    const created = await this.insertPending(input);

    if (await hasExecutionPathConflict(this.db, 'use', created.id))
      throw new ExecutionPathConflictError();

    return created;
  }

  async beginChatCreation(input: {
    readonly id: string;
    readonly ownerUserId: string;
    readonly chatId: string;
    readonly machineName: string;
    readonly machineInstanceId: string;
    readonly canonicalPath: string;
  }): Promise<ExecutionPathUse> {
    return this.begin({
      ...input,
      runId: null,
      source: { kind: 'chat_creation' },
    });
  }

  async admit(input: AdmitExecutionPathUseInput): Promise<ExecutionPathUse> {
    await this.lockAdmissionLifecycle(input);

    await this.persistAcknowledgement(input);

    if (await hasExecutionPathConflict(this.db, 'use', input.useId))
      throw new ExecutionPathConflictError();

    return this.markAdmitted(input);
  }

  async admitChatCreation(
    input: AdmitExecutionPathUseInput,
  ): Promise<ExecutionPathUse> {
    return this.admit(input);
  }

  async markUnknown(
    input: SettleExecutionPathUseInput,
  ): Promise<ExecutionPathUse | undefined> {
    const locked = await this.lockUseLifecycle(input);

    if (locked === undefined || locked.use.state === 'settled')
      return locked?.use;

    if (locked.use.state === 'unknown') return locked.use;

    const [unknown] = await this.db
      .update(executionPathUses)
      .set({ state: 'unknown' })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          eq(executionPathUses.state, 'pending'),
        ),
      )
      .returning();

    if (unknown !== undefined) return unknown;

    const [admittedUnknown] = await this.db
      .update(executionPathUses)
      .set({ state: 'unknown' })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          eq(executionPathUses.state, 'admitted'),
        ),
      )
      .returning();

    return admittedUnknown;
  }

  async settle(
    input: SettleExecutionPathUseInput,
  ): Promise<ExecutionPathUse | undefined> {
    const locked = await this.lockUseLifecycle(input);

    if (locked === undefined || locked.use.state === 'settled')
      return locked?.use;

    const [settled] = await this.db
      .update(executionPathUses)
      .set({ state: 'settled', settledAt: new Date() })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          eq(executionPathUses.state, 'pending'),
        ),
      )
      .returning();

    if (settled !== undefined) return settled;

    const [admittedOrUnknown] = await this.db
      .update(executionPathUses)
      .set({ state: 'settled', settledAt: new Date() })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          inArray(executionPathUses.state, ['admitted', 'unknown']),
        ),
      )
      .returning();

    return admittedOrUnknown;
  }

  async settleChatCreation(
    input: SettleExecutionPathUseInput,
  ): Promise<ExecutionPathUse | undefined> {
    return this.settle(input);
  }

  async promoteToBackground(
    input: PromoteExecutionPathUseInput,
  ): Promise<ExecutionPathUse | undefined> {
    const locked = await this.lockUseLifecycle(input);

    if (
      locked === undefined ||
      locked.use.state !== 'admitted' ||
      locked.use.kind !== 'native_attempt' ||
      locked.use.jobId !== null ||
      locked.run === undefined
    )
      return locked?.use;

    const [job] = await this.db
      .select({ id: chatJobs.id })
      .from(chatJobs)
      .where(
        and(
          eq(chatJobs.id, input.jobId),
          eq(chatJobs.ownerUserId, input.ownerUserId),
          eq(chatJobs.chatId, locked.run.chatId),
          eq(chatJobs.runId, locked.run.id),
        ),
      )
      .limit(1);

    if (job === undefined) throw new ExecutionPathConflictError();

    const [promoted] = await this.db
      .update(executionPathUses)
      .set({ kind: 'background_job', jobId: input.jobId })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          eq(executionPathUses.state, 'admitted'),
          eq(executionPathUses.kind, 'native_attempt'),
        ),
      )
      .returning();

    return promoted;
  }

  async admittedHandle(
    ownerUserId: string,
    useId: string,
  ): Promise<ExecutionPathSettlementHandle | undefined> {
    return this.confirmedHandleForStates(ownerUserId, useId, ['admitted']);
  }

  async confirmedHandle(
    ownerUserId: string,
    useId: string,
  ): Promise<ExecutionPathSettlementHandle | undefined> {
    return this.confirmedHandleForStates(ownerUserId, useId, [
      'admitted',
      'unknown',
    ]);
  }

  async settledHandle(
    ownerUserId: string,
    useId: string,
  ): Promise<SettledExecutionPathHandle | undefined> {
    const [row] = await this.db
      .select({
        use: executionPathUses,
      })
      .from(executionPathUses)
      .where(
        and(
          eq(executionPathUses.id, useId),
          eq(executionPathUses.ownerUserId, ownerUserId),
          eq(executionPathUses.state, 'settled'),
        ),
      )
      .limit(1);

    return row === undefined ? undefined : settledHandle(ownerUserId, row.use);
  }

  private async confirmedHandleForStates(
    ownerUserId: string,
    useId: string,
    states: ReadonlyArray<ConfirmedExecutionPathState>,
  ): Promise<ExecutionPathSettlementHandle | undefined> {
    const [row] = await this.db
      .select({ use: executionPathUses })
      .from(executionPathUses)
      .where(
        and(
          eq(executionPathUses.id, useId),
          eq(executionPathUses.ownerUserId, ownerUserId),
          inArray(executionPathUses.state, states),
        ),
      )
      .limit(1);

    return row === undefined
      ? undefined
      : settlementHandle(ownerUserId, row.use);
  }

  async listSettledByChat(
    ownerUserId: string,
    chatId: string,
  ): Promise<Array<SettledExecutionPathHandle>> {
    const rows = await this.db
      .select({ use: executionPathUses })
      .from(executionPathUses)
      .leftJoin(runs, eq(executionPathUses.runId, runs.id))
      .where(
        and(
          eq(executionPathUses.ownerUserId, ownerUserId),
          eq(executionPathUses.state, 'settled'),
          or(
            eq(executionPathUses.chatId, chatId),
            and(eq(runs.userId, ownerUserId), eq(runs.chatId, chatId)),
          ),
        ),
      );

    return rows.map(({ use }) => ({
      useId: use.id,
      ownerUserId,
      machineName: use.machineName,
      machineInstanceId: use.machineInstanceId,
      ack: executionPathAck(use),
    }));
  }

  private async lockBeginLifecycle(
    input: BeginExecutionPathUseInput,
  ): Promise<void> {
    return lockBeginLifecycle(this.db, input);
  }

  private async lockAdmissionLifecycle(
    input: AdmitExecutionPathUseInput,
  ): Promise<void> {
    return lockAdmissionLifecycle(this.db, input);
  }

  private pendingValues(
    input: BeginExecutionPathUseInput,
  ): typeof executionPathUses.$inferInsert {
    const values: typeof executionPathUses.$inferInsert = {
      id: input.id,
      ownerUserId: input.ownerUserId,
      runId: input.source.kind === 'chat_creation' ? null : input.runId,
      chatId: input.source.kind === 'chat_creation' ? input.chatId : null,
      kind: input.source.kind,
      machineName: input.machineName,
      machineInstanceId: input.machineInstanceId,
      canonicalPath: input.canonicalPath,
      state: 'pending',
    };

    switch (input.source.kind) {
      case 'run_root':
        return values;
      case 'chat_creation':
        return values;
      case 'native_attempt':
        return { ...values, toolCallId: input.source.toolCallId };
      case 'background_job':
        return {
          ...values,
          toolCallId: input.source.toolCallId,
          jobId: input.source.jobId,
        };
    }
  }

  private async insertPending(
    input: BeginExecutionPathUseInput,
  ): Promise<ExecutionPathUse> {
    const [created] = await this.db
      .insert(executionPathUses)
      .values(this.pendingValues(input))
      .returning();

    if (created === undefined) throw new ExecutionPathConflictError();

    return created;
  }

  private async persistAcknowledgement(
    input: AdmitExecutionPathUseInput,
  ): Promise<void> {
    const [acknowledged] = await this.db
      .update(executionPathUses)
      .set({
        daemonEpoch: input.daemonEpoch,
        evidenceId: input.evidenceId,
      })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          eq(executionPathUses.state, 'pending'),
        ),
      )
      .returning();

    if (acknowledged === undefined) throw new ExecutionPathConflictError();
  }

  private async markAdmitted(
    input: AdmitExecutionPathUseInput,
  ): Promise<ExecutionPathUse> {
    const [admitted] = await this.db
      .update(executionPathUses)
      .set({ state: 'admitted' })
      .where(
        and(
          eq(executionPathUses.id, input.useId),
          eq(executionPathUses.ownerUserId, input.ownerUserId),
          eq(executionPathUses.state, 'pending'),
        ),
      )
      .returning();

    if (admitted === undefined) throw new ExecutionPathConflictError();

    return admitted;
  }

  private async lockUseLifecycle(
    input: SettleExecutionPathUseInput,
  ): Promise<LockedUse | undefined> {
    return lockUseLifecycle(this.db, input);
  }
}
