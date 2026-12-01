import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ExecutionPathFailureReason } from '@workspace/machine-protocol';

import {
  TenantDbService,
  type Db,
  type TenantRunner,
} from '../db/tenant-db.service';
import { MachineBindingsRepository } from '../machines/machine-bindings.repository';
import { MachineConnector } from '../machines/machine-connector.service';
import {
  type BeginExecutionPathUseInput,
  ExecutionPathUsesRepository,
  ExecutionPathConflictError,
  type SettledExecutionPathHandle,
} from './execution-path-uses.repository';
import { ExecutionPathRootUsesRepository } from './execution-path-root-uses.repository';

export type ExecutionPathAdmissionInput = Omit<
  BeginExecutionPathUseInput,
  'id' | 'machineInstanceId'
> & { readonly fileOperation: boolean };

const acknowledgementSchema = z.object({
  epoch: z.uuid(),
  evidenceId: z.uuid(),
});

type PathSession = Awaited<
  ReturnType<MachineConnector['executionPathsClient']>
>;

export type AdmittedExecutionPath = {
  readonly useId: string;
  readonly ownerUserId: string;
  readonly machineName: string;
  readonly machineInstanceId: string;
  readonly ack: z.infer<typeof acknowledgementSchema>;
};

@Injectable()
export class ExecutionPathAdmissionService {
  constructor(
    @Inject(TenantDbService)
    private readonly tenants: TenantRunner,
    @Inject(MachineConnector)
    private readonly machines: Pick<MachineConnector, 'executionPathsClient'>,
    @Optional()
    @Inject(MachineBindingsRepository)
    private readonly bindings?: Pick<
      MachineBindingsRepository,
      'findInstanceId'
    >,
  ) {}

