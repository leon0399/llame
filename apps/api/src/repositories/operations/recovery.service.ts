import { ConnectError } from '@connectrpc/connect';
import { Inject, Injectable } from '@nestjs/common';
import {
  ErrorDetailSchema,
  ErrorReason,
  JobState,
  LostCause,
  type GitWorktreeRemovalInspection,
  type GitWorktreeRemovalOutcome,
} from '@workspace/machine-protocol';
import { and, eq, notInArray } from 'drizzle-orm';

import {
  checkoutRemovalOperations,
  executionPathUses,
  type ChatJob,
  type CheckoutRemovalOperation,
  type ExecutionPathUse,
} from '../../db/schema';
import { TenantDbService, type Db } from '../../db/tenant-db.service';
import {
  ExecutorGit,
  type ExecutorTarget,
} from '../../machines/executor-git.service';
import { MachineBindingsRepository } from '../../machines/machine-bindings.repository';
import { MachineConnector } from '../../machines/machine-connector.service';
import { isTerminalRunStatus } from '../../runs/run-status';
import { ExecutionPathUsesRepository } from '../../execution-paths/execution-path-uses.repository';
import { prepareCheckoutUnregister } from '../checkout-removal-fence';
import { RepositoriesRepository } from '../repositories.repository';
import { type RecoveryCommand } from './cli-commands';
import { OperatorRecoveryRepository } from './operator-recovery.repository';
import {
  readRemoval,
  readUse,
  type ChatCreationUseRecord,
  type RemovalRecord,
  isChatCreationUseRecord,
} from './recovery-records';
import {
  consistentChatCreationInspection,
  inspectChatCreation,
  verifyChatCreationFence,
} from './recovery-chat-creation';
import { releaseRemovalEvidence, releaseUseEvidence } from './recovery-release';
import { OperatorRecoveryError } from './recovery-errors';

type ExecutionPathSession = Awaited<
  ReturnType<MachineConnector['executionPathsClient']>
>;

type JobSession = Awaited<ReturnType<MachineConnector['jobsClient']>>;

type RemovalDecision = 'succeeded' | 'failed' | 'incomplete';

export type RecoveryDependencies = {
  readonly tenantDb: TenantDbService;
  readonly owners: OperatorRecoveryRepository;
  readonly bindings: Pick<MachineBindingsRepository, 'findInstanceId'>;
  readonly machines: Pick<
    MachineConnector,
    'executionPathsClient' | 'jobsClient'
  >;
  readonly executors: Pick<
    ExecutorGit,
    'executorPath' | 'worktreeRemovalOutcome' | 'inspectWorktreeRemoval'
  >;
};

export { OperatorRecoveryError };

@Injectable()
export class OperatorRecoveryService {
  constructor(
    @Inject('OPERATOR_RECOVERY_DEPENDENCIES')
    private readonly deps: RecoveryDependencies,
  ) {}

  async recover(command: RecoveryCommand, operator: string): Promise<void> {
    if (!command.confirmedQuiescent || !operator.trim()) {
      throw new OperatorRecoveryError(
        'Recovery requires an operator quiescence attestation.',
      );
    }

    const owner = await this.deps.owners.findOwner(command.kind, command.id);

    if (owner === undefined) {
      throw new OperatorRecoveryError('Recovery record not found.');
    }

    if (command.kind === 'removal') {
      await this.recoverRemoval(owner, command.id, operator);
    } else {
      await this.recoverUse(owner, command.id, operator);
    }
  }

  private async recoverRemoval(
    owner: string,
    operationId: string,
    operator: string,
  ): Promise<void> {
    const record = await readRemoval(this.deps.tenantDb, owner, operationId);

    if (record === undefined) {
      throw new OperatorRecoveryError('Recovery record not found.');
    }

    if (
      record.operation.state === 'succeeded' ||
      record.operation.state === 'failed'
    ) {
      await this.retryTerminalRemoval(owner, record.operation, operator);

      return;
    }

    await this.resolveNonterminalRemoval(owner, record, operationId, operator);
  }

