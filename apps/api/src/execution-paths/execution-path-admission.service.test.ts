import {
  create,
  ExecutionPathFailureReason,
  RegisterExecutionPathUseResponseSchema,
  ReleaseExecutionPathUseResponseSchema,
} from '@workspace/machine-protocol';
import { drizzle } from 'drizzle-orm/postgres-js';

import { type ExecutionPathUse } from '../db/schema';
import { type TenantRunner } from '../db/tenant-db.service';
import { type MachineConnector } from '../machines/machine-connector.service';
import { asDouble } from '../testing/support';
import { ExecutionPathAdmissionService } from './execution-path-admission.service';
import { ExecutionPathUsesRepository } from './execution-path-uses.repository';
import { ExecutionPathRootUsesRepository } from './execution-path-root-uses.repository';

const input = {
  ownerUserId: 'owner',
  chatId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
  source: { kind: 'native_attempt', toolCallId: 'call' } as const,
  machineName: 'fixture',
  canonicalPath: '/fixture/file',
  fileOperation: true,
};

const instanceId = crypto.randomUUID();
const epoch = crypto.randomUUID();
const evidenceId = crypto.randomUUID();

function fixture() {
  const events: Array<string> = [];
  const db = drizzle.mock();

  const row = asDouble<ExecutionPathUse>({
    id: crypto.randomUUID(),
    ownerUserId: input.ownerUserId,
    machineName: input.machineName,
    machineInstanceId: instanceId,
    canonicalPath: input.canonicalPath,
  });

  const begin = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'begin')
    .mockImplementation(() => {
      events.push('pending');

      return Promise.resolve(row);
    });

  const admit = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'admit')
    .mockImplementation(() => {
      events.push('admitted');

      return Promise.resolve(row);
    });

  const unknown = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'markUnknown')
    .mockResolvedValue(row);

  const settled = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'settle')
    .mockResolvedValue(row);

  const register = vi.fn(() => {
    events.push('register');

    return Promise.resolve(
      create(RegisterExecutionPathUseResponseSchema, {
        result: { case: 'ack', value: { epoch, evidenceId } },
      }),
    );
  });

  const release = vi.fn(() => {
    events.push('release');

    return create(ReleaseExecutionPathUseResponseSchema, {
      result: { case: 'released', value: {} },
    });
  });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId,
    client: {
      registerExecutionPathUse: register,
      releaseExecutionPathUse: release,
    },
    callOptions: () => ({}),
  });

  const tenants: TenantRunner = {
    runAs: async (_owner, work) => {
      events.push('transaction');
      const result = await work(db);
      events.push('commit');

      return result;
    },
  };

  const service = new ExecutionPathAdmissionService(tenants, {
    executionPathsClient: () => Promise.resolve(session),
  });

  return {
    service,
    events,
    begin,
    admit,
    unknown,
    settled,
    register,
    release,
    row,
    db,
    tenants,
  };
}

afterEach(() => vi.restoreAllMocks());

it('commits durable protection before registration and acknowledgement before returning', async () => {
  const fx = fixture();
  await fx.service.admit(input);
  expect(fx.events).toEqual([
    'transaction',
    'pending',
    'commit',
    'register',
    'transaction',
    'admitted',
    'commit',
  ]);
  expect(fx.begin).toHaveBeenCalledWith(
    expect.objectContaining({
      machineInstanceId: instanceId,
      canonicalPath: input.canonicalPath,
    }),
  );
  expect(fx.admit).toHaveBeenCalledWith({
    ownerUserId: input.ownerUserId,
    useId: fx.row.id,
    machineName: input.machineName,
    machineInstanceId: instanceId,
    daemonEpoch: epoch,
    evidenceId,
  });
});

it('retains protection when registration acknowledgement is lost', async () => {
  const fx = fixture();
  fx.register.mockRejectedValue(new Error('transport lost'));
  await expect(fx.service.admit(input)).rejects.toThrow('transport lost');
  expect(fx.unknown).toHaveBeenCalledWith({
    ownerUserId: input.ownerUserId,
    useId: fx.row.id,
  });
  expect(fx.admit).not.toHaveBeenCalled();
  expect(fx.settled).not.toHaveBeenCalled();
});

