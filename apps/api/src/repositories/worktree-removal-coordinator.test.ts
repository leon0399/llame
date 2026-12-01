import {
  create,
  PrepareWorktreeRemovalResponseSchema,
  ReleaseWorktreeRemovalResponseSchema,
  ExecutionPathFailureReason,
} from '@workspace/machine-protocol';
import { drizzle } from 'drizzle-orm/postgres-js';

import { type Checkout } from '../db/schema';
import { type TenantRunner } from '../db/tenant-db.service';
import { RemovalOperationsRepository } from '../execution-paths/removal-operations.repository';
import { type MachineConnector } from '../machines/machine-connector.service';
import { type ExecutorGit } from '../machines/executor-git.service';
import { asDouble } from '../testing/support';
import * as unregisterFence from './checkout-removal-fence';
import { RepositoriesRepository } from './repositories.repository';
import { WorktreeRemovalCoordinator } from './worktree-removal-coordinator';

const ownerUserId = 'owner';
const instanceId = crypto.randomUUID();
const epoch = crypto.randomUUID();
const evidenceId = crypto.randomUUID();

const checkout = asDouble<Checkout>({
  id: crypto.randomUUID(),
  ownerUserId,
  executorId: 'fixture',
  path: 'machine://fixture/linked',
  kind: 'worktree',
  parentCheckoutId: crypto.randomUUID(),
});

const target = { executorId: 'fixture', machine: 'fixture', path: '/linked' };

function fixture() {
  const events: Array<string> = [];
  const db = drizzle.mock();

  const tenants: TenantRunner = {
    runAs: async (_owner, work) => {
      events.push('transaction');
      const result = await work(db);
      events.push('commit');

      return result;
    },
  };

  const reserve = vi
    .spyOn(RemovalOperationsRepository.prototype, 'reserve')
    .mockImplementation(() => {
      events.push('reserve');

      return Promise.resolve();
    });

  const seal = vi
    .spyOn(RemovalOperationsRepository.prototype, 'seal')
    .mockImplementation(() => {
      events.push('seal');

      return Promise.resolve();
    });

  const record = vi
    .spyOn(RemovalOperationsRepository.prototype, 'recordOutcome')
    .mockImplementation((input) => {
      events.push(input.state);

      return Promise.resolve();
    });

  vi.spyOn(unregisterFence, 'prepareCheckoutUnregister').mockResolvedValue(
    'ready',
  );

  const deleted = vi
    .spyOn(RepositoriesRepository.prototype, 'deleteCheckout')
    .mockImplementation(() => {
      events.push('delete-row');

      return Promise.resolve(true);
    });

  vi.spyOn(RepositoriesRepository.prototype, 'findCheckout').mockResolvedValue(
    asDouble<Checkout>({
      id: checkout.parentCheckoutId,
      kind: 'main',
      path: 'machine://fixture/main',
    }),
  );

  const prepare = vi.fn(() => {
    events.push('prepare');

    return Promise.resolve(
      create(PrepareWorktreeRemovalResponseSchema, {
        result: { case: 'ack', value: { epoch, evidenceId } },
      }),
    );
  });

  const release = vi.fn(() => {
    events.push('release');

    return Promise.resolve(
      create(ReleaseWorktreeRemovalResponseSchema, {
        result: { case: 'released', value: {} },
      }),
    );
  });

  const session = asDouble<
    Awaited<ReturnType<MachineConnector['executionPathsClient']>>
  >({
    instanceId,
    client: {
      prepareWorktreeRemoval: prepare,
      releaseWorktreeRemoval: release,
    },
    callOptions: () => ({}),
  });

  const removeWorktree = vi.fn<ExecutorGit['removeWorktree']>(() => {
    events.push('git');

    return Promise.resolve({ status: 'ok' } as const);
  });

  const worktreeRemovalOutcome = vi
    .fn<ExecutorGit['worktreeRemovalOutcome']>()
    .mockResolvedValue({ status: 'unknown' });

  const inspectWorktreeRemoval = vi
    .fn<ExecutorGit['inspectWorktreeRemoval']>()
    .mockResolvedValue({
      status: 'ok',
      directory: 'present',
      registration: 'present',
    });

  const beforeMutation = vi.fn(() => {
    events.push('policy');

    return Promise.resolve();
  });

  const coordinator = new WorktreeRemovalCoordinator(
    tenants,
    { executionPathsClient: () => Promise.resolve(session) },
    {
      executorPath: () => '/linked',
      removeWorktree,
      worktreeRemovalOutcome,
      inspectWorktreeRemoval,
    },
  );

  const input = { ownerUserId, checkout, target, force: true, beforeMutation };

  return {
    coordinator,
    input,
    events,
    reserve,
    seal,
    record,
    prepare,
    release,
    deleted,
    removeWorktree,
    beforeMutation,
    worktreeRemovalOutcome,
    inspectWorktreeRemoval,
  };
}

