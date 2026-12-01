import { drizzle } from 'drizzle-orm/postgres-js';
import { JobState, LostCause } from '@workspace/machine-protocol';

import {
  type ChatJob,
  type Chat,
  type ChatCreationAttempt,
  type Checkout,
  type CheckoutRemovalOperation,
  type ExecutionPathUse,
  type Run,
} from '../../db/schema';
import { type Db, TenantDbService } from '../../db/tenant-db.service';
import { asDouble } from '../../testing/support';
import { MachineBindingsRepository } from '../../machines/machine-bindings.repository';
import { MachineConnector } from '../../machines/machine-connector.service';
import { ExecutorGit } from '../../machines/executor-git.service';
import { ExecutionPathUsesRepository } from '../../execution-paths/execution-path-uses.repository';
import { OperatorRecoveryRepository } from './operator-recovery.repository';
import { type RecoveryCommand } from './cli-commands';
import {
  OperatorRecoveryService,
  type RecoveryDependencies,
} from './recovery.service';

function queryResult<T>(rows: Array<T>) {
  const terminal = Promise.resolve(rows);
  const chain = () => terminal;

  return Object.assign(terminal, {
    from: chain,
    where: chain,
    limit: chain,
    orderBy: chain,
    for: chain,
    set: chain,
    returning: chain,
  });
}

function dependencies(
  owner: string,
  db: Db,
  bindings: Pick<MachineBindingsRepository, 'findInstanceId'> = {
    findInstanceId: vi.fn().mockResolvedValue('instance'),
  },
  owners: Pick<OperatorRecoveryRepository, 'findOwner'> = {
    findOwner: vi.fn().mockResolvedValue(owner),
  },
): RecoveryDependencies {
  return {
    tenantDb: asDouble<TenantDbService>({
      runAs: <T>(_owner: string, work: (tx: Db) => Promise<T>) => work(db),
    }),
    owners: asDouble<OperatorRecoveryRepository>(owners),
    bindings,
    machines: asDouble<MachineConnector>({}),
    executors: asDouble<ExecutorGit>({}),
  };
}

it('refuses recovery when the exact private record has no owner', async () => {
  const service = new OperatorRecoveryService({
    tenantDb: asDouble<TenantDbService>({}),
    owners: asDouble<OperatorRecoveryRepository>({
      findOwner: vi.fn().mockResolvedValue(undefined),
    }),
    bindings: asDouble<MachineBindingsRepository>({}),
    machines: asDouble<MachineConnector>({}),
    executors: asDouble<ExecutorGit>({}),
  });

  await expect(
    service.recover(
      {
        kind: 'removal',
        id: crypto.randomUUID(),
        confirmedQuiescent: true,
      },
      'operator',
    ),
  ).rejects.toThrow('Recovery record not found.');
});

it('refuses removal while the daemon receipt remains pending', async () => {
  const operation = asDouble<CheckoutRemovalOperation>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    checkoutId: 'checkout',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    state: 'pending',
    canonicalPath: 'machine://fixture/target',
    force: false,
  });

  const checkout = asDouble<Checkout>({
    id: 'checkout',
    parentCheckoutId: 'parent',
    path: 'machine://fixture/target',
  });

  const parent = asDouble<Checkout>({
    id: 'parent',
    path: 'machine://fixture/main',
  });

  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[operation], [checkout], [parent]];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  const releaseWorktreeRemoval = vi.fn();

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseWorktreeRemoval },
  });

  const executionPathsClient = vi.fn().mockResolvedValue(session);

  const worktreeRemovalOutcome = vi
    .fn()
    .mockResolvedValue({ status: 'pending' });

  const inspectWorktreeRemoval = vi.fn();

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({ executionPathsClient }),
    executors: asDouble<ExecutorGit>({
      worktreeRemovalOutcome,
      inspectWorktreeRemoval,
    }),
  });

  await expect(
    service.recover(
      { kind: 'removal', id: operation.id, confirmedQuiescent: true },
      'operator',
    ),
  ).rejects.toThrow('Recovery could not prove a terminal removal outcome.');
  expect(executionPathsClient).toHaveBeenCalledOnce();
  expect(worktreeRemovalOutcome).toHaveBeenCalledOnce();
  expect(inspectWorktreeRemoval).not.toHaveBeenCalled();
  expect(releaseWorktreeRemoval).not.toHaveBeenCalled();
});

