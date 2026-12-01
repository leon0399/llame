import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  ExecutionPathFailureReason,
  type GitFailure,
  type GitWorktreeRemovalOutcome,
} from '@workspace/machine-protocol';
import { z } from 'zod';

import { type Checkout } from '../db/schema';
import { TenantDbService, type TenantRunner } from '../db/tenant-db.service';
import {
  ExecutorGit,
  type ExecutorTarget,
} from '../machines/executor-git.service';
import { MachineConnector } from '../machines/machine-connector.service';
import { RemovalOperationsRepository } from '../execution-paths/removal-operations.repository';
import { prepareCheckoutUnregister } from './checkout-removal-fence';
import { repositoryFailure } from './failure';
import { RepositoriesRepository } from './repositories.repository';
import { gitFailureMessage } from '../machines/git-failure';

export type CoordinatedRemoval = {
  readonly ownerUserId: string;
  readonly checkout: Checkout;
  readonly target: ExecutorTarget;
  readonly force: boolean;
  readonly beforeMutation: () => Promise<void>;
};

const ackSchema = z.object({ epoch: z.uuid(), evidenceId: z.uuid() });

type PathSession = Awaited<
  ReturnType<MachineConnector['executionPathsClient']>
>;

type RemovalAttempt = {
  input: CoordinatedRemoval;
  id: string;
  session: PathSession;
};

type PreparedRemoval = RemovalAttempt & { ack: z.infer<typeof ackSchema> };

const unknownRemoval = () =>
  repositoryFailure(
    'worktree_removal_unknown',
    'Removal outcome unknown; operator recovery required',
  );

@Injectable()
export class WorktreeRemovalCoordinator {
  constructor(
    @Inject(TenantDbService)
    private readonly tenants: TenantRunner,
    @Inject(MachineConnector)
    private readonly machines: Pick<MachineConnector, 'executionPathsClient'>,
    @Inject(ExecutorGit)
    private readonly executors: Pick<
      ExecutorGit,
      | 'executorPath'
      | 'removeWorktree'
      | 'worktreeRemovalOutcome'
      | 'inspectWorktreeRemoval'
    >,
  ) {}

  async remove(input: CoordinatedRemoval): Promise<void> {
    const session = await this.machines.executionPathsClient(
      input.target.machine,
    );

    const attempt = { input, session, id: randomUUID() };
    await this.reserve(attempt);
    const prepared = await this.prepare(attempt);

    try {
      await this.tenants.runAs(input.ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).seal({
          id: attempt.id,
          ownerUserId: input.ownerUserId,
          machineInstanceId: session.instanceId,
          daemonEpoch: prepared.ack.epoch,
          evidenceId: prepared.ack.evidenceId,
        }),
      );
      await this.verifyRegistration(prepared);
      await input.beforeMutation();
    } catch (error) {
      await this.record(prepared, 'failed');
      await this.release(prepared);
      throw error;
    }

    const outcome = await this.dispatch(prepared);

    if (outcome.status === 'failed')
      return this.reconcileFailure(prepared, outcome.failure);

    if (outcome.status !== 'succeeded') {
      await this.retain(prepared);
      throw unknownRemoval();
    }