  private async resolveNonterminalRemoval(
    owner: string,
    record: RemovalRecord,
    operationId: string,
    operator: string,
  ): Promise<void> {
    if (record.checkout === undefined || record.parent === undefined) {
      throw new OperatorRecoveryError(
        'Recovery could not verify the registered worktree.',
      );
    }

    const session = await this.executionSession(
      record.operation.machineName,
      record.operation.machineInstanceId,
    );

    const target: ExecutorTarget = {
      executorId: record.operation.machineName,
      machine: record.operation.machineName,
      path: record.parent.path,
    };

    const decision = await this.removalDecision(record, target, operationId);

    await this.finishRemoval({ owner, record, session, decision, operator });
  }

  private async retryTerminalRemoval(
    owner: string,
    operation: CheckoutRemovalOperation,
    operator: string,
  ): Promise<void> {
    const session = await this.executionSession(
      operation.machineName,
      operation.machineInstanceId,
    );

    await this.recordTerminalAttestation(owner, operation.id, operator);
    await releaseRemovalEvidence(session, operation);
  }

  private async removalDecision(
    record: RemovalRecord,
    target: ExecutorTarget,
    operationId: string,
  ): Promise<'succeeded' | 'failed' | 'incomplete'> {
    const receipt = await this.readRemovalReceipt(record, target, operationId);

    if (receipt.status === 'pending') {
      throw new OperatorRecoveryError(
        'Recovery could not prove a terminal removal outcome.',
      );
    }

    const inspection = await this.readRemovalInspection(record, target);

    if (
      inspection.status !== 'ok' ||
      inspection.directory === 'unknown' ||
      inspection.registration === 'unknown'
    ) {
      throw new OperatorRecoveryError(
        'Recovery could not prove a consistent worktree state.',
      );
    }

    if (
      inspection.directory === 'missing' &&
      inspection.registration === 'missing'
    ) {
      return 'succeeded';
    }

    if (
      inspection.directory === 'present' &&
      inspection.registration === 'present'
    ) {
      return 'failed';
    }

    return 'incomplete';
  }

  private async finishRemoval(input: {
    readonly owner: string;
    readonly record: RemovalRecord;
    readonly session: ExecutionPathSession;
    readonly decision: RemovalDecision;
    readonly operator: string;
  }): Promise<void> {
    await this.recordRemoval(
      input.owner,
      input.record.operation,
      input.decision,
      input.operator,
    );

    if (input.decision === 'incomplete')
      throw new OperatorRecoveryError(
        'Recovery found inconsistent worktree state; protection remains.',
      );

    await releaseRemovalEvidence(input.session, input.record.operation);
  }

  private async readRemovalReceipt(
    record: RemovalRecord,
    target: ExecutorTarget,
    operationId: string,
  ): Promise<GitWorktreeRemovalOutcome> {
    try {
      return await this.deps.executors.worktreeRemovalOutcome(
        target,
        record.operation.canonicalPath,
        { operationId, force: record.operation.force },
      );
    } catch {
      throw new OperatorRecoveryError(
        'Recovery could not read the removal outcome.',
      );
    }
  }

  private async readRemovalInspection(
    record: RemovalRecord,
    target: ExecutorTarget,
  ): Promise<GitWorktreeRemovalInspection> {
    try {
      return await this.deps.executors.inspectWorktreeRemoval(
        target,
        record.parent?.path ?? '',
        record.checkout?.path ?? '',
      );
    } catch {
      throw new OperatorRecoveryError(
        'Recovery could not inspect the worktree.',
      );
    }
  }

  private async recoverUse(
    owner: string,
    useId: string,
    operator: string,
  ): Promise<void> {
    const record = await readUse(this.deps.tenantDb, owner, useId);

    if (record === undefined) {
      throw new OperatorRecoveryError('Recovery record not found.');
    }

    if (isChatCreationUseRecord(record)) {
      await this.recoverChatCreation(owner, record, operator);

      return;
    }

    if (record.use.state === 'settled') {
      await this.retryTerminalUse(owner, record.use, operator);

      return;
    }

    if (!isTerminalRunStatus(record.run.status)) {
      throw new OperatorRecoveryError(
        'Recovery found an active originating Run.',
      );
    }

    const session = await this.jobsSession(
      record.use.machineName,
      record.use.machineInstanceId,
    );

    await this.verifyJobsQuiescent(session, record.jobs, owner);

    await this.settleUse(owner, record.use, operator);

    const executionSession = await this.executionSession(
      record.use.machineName,
      record.use.machineInstanceId,
    );

    await releaseUseEvidence(executionSession, record.use);
  }

