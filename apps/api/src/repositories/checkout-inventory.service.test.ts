import { HttpException } from '@nestjs/common';
import { type GitWorktreeListResult } from '@workspace/machine-protocol';

import { type Checkout } from '../db/schema';
import {
  ExecutorGit,
  type ExecutorTarget,
} from '../machines/executor-git.service';
import { type WorkspaceEntryAdmission } from '../tools/permissions/workspace-entry-admission';
import { type PermissionDecision } from '../tools/permissions/types';
import { type CheckoutSummary, CheckoutsService } from './checkouts.service';
import { CheckoutInventoryService } from './checkout-inventory.service';

const MAIN_ID = '0b6f5499-dde4-43cf-89fe-037998a0fe64';
const CHILD_ID = '2b6f5499-dde4-43cf-89fe-037998a0fe64';
const REPOSITORY_ID = '1b6f5499-dde4-43cf-89fe-037998a0fe64';
const MAIN_PATH = 'machine://host-a/srv/repo';
const CHILD_PATH = 'machine://host-a/srv/worktree';

const main: Checkout = {
  id: MAIN_ID,
  ownerUserId: 'owner-a',
  repositoryId: REPOSITORY_ID,
  executorId: 'host-a',
  path: MAIN_PATH,
  kind: 'main',
  parentCheckoutId: null,
  branch: 'main',
  origin: 'registered',
  worktreeBase: null,
  createdAt: new Date('2026-11-30T00:00:00.000Z'),
  updatedAt: new Date('2026-11-30T00:00:00.000Z'),
};

const child: Checkout = {
  ...main,
  id: CHILD_ID,
  path: CHILD_PATH,
  kind: 'worktree',
  parentCheckoutId: MAIN_ID,
  branch: 'feature',
};

const target: ExecutorTarget = {
  executorId: 'host-a',
  machine: 'host-a',
  path: '/srv/repo',
};

const observed: GitWorktreeListResult = {
  status: 'ok',
  mainRoot: MAIN_PATH,
  observedAt: '2026-11-30T12:00:00.000Z',
  expiresAt: '2026-11-30T12:00:05.000Z',
  complete: true,
  worktrees: [
    {
      path: MAIN_PATH,
      branch: 'main',
      head: 'a'.repeat(40),
      locked: false,
      prunable: false,
      pathState: 'present',
    },
    {
      path: CHILD_PATH,
      branch: 'feature',
      head: 'b'.repeat(40),
      locked: true,
      prunable: false,
      pathState: 'present',
    },
    {
      path: 'machine://host-a/srv/discovered',
      branch: null,
      head: null,
      locked: false,
      prunable: true,
      pathState: 'missing',
    },
  ],
};

const allow: PermissionDecision = {
  policyId: 'test-policy',
  decision: 'allow',
  reason: 'matched_allow',
  reference: null,
};

const reject: PermissionDecision = {
  policyId: 'test-policy',
  decision: 'reject',
  reason: 'explicit_reject',
  reference: null,
};

function summary(row: Checkout): CheckoutSummary {
  return { ...row, chatIds: [], leaseChatId: null };
}

function makeService(
  options: {
    readonly rows?: ReadonlyArray<CheckoutSummary>;
    readonly list?: GitWorktreeListResult;
    readonly decide?: (path: string) => PermissionDecision;
  } = {},
) {
  const listCheckouts = vi
    .fn<CheckoutsService['listCheckouts']>()
    .mockResolvedValue([...(options.rows ?? [summary(main), summary(child)])]);

  const checkouts = {
    listCheckouts,
  } satisfies Pick<CheckoutsService, 'listCheckouts'>;

  const canonical = vi.fn().mockResolvedValue(MAIN_PATH);

  const worktreeList = vi
    .fn<ExecutorGit['worktreeList']>()
    .mockResolvedValue(options.list ?? observed);

  const executors = {
    locate: vi.fn().mockReturnValue(target),
    address: vi.fn().mockReturnValue(MAIN_PATH),
    canonical,
    worktreeList,
  } satisfies Pick<
    ExecutorGit,
    'locate' | 'address' | 'canonical' | 'worktreeList'
  >;

  const admission = {
    allowsTool: vi.fn().mockReturnValue(true),
    decide: vi.fn().mockImplementation(options.decide ?? (() => allow)),
  } satisfies Pick<WorkspaceEntryAdmission, 'allowsTool' | 'decide'>;

  return {
    service: new CheckoutInventoryService(checkouts, executors, admission),
    listCheckouts,
    canonical,
    worktreeList,
    admission,
  };
}

async function failureOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) return error.getResponse();
    throw error;
  }

  throw new Error('expected the call to fail');
}