afterEach(() => vi.restoreAllMocks());

it('commits pending protection and sealing before Git, then terminal state before release', async () => {
  const fx = fixture();
  await fx.coordinator.remove(fx.input);
  expect(fx.events).toEqual([
    'transaction',
    'reserve',
    'commit',
    'prepare',
    'transaction',
    'seal',
    'commit',
    'transaction',
    'commit',
    'policy',
    'git',
    'transaction',
    'succeeded',
    'delete-row',
    'commit',
    'release',
  ]);
  expect(fx.removeWorktree).toHaveBeenCalledWith(target, checkout.path, {
    operationId: fx.reserve.mock.calls[0]?.[0].id,
    force: true,
    removalGuard: { epoch, evidenceId },
  });
});

it('retains partial failure without releasing protection or deleting metadata', async () => {
  const fx = fixture();
  fx.removeWorktree.mockResolvedValue({
    status: 'error',
    type: 'git_failed',
    stderr: 'failed',
  });
  fx.inspectWorktreeRemoval
    .mockResolvedValueOnce({
      status: 'ok',
      directory: 'present',
      registration: 'present',
    })
    .mockResolvedValueOnce({
      status: 'ok',
      directory: 'present',
      registration: 'missing',
    });
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'Removal incomplete; operator recovery required',
  );
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'incomplete' }),
  );
  expect(fx.release).not.toHaveBeenCalled();
  expect(fx.deleted).not.toHaveBeenCalled();
});

it('refuses a replaced Git registration before dispatching deletion', async () => {
  const fx = fixture();
  fx.inspectWorktreeRemoval.mockResolvedValue({
    status: 'ok',
    directory: 'present',
    registration: 'missing',
  });
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'The worktree registration could not be verified.',
  );
  expect(fx.removeWorktree).not.toHaveBeenCalled();
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'failed' }),
  );
});

it('reads a lost-response receipt without dispatching deletion again', async () => {
  const fx = fixture();
  fx.removeWorktree.mockRejectedValue(new Error('response lost'));
  fx.worktreeRemovalOutcome.mockResolvedValue({ status: 'succeeded' });
  await fx.coordinator.remove(fx.input);
  expect(fx.removeWorktree).toHaveBeenCalledOnce();
  expect(fx.worktreeRemovalOutcome).toHaveBeenCalledOnce();
  expect(fx.deleted).toHaveBeenCalledOnce();
});

it('retains the guard and row if terminal outcome persistence fails', async () => {
  const fx = fixture();
  fx.record.mockImplementation((input) =>
    input.state === 'succeeded'
      ? Promise.reject(new Error('database lost'))
      : Promise.resolve(),
  );
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'Removal outcome unknown; operator recovery required',
  );
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'unknown' }),
  );
  expect(fx.release).not.toHaveBeenCalled();
  expect(fx.deleted).not.toHaveBeenCalled();
});

it.each(['unknown', 'pending'] as const)(
  'retains an unresolved %s receipt without replay',
  async (status) => {
    const fx = fixture();
    fx.removeWorktree.mockRejectedValue(new Error('response lost'));
    fx.worktreeRemovalOutcome.mockResolvedValue({ status });
    await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
      'Removal outcome unknown; operator recovery required',
    );
    expect(fx.removeWorktree).toHaveBeenCalledOnce();
    expect(fx.record).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'unknown' }),
    );
    expect(fx.release).not.toHaveBeenCalled();
  },
);