  async admit(
    input: ExecutionPathAdmissionInput,
  ): Promise<AdmittedExecutionPath> {
    const session = await this.machines.executionPathsClient(input.machineName);

    const pending = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).begin({
        ...input,
        id: randomUUID(),
        machineInstanceId: session.instanceId,
      }),
    );

    try {
      return await this.admitRegistered(input, session, pending.id);
    } catch (error) {
      // If this write also fails, the committed pending/admitted row remains protective.
      await this.markUnknown({
        ownerUserId: input.ownerUserId,
        useId: pending.id,
      }).catch(() => undefined);
      throw error;
    }
  }

  async admitChatCreation(input: {
    readonly ownerUserId: string;
    readonly chatId: string;
    readonly machineName: string;
    readonly canonicalPath: string;
    readonly fileOperation: boolean;
  }): Promise<AdmittedExecutionPath> {
    const session = await this.machines.executionPathsClient(input.machineName);

    const pending = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).beginChatCreation({
        id: randomUUID(),
        ownerUserId: input.ownerUserId,
        chatId: input.chatId,
        machineName: input.machineName,
        machineInstanceId: session.instanceId,
        canonicalPath: input.canonicalPath,
      }),
    );

    const admission: ExecutionPathAdmissionInput = {
      ...input,
      runId: null,
      source: { kind: 'chat_creation' },
    };

    try {
      return await this.admitRegistered(admission, session, pending.id);
    } catch (error) {
      await this.markUnknown({
        ownerUserId: input.ownerUserId,
        useId: pending.id,
      }).catch(() => undefined);
      throw error;
    }
  }

  async beginPendingInTransaction(
    tx: Db,
    input: ExecutionPathAdmissionInput,
  ): Promise<{ readonly id: string }> {
    const machineInstanceId = await this.bindings?.findInstanceId(
      input.machineName,
    );

    if (machineInstanceId === undefined) throw new ExecutionPathConflictError();

    const pending = await new ExecutionPathUsesRepository(tx).begin({
      id: randomUUID(),
      ownerUserId: input.ownerUserId,
      chatId: input.chatId,
      runId: input.runId,
      source: input.source,
      machineName: input.machineName,
      machineInstanceId,
      canonicalPath: input.canonicalPath,
    });

    return { id: pending.id };
  }

  async admitExistingPending(
    input: ExecutionPathAdmissionInput & { readonly useId: string },
  ): Promise<AdmittedExecutionPath> {
    const session = await this.machines.executionPathsClient(input.machineName);

    try {
      return await this.admitRegistered(input, session, input.useId);
    } catch (error) {
      await this.markUnknown({
        ownerUserId: input.ownerUserId,
        useId: input.useId,
      }).catch(() => undefined);
      throw error;
    }
  }

  async admitPendingForRun(input: {
    readonly ownerUserId: string;
    readonly runId: string;
  }): Promise<void> {
    const located = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathRootUsesRepository(tx).findActive(
        input.ownerUserId,
        input.runId,
      ),
    );

    if (located === undefined) {
      const bound = await this.tenants.runAs(input.ownerUserId, (tx) =>
        new ExecutionPathRootUsesRepository(tx).hasBoundMachineRoot(
          input.ownerUserId,
          input.runId,
        ),
      );

      if (bound) throw new ExecutionPathConflictError();

      return;
    }

    if (located.use.state === 'admitted') return;

    if (located.use.state !== 'pending') throw new ExecutionPathConflictError();

    await this.admitExistingPending({
      ownerUserId: input.ownerUserId,
      chatId: located.chatId,
      runId: input.runId,
      source: { kind: 'run_root' },
      machineName: located.use.machineName,
      canonicalPath: located.use.canonicalPath,
      fileOperation: false,
      useId: located.use.id,
    });
  }

  private async register(
    session: PathSession,
    useId: string,
    input: ExecutionPathAdmissionInput,
  ) {
    const response = await session.client.registerExecutionPathUse(
      { useId, path: input.canonicalPath, fileOperation: input.fileOperation },
      session.callOptions(),
    );

    if (response.result.case === 'failure') {
      // An explicit registration refusal confirms no effect was admitted.
      await this.tenants.runAs(input.ownerUserId, (tx) =>
        new ExecutionPathUsesRepository(tx).settle({
          ownerUserId: input.ownerUserId,
          useId,
        }),
      );
      throw new ExecutionPathConflictError();
    }

    if (response.result.case !== 'ack') throw new ExecutionPathConflictError();

    const acknowledgement = acknowledgementSchema.safeParse(
      response.result.value,
    );

    if (!acknowledgement.success) throw new ExecutionPathConflictError();

    return acknowledgement.data;
  }

  private async admitRegistered(
    input: ExecutionPathAdmissionInput,
    session: PathSession,
    useId: string,
  ): Promise<AdmittedExecutionPath> {
    const ack = await this.register(session, useId, input);
    await this.tenants.runAs(input.ownerUserId, (tx) => {
      const uses = new ExecutionPathUsesRepository(tx);

      const acknowledgement = {
        ownerUserId: input.ownerUserId,
        useId,
        machineName: input.machineName,
        machineInstanceId: session.instanceId,
        daemonEpoch: ack.epoch,
        evidenceId: ack.evidenceId,
      };

      return input.source.kind === 'chat_creation'
        ? uses.admitChatCreation(acknowledgement)
        : uses.admit(acknowledgement);
    });

    return {
      useId,
      ownerUserId: input.ownerUserId,
      machineName: input.machineName,
      machineInstanceId: session.instanceId,
      ack,
    };
  }

  async markUnknown(
    input: Pick<AdmittedExecutionPath, 'ownerUserId' | 'useId'>,
  ): Promise<void> {
    await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).markUnknown(input),
    );
  }

  async settleConfirmed(handle: AdmittedExecutionPath): Promise<void> {
    const settled = await this.tenants.runAs(handle.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).settle({
        ownerUserId: handle.ownerUserId,
        useId: handle.useId,
      }),
    );

    if (!settled) throw new ExecutionPathConflictError();

    const session = await this.machines.executionPathsClient(
      handle.machineName,
    );

    if (session.instanceId !== handle.machineInstanceId)
      throw new ExecutionPathConflictError();

    const result = await session.client.releaseExecutionPathUse(
      { ack: handle.ack },
      session.callOptions(),
    );

    if (result.result.case !== 'released')
      throw new ExecutionPathConflictError();
  }

  async promoteExisting(
    handle: Pick<AdmittedExecutionPath, 'ownerUserId' | 'useId'>,
    jobId: string,
  ): Promise<void> {
    await this.tenants.runAs(handle.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).promoteToBackground({
        ownerUserId: handle.ownerUserId,
        useId: handle.useId,
        jobId,
      }),
    );
  }

  async promoteExistingInTransaction(
    tx: Db,
    input: Pick<AdmittedExecutionPath, 'ownerUserId' | 'useId'>,
    jobId: string,
  ): Promise<void> {
    await new ExecutionPathUsesRepository(tx).promoteToBackground({
      ownerUserId: input.ownerUserId,
      useId: input.useId,
      jobId,
    });
  }

  /**
   * Settle only after the caller has a non-LOST executor completion proof.
   * An unknown row is valid here because that proof is outside the DB state;
   * pending or unacknowledged rows remain protected.
   */
  async settleConfirmedByUse(
    input: Pick<AdmittedExecutionPath, 'ownerUserId' | 'useId'>,
  ): Promise<void> {
    const handle = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).confirmedHandle(
        input.ownerUserId,
        input.useId,
      ),
    );

    if (handle !== undefined) {
      await this.settleConfirmed(handle);

      return;
    }

    const settled = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathUsesRepository(tx).settledHandle(
        input.ownerUserId,
        input.useId,
      ),
    );

    if (settled === undefined) throw new ExecutionPathConflictError();

    await this.releaseSettled(settled);
  }

  async releaseSettled(handle: SettledExecutionPathHandle): Promise<void> {
    if (handle.ack === null) return;

    const session = await this.machines.executionPathsClient(
      handle.machineName,
    );

    if (session.instanceId !== handle.machineInstanceId)
      throw new ExecutionPathConflictError();

    const result = await session.client.releaseExecutionPathUse(
      { ack: handle.ack },
      session.callOptions(),
    );

    if (result.result.case === 'released') return;

    if (
      result.result.case === 'failure' &&
      (result.result.value.reason === ExecutionPathFailureReason.STALE_EPOCH ||
        result.result.value.reason === ExecutionPathFailureReason.USE_NOT_FOUND)
    )
      return;

    throw new ExecutionPathConflictError();
  }

  async settleConfirmedRunRoots(input: {
    readonly ownerUserId: string;
    readonly runId: string;
  }): Promise<void> {
    const useIds = await this.tenants.runAs(input.ownerUserId, (tx) =>
      new ExecutionPathRootUsesRepository(tx).listAdmitted(
        input.ownerUserId,
        input.runId,
      ),
    );

    for (const useId of useIds) {
      await this.settleConfirmedByUse({
        ownerUserId: input.ownerUserId,
        useId,
      }).catch(() => undefined);
    }
  }
}