  private async recoverChatCreation(
    owner: string,
    record: ChatCreationUseRecord,
    operator: string,
  ): Promise<void> {
    if (record.use.state === 'settled') {
      await this.retryTerminalUse(owner, record.use, operator);

      return;
    }

    const session = await this.executionSession(
      record.use.machineName,
      record.use.machineInstanceId,
    );

    const inspection = await inspectChatCreation(this.deps.executors, record);

    if (!consistentChatCreationInspection(inspection))
      throw new OperatorRecoveryError(
        'Recovery could not prove a consistent creation state.',
      );

    await this.settleUse(owner, record.use, operator);

    await releaseUseEvidence(session, record.use);
  }

  private async retryTerminalUse(
    owner: string,
    use: ExecutionPathUse,
    operator: string,
  ): Promise<void> {
    const session = await this.executionSession(
      use.machineName,
      use.machineInstanceId,
    );

    await this.deps.tenantDb.runAs(owner, async (tx) => {
      await this.attestSettledUse(tx, owner, use.id, operator);
    });

    await releaseUseEvidence(session, use);
  }

  private async verifyJobsQuiescent(
    session: JobSession,
    jobs: ReadonlyArray<ChatJob>,
    owner: string,
  ): Promise<void> {
    for (const job of jobs) {
      const state = await this.readDaemonJob(session, job.daemonJobId, owner);

      if (state === 'unavailable' || state === 'running') {
        throw new OperatorRecoveryError(
          'Recovery could not prove Machine quiescence.',
        );
      }

      if (state === 'missing' && job.state === 'running') {
        throw new OperatorRecoveryError(
          'Recovery found a job without a terminal durable state.',
        );
      }
    }
  }

  private async recordRemoval(
    owner: string,
    operation: CheckoutRemovalOperation,
    state: 'incomplete' | 'succeeded' | 'failed',
    operator: string,
  ): Promise<void> {
    await this.deps.tenantDb.runAs(owner, async (tx) => {
      const [updated] = await tx
        .update(checkoutRemovalOperations)
        .set({
          state,
          completedAt: state === 'incomplete' ? null : new Date(),
          attestedBy: operator,
          attestedAt: new Date(),
        })
        .where(
          and(
            eq(checkoutRemovalOperations.id, operation.id),
            eq(checkoutRemovalOperations.ownerUserId, owner),
            notInArray(checkoutRemovalOperations.state, [
              'succeeded',
              'failed',
            ]),
          ),
        )
        .returning({ id: checkoutRemovalOperations.id });

      if (updated === undefined)
        throw new OperatorRecoveryError('Recovery state changed.');

      if (state === 'succeeded')
        await this.deleteRecoveredCheckout(tx, owner, operation);
    });
  }

  private async recordTerminalAttestation(
    owner: string,
    operationId: string,
    operator: string,
  ): Promise<void> {
    await this.deps.tenantDb.runAs(owner, async (tx) => {
      const [updated] = await tx
        .update(checkoutRemovalOperations)
        .set({ attestedBy: operator, attestedAt: new Date() })
        .where(
          and(
            eq(checkoutRemovalOperations.id, operationId),
            eq(checkoutRemovalOperations.ownerUserId, owner),
            notInArray(checkoutRemovalOperations.state, [
              'pending',
              'sealed',
              'unknown',
              'incomplete',
            ]),
          ),
        )
        .returning({ id: checkoutRemovalOperations.id });

      if (updated === undefined)
        throw new OperatorRecoveryError('Recovery state changed.');
    });
  }