it('releases an intact worktree after a known failure and preserves its row', async () => {
  const fx = fixture();
  fx.removeWorktree.mockResolvedValue({
    status: 'error',
    type: 'git_failed',
    stderr: 'fixture failure',
  });
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'fixture failure',
  );
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'failed' }),
  );
  expect(fx.release).toHaveBeenCalledOnce();
  expect(fx.deleted).not.toHaveBeenCalled();
});

it('accepts fresh complete absence even when the deletion reported failure', async () => {
  const fx = fixture();
  fx.removeWorktree.mockResolvedValue({
    status: 'error',
    type: 'git_failed',
    stderr: 'fixture failure',
  });
  fx.inspectWorktreeRemoval
    .mockResolvedValueOnce({
      status: 'ok',
      directory: 'present',
      registration: 'present',
    })
    .mockResolvedValueOnce({
      status: 'ok',
      directory: 'missing',
      registration: 'missing',
    });
  await fx.coordinator.remove(fx.input);
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'succeeded' }),
  );
  expect(fx.deleted).toHaveBeenCalledOnce();
});

it('retains a failed deletion when fresh inspection is unavailable', async () => {
  const fx = fixture();
  fx.removeWorktree.mockResolvedValue({
    status: 'error',
    type: 'git_failed',
    stderr: 'fixture failure',
  });
  fx.inspectWorktreeRemoval
    .mockResolvedValueOnce({
      status: 'ok',
      directory: 'present',
      registration: 'present',
    })
    .mockRejectedValueOnce(new Error('inspection lost'));
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'Removal outcome unknown; operator recovery required',
  );
  expect(fx.release).not.toHaveBeenCalled();
  expect(fx.deleted).not.toHaveBeenCalled();
});

it.each([
  ExecutionPathFailureReason.MOUNTED_TARGET,
  ExecutionPathFailureReason.NESTED_MOUNT,
])('refuses mount boundary %s before mutation', async (reason) => {
  const fx = fixture();
  fx.prepare.mockResolvedValue(
    create(PrepareWorktreeRemovalResponseSchema, {
      result: { case: 'failure', value: { reason } },
    }),
  );
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'The worktree contains a mount point.',
  );
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'failed' }),
  );
  expect(fx.removeWorktree).not.toHaveBeenCalled();
  expect(fx.release).not.toHaveBeenCalled();
});

it('retains a malformed preparation acknowledgement without dispatch', async () => {
  const fx = fixture();
  fx.prepare.mockResolvedValue(
    create(PrepareWorktreeRemovalResponseSchema, {
      result: { case: 'ack', value: { epoch: 'invalid', evidenceId } },
    }),
  );
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'Removal outcome unknown; operator recovery required',
  );
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'unknown' }),
  );
  expect(fx.removeWorktree).not.toHaveBeenCalled();
  expect(fx.release).not.toHaveBeenCalled();
});

it('does not contact the daemon when reservation conflicts', async () => {
  const fx = fixture();
  fx.reserve.mockRejectedValue(new Error('protected'));
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'The worktree is protected by active or unresolved work.',
  );
  expect(fx.prepare).not.toHaveBeenCalled();
  expect(fx.removeWorktree).not.toHaveBeenCalled();
});

it('retains the guard and row when a registration acknowledgement is lost', async () => {
  const fx = fixture();
  fx.prepare.mockRejectedValue(new Error('lost'));
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow(
    'Removal outcome unknown; operator recovery required',
  );
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'unknown' }),
  );
  expect(fx.removeWorktree).not.toHaveBeenCalled();
  expect(fx.release).not.toHaveBeenCalled();
  expect(fx.deleted).not.toHaveBeenCalled();
});

it('settles a known pre-effect policy refusal before releasing its guard', async () => {
  const fx = fixture();
  fx.beforeMutation.mockRejectedValue(new Error('dirty'));
  await expect(fx.coordinator.remove(fx.input)).rejects.toThrow('dirty');
  expect(fx.record).toHaveBeenCalledWith(
    expect.objectContaining({ state: 'failed' }),
  );
  expect(fx.removeWorktree).not.toHaveBeenCalled();
  expect(fx.release).toHaveBeenCalledOnce();
  expect(fx.deleted).not.toHaveBeenCalled();
});