it('resolves an unknown receipt as a failed removal when state is intact', async () => {
  const operation = asDouble<CheckoutRemovalOperation>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    checkoutId: 'checkout',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    state: 'unknown',
    canonicalPath: 'machine://fixture/target',
    force: false,
    daemonEpoch: crypto.randomUUID(),
    evidenceId: crypto.randomUUID(),
  });

  const checkout = asDouble<Checkout>({
    id: 'checkout',
    parentCheckoutId: 'parent',
    path: 'machine://fixture/target',
  });

  const parent = asDouble<Checkout>({
    id: 'parent',
    path: 'machine://fixture/main',
  });

  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[operation], [checkout], [parent]];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  const update = vi
    .spyOn(db, 'update')
    .mockImplementation(() => asDouble(queryResult([{ id: operation.id }])));

  const releaseWorktreeRemoval = vi.fn().mockResolvedValue({
    result: { case: 'released', value: {} },
  });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseWorktreeRemoval },
  });

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient: vi.fn().mockResolvedValue(session),
    }),
    executors: asDouble<ExecutorGit>({
      worktreeRemovalOutcome: vi.fn().mockResolvedValue({ status: 'unknown' }),
      inspectWorktreeRemoval: vi.fn().mockResolvedValue({
        status: 'ok',
        directory: 'present',
        registration: 'present',
      }),
    }),
  });

  await expect(
    service.recover(
      { kind: 'removal', id: operation.id, confirmedQuiescent: true },
      'operator',
    ),
  ).resolves.toBeUndefined();
  expect(update).toHaveBeenCalledOnce();
  expect(releaseWorktreeRemoval).toHaveBeenCalledOnce();
});

it('resolves a durable pending removal after restart when both states are absent', async () => {
  const operation = asDouble<CheckoutRemovalOperation>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    checkoutId: 'checkout',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    state: 'pending',
    canonicalPath: 'machine://fixture/target',
    force: false,
    daemonEpoch: crypto.randomUUID(),
    evidenceId: crypto.randomUUID(),
  });

  const checkout = asDouble<Checkout>({
    id: 'checkout',
    parentCheckoutId: 'parent',
    path: 'machine://fixture/target',
  });

  const parent = asDouble<Checkout>({
    id: 'parent',
    path: 'machine://fixture/main',
  });

  const db = drizzle.mock();

  const rows: Array<Array<unknown>> = [
    [operation],
    [checkout],
    [parent],
    [checkout],
    [],
  ];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  vi.spyOn(db, 'update').mockImplementation(() =>
    asDouble(queryResult([{ id: operation.id }])),
  );

  const deleteCheckout = vi
    .spyOn(db, 'delete')
    .mockImplementation(() => asDouble(queryResult([{ id: checkout.id }])));

  const releaseWorktreeRemoval = vi.fn().mockResolvedValue({
    result: { case: 'released', value: {} },
  });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseWorktreeRemoval },
  });

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient: vi.fn().mockResolvedValue(session),
    }),
    executors: asDouble<ExecutorGit>({
      worktreeRemovalOutcome: vi.fn().mockResolvedValue({ status: 'unknown' }),
      inspectWorktreeRemoval: vi.fn().mockResolvedValue({
        status: 'ok',
        directory: 'missing',
        registration: 'missing',
      }),
    }),
  });

  await expect(
    service.recover(
      { kind: 'removal', id: operation.id, confirmedQuiescent: true },
      'operator',
    ),
  ).resolves.toBeUndefined();
  expect(deleteCheckout).toHaveBeenCalledOnce();
  expect(releaseWorktreeRemoval).toHaveBeenCalledOnce();
});

it('refuses a removal when the bound Machine identity differs', async () => {
  const operation = asDouble<CheckoutRemovalOperation>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    checkoutId: 'checkout',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    state: 'unknown',
    canonicalPath: 'machine://fixture/target',
    force: false,
  });

  const checkout = asDouble<Checkout>({
    id: 'checkout',
    parentCheckoutId: 'parent',
    path: 'machine://fixture/target',
  });

  const parent = asDouble<Checkout>({
    id: 'parent',
    path: 'machine://fixture/main',
  });

  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[operation], [checkout], [parent]];
  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );
  const executionPathsClient = vi.fn();

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db, {
      findInstanceId: vi.fn().mockResolvedValue('other-instance'),
    }),
    machines: asDouble<MachineConnector>({ executionPathsClient }),
  });

  await expect(
    service.recover(
      { kind: 'removal', id: operation.id, confirmedQuiescent: true },
      'operator',
    ),
  ).rejects.toThrow('Machine identity does not match.');
  expect(executionPathsClient).not.toHaveBeenCalled();
});