describe('CheckoutInventoryService', () => {
  it('rejects a foreign checkout before any canonicalization or Git call', async () => {
    const { service, canonical, worktreeList } = makeService();

    await expect(
      failureOf(
        service.read('owner-a', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
      ),
    ).resolves.toMatchObject({ statusCode: 404, code: 'not_found' });
    expect(canonical).not.toHaveBeenCalled();
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it('rejects a linked checkout with 422 before any Git call', async () => {
    const { service, canonical, worktreeList } = makeService();

    await expect(
      failureOf(service.read('owner-a', CHILD_ID)),
    ).resolves.toMatchObject({ statusCode: 422, code: 'invalid_path' });
    expect(canonical).not.toHaveBeenCalled();
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it('reconciles registered, absent, and discovered entries without writing rows', async () => {
    const { service, listCheckouts, worktreeList } = makeService({
      list: {
        ...observed,
        worktrees: [observed.worktrees[0], observed.worktrees[2]],
      },
    });

    const result = await service.read('owner-a', MAIN_ID);

    expect(result.main.observation).toEqual({
      state: 'observed',
      path: MAIN_PATH,
      branch: 'main',
      head: 'a'.repeat(40),
      locked: false,
      prunable: false,
      pathState: 'present',
    });
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      kind: 'registered',
      checkout: { id: CHILD_ID },
      observation: { state: 'git_registration_missing' },
    });
    expect(result.entries[1]).toEqual({
      kind: 'discovered',
      observation: {
        state: 'directory_missing',
        path: 'machine://host-a/srv/discovered',
        branch: null,
        head: null,
        locked: false,
        prunable: true,
        pathState: 'missing',
      },
    });
    expect(result.complete).toBe(true);
    expect(listCheckouts).toHaveBeenCalledWith('owner-a');
    expect(worktreeList).toHaveBeenCalledOnce();
  });

  it('redacts a denied observed child while retaining its owner metadata', async () => {
    const { service } = makeService({
      decide: (path) => (path === CHILD_PATH ? reject : allow),
    });

    const result = await service.read('owner-a', MAIN_ID);

    const childEntry = result.entries.find(
      (entry) => entry.kind === 'registered' && entry.checkout.id === CHILD_ID,
    );

    expect(childEntry).toMatchObject({
      kind: 'registered',
      checkout: { id: CHILD_ID, path: CHILD_PATH, chatIds: [] },
      observation: { state: 'permission_denied' },
    });
    expect(
      Object.keys(
        childEntry?.kind === 'registered' ? childEntry.checkout : {},
      ).sort(),
    ).toEqual([
      'chatIds',
      'executorId',
      'id',
      'kind',
      'leaseChatId',
      'parentCheckoutId',
      'path',
      'repositoryId',
    ]);
    expect(result.complete).toBe(false);
  });

  it('retains a denied registered child instead of claiming Git registration missing', async () => {
    const { service } = makeService({
      list: {
        ...observed,
        worktrees: [observed.worktrees[0]],
      },
      decide: (path) => (path === CHILD_PATH ? reject : allow),
    });

    const result = await service.read('owner-a', MAIN_ID);

    const childEntry = result.entries.find(
      (entry) => entry.kind === 'registered' && entry.checkout.id === CHILD_ID,
    );

    expect(childEntry).toMatchObject({
      observation: { state: 'permission_denied' },
    });
    expect(result.complete).toBe(false);
  });

  it('does not expose stale refs for an unknown listed path', async () => {
    const { service } = makeService({
      list: {
        ...observed,
        worktrees: [
          observed.worktrees[0],
          { ...observed.worktrees[1], pathState: 'unknown' },
        ],
      },
    });

    const result = await service.read('owner-a', MAIN_ID);

    const childEntry = result.entries.find(
      (entry) => entry.kind === 'registered' && entry.checkout.id === CHILD_ID,
    );

    expect(childEntry).toMatchObject({
      observation: {
        state: 'unknown',
        path: CHILD_PATH,
        locked: true,
        prunable: false,
        pathState: 'unknown',
      },
    });
    expect(result.complete).toBe(false);
  });

  it('refuses an inventory whose observed main root changes', async () => {
    const { service } = makeService({
      list: { ...observed, mainRoot: 'machine://host-a/srv/other' },
    });

    await expect(
      failureOf(service.read('owner-a', MAIN_ID)),
    ).resolves.toMatchObject({ statusCode: 502, code: 'git_failed' });
  });

  it('refuses the main root before the worktree list when policy denies it', async () => {
    const { service, worktreeList } = makeService({
      decide: () => reject,
    });

    await expect(
      failureOf(service.read('owner-a', MAIN_ID)),
    ).resolves.toMatchObject({ statusCode: 403, code: 'permission_denied' });
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it.each([
    ['busy', 'worktree_inventory_busy', 503],
    ['output_bound', 'worktree_inventory_limit', 502],
  ] as const)(
    'maps a %s daemon result to a typed API failure',
    async (type, code, status) => {
      const { service } = makeService({
        list: { status: 'error', type, stderr: '' },
      });

      await expect(
        failureOf(service.read('owner-a', MAIN_ID)),
      ).resolves.toMatchObject({
        statusCode: status,
        code,
      });
    },
  );
});