it('retains malformed acknowledgement without exposing its contents', async () => {
  const fx = fixture();
  fx.register.mockResolvedValue(
    create(RegisterExecutionPathUseResponseSchema, {
      result: { case: 'ack', value: { epoch: '/private/fixture', evidenceId } },
    }),
  );
  await expect(fx.service.admit(input)).rejects.toThrow(
    'The execution path conflicts with protected work.',
  );
  expect(fx.unknown).toHaveBeenCalled();
  expect(fx.admit).not.toHaveBeenCalled();
});

it('commits confirmed settlement before releasing daemon evidence', async () => {
  const fx = fixture();
  const handle = await fx.service.admit(input);
  fx.events.length = 0;
  await fx.service.settleConfirmed(handle);
  expect(fx.events).toEqual(['transaction', 'commit', 'release']);
  expect(fx.settled).toHaveBeenCalledWith({
    ownerUserId: input.ownerUserId,
    useId: fx.row.id,
  });
  expect(fx.release).toHaveBeenCalledWith({ ack: { epoch, evidenceId } }, {});
});

it('keeps daemon evidence when settlement cannot commit', async () => {
  const fx = fixture();
  const handle = await fx.service.admit(input);
  fx.settled.mockRejectedValue(new Error('database lost'));
  await expect(fx.service.settleConfirmed(handle)).rejects.toThrow(
    'database lost',
  );
  expect(fx.release).not.toHaveBeenCalled();
});

it('releases an already-settled use without trying to settle it again', async () => {
  const fx = fixture();

  const confirmed = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'confirmedHandle')
    .mockResolvedValue(undefined);

  const settled = vi
    .spyOn(ExecutionPathUsesRepository.prototype, 'settledHandle')
    .mockResolvedValue({
      useId: 'settled-use',
      ownerUserId: input.ownerUserId,
      machineName: input.machineName,
      machineInstanceId: instanceId,
      ack: { epoch, evidenceId },
    });

  await fx.service.settleConfirmedByUse({
    ownerUserId: input.ownerUserId,
    useId: 'settled-use',
  });

  expect(confirmed).toHaveBeenCalledWith(input.ownerUserId, 'settled-use');
  expect(settled).toHaveBeenCalledWith(input.ownerUserId, 'settled-use');
  expect(fx.settled).not.toHaveBeenCalled();
  expect(fx.release).toHaveBeenCalledWith({ ack: { epoch, evidenceId } }, {});
});

it('retries private release after the first terminal settlement attempt fails', async () => {
  const fx = fixture();

  const admitted = {
    useId: 'settled-use',
    ownerUserId: input.ownerUserId,
    machineName: input.machineName,
    machineInstanceId: instanceId,
    ack: { epoch, evidenceId },
  };

  vi.spyOn(ExecutionPathUsesRepository.prototype, 'confirmedHandle')
    .mockResolvedValueOnce(admitted)
    .mockResolvedValue(undefined);
  vi.spyOn(
    ExecutionPathUsesRepository.prototype,
    'settledHandle',
  ).mockResolvedValue(admitted);
  fx.release
    .mockRejectedValueOnce(new Error('release transport lost'))
    .mockResolvedValue(
      create(ReleaseExecutionPathUseResponseSchema, {
        result: { case: 'released', value: {} },
      }),
    );

  await expect(
    fx.service.settleConfirmedByUse({
      ownerUserId: input.ownerUserId,
      useId: 'settled-use',
    }),
  ).rejects.toThrow('release transport lost');

  await expect(
    fx.service.settleConfirmedByUse({
      ownerUserId: input.ownerUserId,
      useId: 'settled-use',
    }),
  ).resolves.toBeUndefined();
  expect(fx.settled).toHaveBeenCalledOnce();
  expect(fx.release).toHaveBeenCalledTimes(2);
});