it('retains protection when the removal inspection is partial', async () => {
  const operation = asDouble<CheckoutRemovalOperation>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    checkoutId: 'checkout',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    state: 'unknown',
    canonicalPath: 'machine://fixture/target',
    force: false,
  });

  const checkout = asDouble<Checkout>({
    id: 'checkout',
    parentCheckoutId: 'parent',
    path: 'machine://fixture/target',
  });

  const parent = asDouble<Checkout>({
    id: 'parent',
    path: 'machine://fixture/main',
  });

  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[operation], [checkout], [parent]];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  const update = vi
    .spyOn(db, 'update')
    .mockImplementation(() => asDouble(queryResult([{ id: operation.id }])));

  const releaseWorktreeRemoval = vi.fn();

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseWorktreeRemoval },
  });

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient: vi.fn().mockResolvedValue(session),
    }),
    executors: asDouble<ExecutorGit>({
      worktreeRemovalOutcome: vi
        .fn()
        .mockResolvedValue({ status: 'succeeded' }),
      inspectWorktreeRemoval: vi.fn().mockResolvedValue({
        status: 'ok',
        directory: 'missing',
        registration: 'present',
      }),
    }),
  });

  await expect(
    service.recover(
      { kind: 'removal', id: operation.id, confirmedQuiescent: true },
      'operator',
    ),
  ).rejects.toThrow(
    'Recovery found inconsistent worktree state; protection remains.',
  );
  expect(update).toHaveBeenCalledOnce();
  expect(releaseWorktreeRemoval).not.toHaveBeenCalled();
});

it('retries private release for an already-terminal removal', async () => {
  const operation = asDouble<CheckoutRemovalOperation>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    checkoutId: null,
    machineName: 'fixture',
    machineInstanceId: 'instance',
    state: 'failed',
    daemonEpoch: crypto.randomUUID(),
    evidenceId: crypto.randomUUID(),
  });

  const db = drizzle.mock();
  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult([operation])),
  );

  vi.spyOn(db, 'update').mockImplementation(() =>
    asDouble(queryResult([{ id: operation.id }])),
  );

  const release = vi
    .fn()
    .mockRejectedValueOnce(new Error('daemon unavailable'))
    .mockResolvedValueOnce({ result: { case: 'released', value: {} } });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseWorktreeRemoval: release },
  });

  const worktreeRemovalOutcome = vi.fn();
  const inspectWorktreeRemoval = vi.fn();

  const executors = asDouble<ExecutorGit>({
    worktreeRemovalOutcome,
    inspectWorktreeRemoval,
  });

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient: vi.fn().mockResolvedValue(session),
    }),
    executors,
  });

  const command = {
    kind: 'removal',
    id: operation.id,
    confirmedQuiescent: true,
  } satisfies RecoveryCommand;

  await expect(service.recover(command, 'operator')).rejects.toThrow(
    'daemon unavailable',
  );
  await expect(service.recover(command, 'operator')).resolves.toBeUndefined();
  expect(release).toHaveBeenCalledTimes(2);
  expect(worktreeRemovalOutcome).not.toHaveBeenCalled();
  expect(inspectWorktreeRemoval).not.toHaveBeenCalled();
});

it('retries private release for an already-settled path use', async () => {
  const use = asDouble<ExecutionPathUse>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    runId: crypto.randomUUID(),
    chatId: null,
    kind: 'run_root',
    state: 'settled',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    daemonEpoch: crypto.randomUUID(),
    evidenceId: crypto.randomUUID(),
  });

  const run = asDouble<Run>({
    id: use.runId,
    chatId: crypto.randomUUID(),
    status: 'completed',
  });

  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[use], [run], [], [use], [run], []];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  vi.spyOn(db, 'update').mockImplementation(() =>
    asDouble(queryResult([{ id: use.id }])),
  );

  const release = vi
    .fn()
    .mockRejectedValueOnce(new Error('daemon unavailable'))
    .mockResolvedValueOnce({ result: { case: 'released', value: {} } });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseExecutionPathUse: release },
  });

  const executionPathsClient = vi.fn().mockResolvedValue(session);
  const jobsClient = vi.fn();

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient,
      jobsClient,
    }),
  });

  const command = {
    kind: 'use',
    id: use.id,
    confirmedQuiescent: true,
  } satisfies RecoveryCommand;

  await expect(service.recover(command, 'operator')).rejects.toThrow(
    'daemon unavailable',
  );
  await expect(service.recover(command, 'operator')).resolves.toBeUndefined();
  expect(release).toHaveBeenCalledTimes(2);
  expect(executionPathsClient).toHaveBeenCalledTimes(2);
  expect(jobsClient).not.toHaveBeenCalled();
});