  private async deleteRecoveredCheckout(
    tx: Db,
    owner: string,
    operation: CheckoutRemovalOperation,
  ): Promise<void> {
    if (operation.checkoutId === null)
      throw new OperatorRecoveryError('Recovery record is incomplete.');

    if (
      (await prepareCheckoutUnregister(tx, owner, operation.checkoutId)) !==
      'ready'
    )
      throw new OperatorRecoveryError('Checkout metadata remains protected.');

    if (
      !(await new RepositoriesRepository(tx).deleteCheckout(
        owner,
        operation.checkoutId,
      ))
    )
      throw new OperatorRecoveryError(
        'Checkout metadata could not be removed.',
      );
  }

  private async settleUse(
    owner: string,
    use: ExecutionPathUse,
    operator: string,
  ): Promise<void> {
    await this.deps.tenantDb.runAs(owner, async (tx) => {
      if (use.kind === 'chat_creation') {
        if (use.chatId === null || use.runId !== null)
          throw new OperatorRecoveryError('Recovery state changed.');

        await verifyChatCreationFence(
          tx,
          owner,
          use.chatId,
          use.machineInstanceId,
        );
      }

      const settled = await new ExecutionPathUsesRepository(tx).settle({
        ownerUserId: owner,
        useId: use.id,
      });

      if (settled?.state !== 'settled')
        throw new OperatorRecoveryError('Recovery state changed.');

      await this.attestSettledUse(tx, owner, use.id, operator);
    });
  }

  private async attestSettledUse(
    tx: Db,
    owner: string,
    useId: string,
    operator: string,
  ): Promise<void> {
    const [attested] = await tx
      .update(executionPathUses)
      .set({ attestedBy: operator, attestedAt: new Date() })
      .where(
        and(
          eq(executionPathUses.id, useId),
          eq(executionPathUses.ownerUserId, owner),
          eq(executionPathUses.state, 'settled'),
        ),
      )
      .returning({ id: executionPathUses.id });

    if (attested === undefined)
      throw new OperatorRecoveryError('Recovery state changed.');
  }

  private async executionSession(
    machineName: string,
    instanceId: string,
  ): Promise<ExecutionPathSession> {
    if ((await this.deps.bindings.findInstanceId(machineName)) !== instanceId)
      throw new OperatorRecoveryError('Machine identity does not match.');

    const session = await this.deps.machines.executionPathsClient(machineName);

    if (session.instanceId !== instanceId)
      throw new OperatorRecoveryError('Machine identity does not match.');

    return session;
  }

  private async jobsSession(
    machineName: string,
    instanceId: string,
  ): Promise<JobSession> {
    if ((await this.deps.bindings.findInstanceId(machineName)) !== instanceId)
      throw new OperatorRecoveryError('Machine identity does not match.');

    const session = await this.deps.machines.jobsClient(machineName);

    if (session.instanceId !== instanceId)
      throw new OperatorRecoveryError('Machine identity does not match.');

    return session;
  }

  private async readDaemonJob(
    session: JobSession,
    jobId: string,
    owner: string,
  ): Promise<'missing' | 'running' | 'settled' | 'unavailable'> {
    try {
      const response = await session.client.getJob(
        { jobId, owner },
        session.callOptions(),
      );

      const state = response.job?.state;

      if (state === undefined) return 'missing';

      if (state === JobState.RUNNING) return 'running';

      if (
        state === JobState.SUCCEEDED ||
        state === JobState.FAILED ||
        state === JobState.CANCELLED ||
        state === JobState.TIMED_OUT
      )
        return 'settled';

      if (
        state === JobState.LOST &&
        (response.job?.lostCause === LostCause.DAEMON_RESTARTED ||
          response.job?.lostCause === LostCause.MACHINE_REBOOTED)
      )
        return 'settled';

      return 'unavailable';
    } catch (error) {
      if (error instanceof ConnectError) {
        const detail = error.findDetails(ErrorDetailSchema)[0];

        if (detail?.reason === ErrorReason.JOB_NOT_FOUND) return 'missing';
      }

      return 'unavailable';
    }
  }
}