it('does not infer completion from a pending or unacknowledged use', async () => {
  const fx = fixture();
  vi.spyOn(
    ExecutionPathUsesRepository.prototype,
    'confirmedHandle',
  ).mockResolvedValue(undefined);
  vi.spyOn(
    ExecutionPathUsesRepository.prototype,
    'settledHandle',
  ).mockResolvedValue(undefined);

  await expect(
    fx.service.settleConfirmedByUse({
      ownerUserId: input.ownerUserId,
      useId: 'pending-use',
    }),
  ).rejects.toThrow('The execution path conflicts with protected work.');
  expect(fx.release).not.toHaveBeenCalled();
});

it.each([
  ExecutionPathFailureReason.STALE_EPOCH,
  ExecutionPathFailureReason.USE_NOT_FOUND,
])('treats a missing settled daemon use as released (%s)', async (reason) => {
  const fx = fixture();
  fx.release.mockResolvedValue(
    create(ReleaseExecutionPathUseResponseSchema, {
      result: { case: 'failure', value: { reason } },
    }),
  );

  await expect(
    fx.service.releaseSettled({
      useId: 'settled-use',
      ownerUserId: input.ownerUserId,
      machineName: input.machineName,
      machineInstanceId: instanceId,
      ack: { epoch, evidenceId },
    }),
  ).resolves.toBeUndefined();
});

it('retains the Chat fence on an unrelated settled-release failure', async () => {
  const fx = fixture();
  fx.release.mockResolvedValue(
    create(ReleaseExecutionPathUseResponseSchema, {
      result: {
        case: 'failure',
        value: { reason: ExecutionPathFailureReason.BUSY },
      },
    }),
  );

  await expect(
    fx.service.releaseSettled({
      useId: 'settled-use',
      ownerUserId: input.ownerUserId,
      machineName: input.machineName,
      machineInstanceId: instanceId,
      ack: { epoch, evidenceId },
    }),
  ).rejects.toThrow('The execution path conflicts with protected work.');
});

it('fails closed before pending insertion when no trusted Machine binding exists', async () => {
  const fx = fixture();

  const service = new ExecutionPathAdmissionService(
    fx.tenants,
    { executionPathsClient: () => Promise.reject(new Error('unused')) },
    { findInstanceId: () => Promise.resolve(undefined) },
  );

  await expect(service.beginPendingInTransaction(fx.db, input)).rejects.toThrow(
    'The execution path conflicts with protected work.',
  );
  expect(fx.begin).not.toHaveBeenCalled();
});

it('admits a durable pending root by its existing use id', async () => {
  const fx = fixture();

  const pending = asDouble<ExecutionPathUse>({
    ...fx.row,
    id: 'root-use',
    kind: 'run_root',
    state: 'pending',
    canonicalPath: '/fixture/workspace',
  });

  vi.spyOn(
    ExecutionPathRootUsesRepository.prototype,
    'findActive',
  ).mockResolvedValue({ use: pending, chatId: input.chatId });

  await fx.service.admitPendingForRun({
    ownerUserId: input.ownerUserId,
    runId: input.runId,
  });

  expect(fx.register).toHaveBeenCalledWith(
    {
      useId: 'root-use',
      path: '/fixture/workspace',
      fileOperation: false,
    },
    {},
  );
  expect(fx.admit).toHaveBeenCalledWith({
    ownerUserId: input.ownerUserId,
    useId: 'root-use',
    machineName: input.machineName,
    machineInstanceId: instanceId,
    daemonEpoch: epoch,
    evidenceId,
  });
});

it('settles only admitted Run-root uses after terminal completion', async () => {
  const fx = fixture();
  vi.spyOn(
    ExecutionPathRootUsesRepository.prototype,
    'listAdmitted',
  ).mockResolvedValue(['root-use']);

  const settle = vi
    .spyOn(fx.service, 'settleConfirmedByUse')
    .mockResolvedValue(undefined);

  await fx.service.settleConfirmedRunRoots({
    ownerUserId: input.ownerUserId,
    runId: input.runId,
  });

  expect(settle).toHaveBeenCalledWith({
    ownerUserId: input.ownerUserId,
    useId: 'root-use',
  });
});