const recoverableUseStates: ReadonlyArray<'pending' | 'admitted'> = [
  'pending',
  'admitted',
];

it.each(recoverableUseStates)(
  'resolves a %s path use after terminal job reconciliation',
  async (state) => {
    const use = asDouble<ExecutionPathUse>({
      id: crypto.randomUUID(),
      ownerUserId: 'owner',
      runId: crypto.randomUUID(),
      chatId: null,
      kind: 'run_root',
      state,
      machineName: 'fixture',
      machineInstanceId: 'instance',
      daemonEpoch: crypto.randomUUID(),
      evidenceId: crypto.randomUUID(),
    });

    const run = asDouble<Run>({
      id: use.runId,
      chatId: crypto.randomUUID(),
      status: 'completed',
    });

    const job = asDouble<ChatJob>({
      id: crypto.randomUUID(),
      chatId: run.chatId,
      ownerUserId: 'owner',
      runId: run.id,
      executionPathUseId: use.id,
      daemonJobId: 'job-1',
      state: 'running',
    });

    const db = drizzle.mock();
    const rows: Array<Array<unknown>> = [[use], [run], [job]];

    vi.spyOn(db, 'select').mockImplementation(() =>
      asDouble(queryResult(rows.shift() ?? [])),
    );

    vi.spyOn(db, 'update').mockImplementation(() =>
      asDouble(queryResult([{ id: use.id }])),
    );

    const settle = vi
      .spyOn(ExecutionPathUsesRepository.prototype, 'settle')
      .mockResolvedValue({ ...use, state: 'settled' });

    const getJob = vi.fn().mockResolvedValue({
      job: { state: JobState.SUCCEEDED },
    });

    const jobsClient = vi.fn().mockResolvedValue(
      asDouble<Awaited<ReturnType<MachineConnector['jobsClient']>>>({
        instanceId: 'instance',
        callOptions: () => ({}),
        client: { getJob },
      }),
    );

    const releaseExecutionPathUse = vi.fn().mockResolvedValue({
      result: { case: 'released', value: {} },
    });

    const executionPathsClient = vi.fn().mockResolvedValue(
      asDouble<Awaited<ReturnType<MachineConnector['executionPathsClient']>>>({
        instanceId: 'instance',
        callOptions: () => ({}),
        client: { releaseExecutionPathUse },
      }),
    );

    const service = new OperatorRecoveryService({
      ...dependencies('owner', db),
      machines: asDouble<MachineConnector>({
        executionPathsClient,
        jobsClient,
      }),
    });

    await expect(
      service.recover(
        { kind: 'use', id: use.id, confirmedQuiescent: true },
        'operator',
      ),
    ).resolves.toBeUndefined();
    expect(settle).toHaveBeenCalledOnce();
    expect(getJob).toHaveBeenCalledOnce();
    expect(releaseExecutionPathUse).toHaveBeenCalledOnce();

    settle.mockRestore();
  },
);

it('refuses chat_creation recovery without a recorded worktree attempt', async () => {
  const use = asDouble<ExecutionPathUse>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    runId: null,
    chatId: crypto.randomUUID(),
    kind: 'chat_creation',
    state: 'unknown',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    canonicalPath: '/target',
  });

  const chat = asDouble<Chat>({ id: use.chatId, ownerUserId: 'owner' });
  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[use], [chat], [{ attempts: [] }]];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: {},
  });

  const inspectWorktreeRemoval = vi.fn();

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient: vi.fn().mockResolvedValue(session),
    }),
    executors: asDouble<ExecutorGit>({
      executorPath: vi.fn(),
      inspectWorktreeRemoval,
    }),
  });

  await expect(
    service.recover(
      { kind: 'use', id: use.id, confirmedQuiescent: true },
      'operator',
    ),
  ).rejects.toThrow('Recovery could not verify the creation audit.');
  expect(inspectWorktreeRemoval).not.toHaveBeenCalled();
});