    await this.complete(prepared);
  }

  private async dispatch(
    attempt: PreparedRemoval,
  ): Promise<GitWorktreeRemovalOutcome> {
    const { input, id, ack } = attempt;

    try {
      const removed = await this.executors.removeWorktree(
        input.target,
        input.checkout.path,
        { operationId: id, force: input.force, removalGuard: ack },
      );

      return removed.status === 'ok'
        ? { status: 'succeeded' }
        : { status: 'failed', failure: removed };
    } catch {
      try {
        const current = await this.machines.executionPathsClient(
          input.target.machine,
        );

        if (current.instanceId !== attempt.session.instanceId)
          return { status: 'unknown' };

        return await this.executors.worktreeRemovalOutcome(
          input.target,
          input.checkout.path,
          { operationId: id, force: input.force },
        );
      } catch {
        return { status: 'unknown' };
      }
    }
  }

  private async reconcileFailure(
    attempt: PreparedRemoval,
    failure: GitFailure,
  ): Promise<void> {
    const observed = await this.inspect(attempt);

    if (
      !observed ||
      observed.status !== 'ok' ||
      observed.directory === 'unknown' ||
      observed.registration === 'unknown'
    ) {
      await this.retain(attempt);
      throw unknownRemoval();
    }

    if (observed.directory === 'missing' && observed.registration === 'missing')
      return this.complete(attempt);

    if (observed.directory !== observed.registration) {
      await this.record(attempt, 'incomplete');
      throw repositoryFailure(
        'worktree_removal_incomplete',
        'Removal incomplete; operator recovery required',
      );
    }

    await this.record(attempt, 'failed');
    await this.release(attempt);

    const code =
      failure.type === 'worktree_mount_present'
        ? 'worktree_mount_present'
        : failure.type === 'removal_protection_conflict'
          ? 'worktree_in_use'
          : 'git_failed';

    throw repositoryFailure(code, gitFailureMessage(failure));
  }

  private async inspect(attempt: PreparedRemoval) {
    const { input } = attempt;
    const parentId = input.checkout.parentCheckoutId;

    if (parentId === null) return undefined;

    const parent = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new RepositoriesRepository(tx).findCheckout(input.ownerUserId, parentId),
    );

    if (!parent) return undefined;

    return this.executors
      .inspectWorktreeRemoval(input.target, parent.path, input.checkout.path)
      .catch(() => undefined);
  }

  private async verifyRegistration(attempt: PreparedRemoval): Promise<void> {
    const observed = await this.inspect(attempt);

    if (
      !observed ||
      observed.status !== 'ok' ||
      observed.directory !== 'present' ||
      observed.registration !== 'present'
    ) {
      throw repositoryFailure(
        'worktree_in_use',
        'The worktree registration could not be verified.',
      );
    }
  }

  private async reserve(attempt: RemovalAttempt): Promise<void> {
    const { input, session, id } = attempt;
    await this.tenants
      .runAs(input.ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).reserve({
          id,
          ownerUserId: input.ownerUserId,
          checkoutId: input.checkout.id,
          machineName: input.target.machine,
          machineInstanceId: session.instanceId,
          canonicalPath: this.executors.executorPath(
            input.target,
            input.checkout.path,
          ),
          force: input.force,
        }),
      )
      .catch(() => {
        throw repositoryFailure(
          'worktree_in_use',
          'The worktree is protected by active or unresolved work.',
        );
      });
  }

  private async prepare(attempt: RemovalAttempt): Promise<PreparedRemoval> {
    const { input, session, id } = attempt;

    const response = await session.client
      .prepareWorktreeRemoval(
        {
          operationId: id,
          path: this.executors.executorPath(input.target, input.checkout.path),
          force: input.force,
        },
        session.callOptions(),
      )
      .catch(async () => {
        await this.retain(attempt);
        throw unknownRemoval();
      });

    if (response.result.case === 'failure') {
      await this.record(attempt, 'failed');

      const mount =
        response.result.value.reason ===
          ExecutionPathFailureReason.MOUNTED_TARGET ||
        response.result.value.reason ===
          ExecutionPathFailureReason.NESTED_MOUNT;

      throw repositoryFailure(
        mount ? 'worktree_mount_present' : 'worktree_in_use',
        mount
          ? 'The worktree contains a mount point.'
          : 'The worktree is protected by active or unresolved work.',
      );
    }

    const ack = ackSchema.safeParse(
      response.result.case === 'ack' ? response.result.value : undefined,
    );

    if (!ack.success) {
      await this.retain(attempt);
      throw unknownRemoval();
    }

    return { ...attempt, ack: ack.data };
  }

  private async record(
    attempt: RemovalAttempt,
    state: 'unknown' | 'incomplete' | 'succeeded' | 'failed',
  ): Promise<void> {
    await this.tenants
      .runAs(attempt.input.ownerUserId, (tx) =>
        new RemovalOperationsRepository(tx).recordOutcome({
          id: attempt.id,
          ownerUserId: attempt.input.ownerUserId,
          machineInstanceId: attempt.session.instanceId,
          state,
        }),
      )
      .catch(() => {
        throw unknownRemoval();
      });
  }

  private async retain(attempt: RemovalAttempt): Promise<void> {
    // A failed state write leaves the earlier pending or sealed protection intact.
    await this.record(attempt, 'unknown').catch(() => undefined);
  }

  private async complete(attempt: PreparedRemoval): Promise<void> {
    const { input, session, id } = attempt;
    await this.tenants
      .runAs(input.ownerUserId, async (tx) => {
        await new RemovalOperationsRepository(tx).recordOutcome({
          id,
          ownerUserId: input.ownerUserId,
          machineInstanceId: session.instanceId,
          state: 'succeeded',
        });

        if (
          (await prepareCheckoutUnregister(
            tx,
            input.ownerUserId,
            input.checkout.id,
          )) !== 'ready'
        )
          throw unknownRemoval();
        await new RepositoriesRepository(tx).deleteCheckout(
          input.ownerUserId,
          input.checkout.id,
        );
      })
      .catch(async () => {
        await this.retain(attempt);
        throw unknownRemoval();
      });
    await this.release(attempt);
  }

  private async release(attempt: PreparedRemoval): Promise<void> {
    const response = await attempt.session.client
      .releaseWorktreeRemoval(
        { ack: attempt.ack },
        attempt.session.callOptions(),
      )
      .catch(() => {
        throw unknownRemoval();
      });

    if (response.result.case !== 'released') throw unknownRemoval();
  }
}