it('reconciles an attested chat_creation use under its Chat and Machine fences', async () => {
  const use = asDouble<ExecutionPathUse>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    runId: null,
    chatId: crypto.randomUUID(),
    kind: 'chat_creation',
    state: 'unknown',
    machineName: 'fixture',
    machineInstanceId: 'instance',
    canonicalPath: '/target',
    daemonEpoch: crypto.randomUUID(),
    evidenceId: crypto.randomUUID(),
  });

  const chat = asDouble<Chat>({ id: use.chatId, ownerUserId: 'owner' });

  const attempt = asDouble<ChatCreationAttempt>({
    createdAt: new Date().toISOString(),
    decisions: [
      { path: 'machine://fixture/main', decision: { decision: 'allow' } },
    ],
    worktreeDirectory: 'machine://fixture/target',
  });

  const db = drizzle.mock();

  const rows: Array<Array<unknown>> = [
    [use],
    [chat],
    [{ attempts: [attempt] }],
    [chat],
    [],
  ];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );
  vi.spyOn(db, 'execute').mockResolvedValue([{ locked: true }]);
  vi.spyOn(db, 'update').mockImplementation(() =>
    asDouble(queryResult([{ id: use.id }])),
  );

  const settle = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'settle')
    .mockResolvedValue({ ...use, state: 'settled' });

  const releaseExecutionPathUse = vi.fn().mockResolvedValue({
    result: { case: 'released', value: {} },
  });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId: 'instance',
    callOptions: () => ({}),
    client: { releaseExecutionPathUse },
  });

  const executorPath = vi.fn().mockReturnValue('/target');

  const inspectWorktreeRemoval = vi.fn().mockResolvedValue({
    status: 'ok',
    directory: 'present',
    registration: 'present',
  });

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient: vi.fn().mockResolvedValue(session),
    }),
    executors: asDouble<ExecutorGit>({
      executorPath,
      inspectWorktreeRemoval,
    }),
  });

  await expect(
    service.recover(
      { kind: 'use', id: use.id, confirmedQuiescent: true },
      'operator',
    ),
  ).resolves.toBeUndefined();
  expect(executorPath).toHaveBeenCalledOnce();
  expect(inspectWorktreeRemoval).toHaveBeenCalledOnce();
  expect(settle).toHaveBeenCalledOnce();
  expect(releaseExecutionPathUse).toHaveBeenCalledOnce();

  settle.mockRestore();
});

it('refuses a path use when a linked job lost cancellation proof', async () => {
  const use = asDouble<ExecutionPathUse>({
    id: crypto.randomUUID(),
    ownerUserId: 'owner',
    runId: crypto.randomUUID(),
    chatId: null,
    kind: 'run_root',
    state: 'unknown',
    machineName: 'fixture',
    machineInstanceId: 'instance',
  });

  const run = asDouble<Run>({
    id: use.runId,
    chatId: crypto.randomUUID(),
    status: 'completed',
  });

  const job = asDouble<ChatJob>({
    id: crypto.randomUUID(),
    chatId: run.chatId,
    ownerUserId: 'owner',
    runId: run.id,
    executionPathUseId: use.id,
    daemonJobId: 'job-1',
    state: 'running',
  });

  const db = drizzle.mock();
  const rows: Array<Array<unknown>> = [[use], [run], [job]];

  vi.spyOn(db, 'select').mockImplementation(() =>
    asDouble(queryResult(rows.shift() ?? [])),
  );

  const getJob = vi.fn().mockResolvedValue({
    job: {
      state: JobState.LOST,
      lostCause: LostCause.CANCEL_UNPROVED,
    },
  });

  const jobsClient = vi.fn().mockResolvedValue(
    asDouble<Awaited<ReturnType<MachineConnector['jobsClient']>>>({
      instanceId: 'instance',
      callOptions: () => ({}),
      client: { getJob },
    }),
  );

  const executionPathsClient = vi.fn();

  const service = new OperatorRecoveryService({
    ...dependencies('owner', db),
    machines: asDouble<MachineConnector>({
      executionPathsClient,
      jobsClient,
    }),
  });

  await expect(
    service.recover(
      { kind: 'use', id: use.id, confirmedQuiescent: true },
      'operator',
    ),
  ).rejects.toThrow('Recovery could not prove Machine quiescence.');
  expect(getJob).toHaveBeenCalledTimes(1);
  expect(executionPathsClient).not.toHaveBeenCalled();
});
