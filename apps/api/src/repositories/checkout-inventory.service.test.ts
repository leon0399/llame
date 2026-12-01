import { getEventListeners } from 'node:events';
import { HttpException } from '@nestjs/common';
import { type GitWorktreeListResult } from '@workspace/machine-protocol';

import { type Checkout } from '../db/schema';
import {
  ExecutorGit,
  type ExecutorTarget,
} from '../machines/executor-git.service';
import { ExecutorGitError } from '../machines/executor-git-error';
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
      canonicalPath: MAIN_PATH,
      branch: 'main',
      head: 'a'.repeat(40),
      locked: false,
      prunable: false,
      pathState: 'present',
    },
    {
      path: CHILD_PATH,
      canonicalPath: CHILD_PATH,
      branch: 'feature',
      head: 'b'.repeat(40),
      locked: true,
      prunable: false,
      pathState: 'present',
    },
    {
      path: 'machine://host-a/srv/discovered',
      canonicalPath: 'machine://host-a/srv/discovered',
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
  return { ...row, chatIds: [], leaseChatId: null, removalState: null };
}

function makeService(
  options: {
    readonly rows?: ReadonlyArray<CheckoutSummary>;
    readonly list?: GitWorktreeListResult;
    readonly decide?: (path: string) => PermissionDecision;
    readonly allowsTool?: boolean;
    readonly canonical?: ExecutorGit['canonical'];
    readonly worktreeList?: ExecutorGit['worktreeList'];
  } = {},
) {
  const listCheckouts = vi
    .fn<CheckoutsService['listCheckouts']>()
    .mockResolvedValue([...(options.rows ?? [summary(main), summary(child)])]);

  const checkouts = {
    listCheckouts,
  } satisfies Pick<CheckoutsService, 'listCheckouts'>;

  const canonical = vi
    .fn<ExecutorGit['canonical']>()
    .mockImplementation(
      options.canonical ?? (() => Promise.resolve(MAIN_PATH)),
    );

  const worktreeList = vi
    .fn<ExecutorGit['worktreeList']>()
    .mockImplementation(
      options.worktreeList ?? (() => Promise.resolve(options.list ?? observed)),
    );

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
    allowsTool: vi.fn().mockReturnValue(options.allowsTool ?? true),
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
  it('accepts an uppercase checkout UUID for an owner-owned main checkout', async () => {
    const { service } = makeService();

    const result = await service.read('owner-a', MAIN_ID.toUpperCase());

    expect(result.main.checkout.id).toBe(MAIN_ID);
  });

  it('keeps an uppercase foreign checkout UUID at the not-found boundary', async () => {
    const { service } = makeService();

    await expect(
      failureOf(
        service.read('owner-a', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'),
      ),
    ).resolves.toMatchObject({ statusCode: 404, code: 'not_found' });
  });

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

    await expect(failureOf(service.read('owner-a', CHILD_ID))).resolves.toEqual(
      {
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'invalid_path',
        message: 'A linked checkout does not own a worktree inventory.',
      },
    );
    expect(canonical).not.toHaveBeenCalled();
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it('keeps only worktrees whose parent is the selected main checkout', async () => {
    const otherMainId = '4b6f5499-dde4-43cf-89fe-037998a0fe64';
    const otherChildId = '5b6f5499-dde4-43cf-89fe-037998a0fe64';

    const otherMain: Checkout = {
      ...main,
      id: otherMainId,
      path: 'machine://host-a/srv/other-repository',
    };

    const otherChild: Checkout = {
      ...child,
      id: otherChildId,
      path: 'machine://host-a/srv/other-worktree',
      parentCheckoutId: otherMainId,
    };

    const { service } = makeService({
      rows: [
        summary(main),
        summary(child),
        summary(otherMain),
        summary(otherChild),
      ],
    });

    const result = await service.read('owner-a', MAIN_ID);

    expect(
      result.entries
        .filter((entry) => entry.kind === 'registered')
        .map((entry) => entry.checkout.id),
    ).toEqual([CHILD_ID]);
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

  it.each([
    ['observed', observed.worktrees[1]],
    ['directory_missing', observed.worktrees[2]],
  ] as const)(
    'retains an authorized unregistered %s entry as discovered',
    async (state, entry) => {
      const { service } = makeService({
        rows: [summary(main)],
        list: {
          ...observed,
          worktrees: [observed.worktrees[0], entry],
        },
      });

      const result = await service.read('owner-a', MAIN_ID);

      expect(result.entries).toEqual([
        {
          kind: 'discovered',
          observation: {
            state,
            path: entry.path,
            branch: entry.branch,
            head: entry.head,
            locked: entry.locked,
            prunable: entry.prunable,
            pathState: entry.pathState,
          },
        },
      ]);
      expect(result.complete).toBe(true);
    },
  );

  it.each(['listed path', 'canonical path'] as const)(
    'omits an unauthorized unregistered entry denied by its %s and marks the snapshot partial',
    async (deniedField) => {
      const listedPath = 'machine://host-a/srv/hidden-alias';
      const canonicalPath = 'machine://host-a/srv/hidden-private';

      const discovered = {
        ...observed.worktrees[2],
        path: listedPath,
        canonicalPath,
      };

      const deniedPath =
        deniedField === 'listed path' ? listedPath : canonicalPath;

      const { service } = makeService({
        rows: [summary(main)],
        list: {
          ...observed,
          worktrees: [observed.worktrees[0], discovered],
        },
        decide: (path) => (path === deniedPath ? reject : allow),
      });

      const result = await service.read('owner-a', MAIN_ID);

      expect(result.entries).toEqual([]);
      expect(result.complete).toBe(false);
    },
  );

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
      'removalState',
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

  it.each([false, true])(
    'finalizes omitted-row permissions before absence claims (denied first: %s)',
    async (deniedFirst) => {
      const allowedChild: Checkout = {
        ...child,
        id: '3b6f5499-dde4-43cf-89fe-037998a0fe64',
        path: 'machine://host-a/srv/other-worktree',
      };

      const children = deniedFirst
        ? [child, allowedChild]
        : [allowedChild, child];

      const { service } = makeService({
        rows: [summary(main), ...children.map(summary)],
        list: { ...observed, worktrees: [observed.worktrees[0]] },
        decide: (path) => (path === CHILD_PATH ? reject : allow),
      });

      const result = await service.read('owner-a', MAIN_ID);

      expect(result.complete).toBe(false);
      expect(
        result.entries.find(
          (entry) =>
            entry.kind === 'registered' &&
            entry.checkout.id === allowedChild.id,
        ),
      ).toMatchObject({ observation: { state: 'unknown' } });
      expect(
        result.entries.find(
          (entry) =>
            entry.kind === 'registered' && entry.checkout.id === CHILD_ID,
        ),
      ).toMatchObject({ observation: { state: 'permission_denied' } });
    },
  );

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

    expect(childEntry?.kind).toBe('registered');

    if (childEntry?.kind !== 'registered') return;

    expect(childEntry.observation).toEqual({
      state: 'unknown',
      path: CHILD_PATH,
      locked: true,
      prunable: false,
      pathState: 'unknown',
    });
    expect(result.complete).toBe(false);
  });

  it('refuses an inventory whose observed main root changes', async () => {
    const { service } = makeService({
      list: { ...observed, mainRoot: 'machine://host-a/srv/other' },
    });

    await expect(failureOf(service.read('owner-a', MAIN_ID))).resolves.toEqual({
      statusCode: 502,
      error: 'Bad Gateway',
      code: 'git_failed',
      message:
        'The Git worktree inventory root changed while it was being read.',
    });
  });

  it('refuses a canonical root change before listing worktrees', async () => {
    const canonical = vi
      .fn<ExecutorGit['canonical']>()
      .mockResolvedValue('machine://host-a/srv/other');

    const { service, worktreeList } = makeService({ canonical });

    await expect(failureOf(service.read('owner-a', MAIN_ID))).resolves.toEqual({
      statusCode: 502,
      error: 'Bad Gateway',
      code: 'git_failed',
      message:
        'The registered main checkout root changed while it was being read.',
    });
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it('checks a changed canonical root against policy before listing worktrees', async () => {
    const canonicalPath = 'machine://host-a/srv/private/root';

    const canonical = vi
      .fn<ExecutorGit['canonical']>()
      .mockResolvedValue(canonicalPath);

    const { service, worktreeList } = makeService({
      canonical,
      decide: (path) => (path === canonicalPath ? reject : allow),
    });

    await expect(failureOf(service.read('owner-a', MAIN_ID))).resolves.toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'permission_denied',
      message: 'The host access policy does not allow this path.',
    });
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', []],
    [
      'children-only',
      [
        {
          ...observed.worktrees[1],
          path: 'machine://host-a/srv/other',
          canonicalPath: 'machine://host-a/srv/other',
        },
      ],
    ],
    [
      'wrong-main',
      [
        {
          ...observed.worktrees[0],
          path: 'machine://host-a/srv/other',
          canonicalPath: 'machine://host-a/srv/other',
        },
      ],
    ],
    [
      'path-mismatch-only',
      [
        {
          ...observed.worktrees[0],
          path: 'machine://host-a/srv/other',
          canonicalPath: MAIN_PATH,
        },
      ],
    ],
    [
      'canonical-path-mismatch-only',
      [
        {
          ...observed.worktrees[0],
          path: MAIN_PATH,
          canonicalPath: 'machine://host-a/srv/other',
        },
      ],
    ],
    [
      'missing-main-directory',
      [{ ...observed.worktrees[0], pathState: 'missing' as const }],
    ],
  ] as const)(
    'rejects a %s inventory without a verified main entry',
    async (_label, worktrees) => {
      const { service } = makeService({
        list: { ...observed, worktrees },
      });

      await expect(
        failureOf(service.read('owner-a', MAIN_ID)),
      ).resolves.toEqual({
        statusCode: 502,
        error: 'Bad Gateway',
        code: 'git_failed',
        message: 'The worktree inventory failed on the Machine.',
      });
    },
  );

  it('refuses the main root before the worktree list when policy denies it', async () => {
    const { service, worktreeList } = makeService({
      decide: () => reject,
    });

    await expect(failureOf(service.read('owner-a', MAIN_ID))).resolves.toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'permission_denied',
      message: 'The host access policy does not allow this path.',
    });
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it('refuses the whole tool before canonicalization when the tool is not allowed', async () => {
    const { service, canonical, worktreeList } = makeService({
      allowsTool: false,
    });

    await expect(failureOf(service.read('owner-a', MAIN_ID))).resolves.toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'tool_not_allowed',
      message:
        'enter_workspace is not in tools.allowed, so this path may not be inspected.',
    });
    expect(canonical).not.toHaveBeenCalled();
    expect(worktreeList).not.toHaveBeenCalled();
  });

  it('fails closed when the observed main root becomes denied during reconciliation', async () => {
    let denyMain = false;

    const { service } = makeService({
      decide: (path) => {
        return path === MAIN_PATH && denyMain ? reject : allow;
      },
      worktreeList: vi.fn().mockImplementation(() => {
        denyMain = true;

        return Promise.resolve(observed);
      }),
    });

    await expect(failureOf(service.read('owner-a', MAIN_ID))).resolves.toEqual({
      statusCode: 403,
      error: 'Forbidden',
      code: 'permission_denied',
      message: 'The host access policy does not allow this path.',
    });
  });

  it('keeps unmatched registered rows unknown for a partial snapshot', async () => {
    const { service } = makeService({
      list: {
        ...observed,
        complete: false,
        worktrees: [observed.worktrees[0]],
      },
    });

    const result = await service.read('owner-a', MAIN_ID);

    expect(result.entries[0]).toMatchObject({
      checkout: { id: CHILD_ID },
      observation: { state: 'unknown' },
    });
    expect(result.complete).toBe(false);
  });

  it('makes a filtered snapshot partial and never claims absent rows missing', async () => {
    const otherChild: Checkout = {
      ...child,
      id: '3b6f5499-dde4-43cf-89fe-037998a0fe64',
      path: 'machine://host-a/srv/other-worktree',
    };

    const { service } = makeService({
      rows: [summary(main), summary(child), summary(otherChild)],
      list: {
        ...observed,
        worktrees: [observed.worktrees[0], observed.worktrees[1]],
      },
      decide: (path) => (path === CHILD_PATH ? reject : allow),
    });

    const result = await service.read('owner-a', MAIN_ID);

    const denied = result.entries.find(
      (entry) => entry.kind === 'registered' && entry.checkout.id === CHILD_ID,
    );

    const absent = result.entries.find(
      (entry) =>
        entry.kind === 'registered' && entry.checkout.id === otherChild.id,
    );

    expect(denied).toMatchObject({
      observation: { state: 'permission_denied' },
    });
    expect(absent).toMatchObject({ observation: { state: 'unknown' } });
    expect(result.complete).toBe(false);
  });

  it('denies a canonical alias while retaining only owned metadata', async () => {
    const aliasPath = 'machine://host-a/srv/alias/work';
    const canonicalPath = 'machine://host-a/srv/private/work';

    const aliasChild: Checkout = {
      ...child,
      path: aliasPath,
    };

    const aliasEntry = {
      ...observed.worktrees[1],
      path: aliasPath,
      canonicalPath,
    };

    const { service } = makeService({
      rows: [summary(main), summary(aliasChild)],
      list: { ...observed, worktrees: [observed.worktrees[0], aliasEntry] },
      decide: (path) => (path === canonicalPath ? reject : allow),
    });

    const result = await service.read('owner-a', MAIN_ID);

    const alias = result.entries.find(
      (entry) =>
        entry.kind === 'registered' && entry.checkout.id === aliasChild.id,
    );

    expect(alias).toMatchObject({
      checkout: { id: aliasChild.id, path: aliasPath },
      observation: { state: 'permission_denied' },
    });
    expect(result.complete).toBe(false);
    expect(result.entries).toHaveLength(1);
  });

  it('denies a listed alias before checking its authorized canonical path', async () => {
    const aliasPath = 'machine://host-a/srv/private/alias';
    const canonicalPath = 'machine://host-a/srv/allowed/work';
    const aliasChild: Checkout = { ...child, path: aliasPath };

    const aliasEntry = {
      ...observed.worktrees[1],
      path: aliasPath,
      canonicalPath,
      pathState: 'missing' as const,
    };

    const { service } = makeService({
      rows: [summary(main), summary(aliasChild)],
      list: { ...observed, worktrees: [observed.worktrees[0], aliasEntry] },
      decide: (path) => (path === aliasPath ? reject : allow),
    });

    const result = await service.read('owner-a', MAIN_ID);

    expect(result.entries).toMatchObject([
      {
        kind: 'registered',
        checkout: { id: aliasChild.id },
        observation: { state: 'permission_denied' },
      },
    ]);
    expect(result.complete).toBe(false);
  });

  it('matches a missing registered row by listed path, not canonical ancestor', async () => {
    const listedPath = 'machine://host-a/srv/alias/work';
    const canonicalPath = 'machine://host-a/srv/private/work';
    const aliasChild: Checkout = { ...child, path: listedPath };

    const missingEntry = {
      ...observed.worktrees[1],
      path: listedPath,
      canonicalPath,
      pathState: 'missing' as const,
    };

    const { service } = makeService({
      rows: [summary(main), summary(aliasChild)],
      list: { ...observed, worktrees: [observed.worktrees[0], missingEntry] },
    });

    const result = await service.read('owner-a', MAIN_ID);

    const alias = result.entries.find(
      (entry) =>
        entry.kind === 'registered' && entry.checkout.id === aliasChild.id,
    );

    expect(alias).toMatchObject({
      checkout: { id: aliasChild.id, path: listedPath },
      observation: { state: 'directory_missing', path: listedPath },
    });
  });

  it('matches a stale missing path by its unique canonical registered row', async () => {
    const listedPath = 'machine://host-a/srv/alias/missing-worktree';
    const canonicalPath = CHILD_PATH;

    const missingEntry = {
      ...observed.worktrees[1],
      path: listedPath,
      canonicalPath,
      pathState: 'missing' as const,
    };

    const { service } = makeService({
      list: { ...observed, worktrees: [observed.worktrees[0], missingEntry] },
    });

    const result = await service.read('owner-a', MAIN_ID);

    expect(result.complete).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      kind: 'registered',
      checkout: { id: CHILD_ID },
      observation: {
        state: 'directory_missing',
        path: listedPath,
        branch: 'feature',
        head: 'b'.repeat(40),
        locked: true,
        prunable: false,
        pathState: 'missing',
      },
    });
    expect(result.entries.some((entry) => entry.kind === 'discovered')).toBe(
      false,
    );
  });

  it('cancels the shared Git RPC when the caller aborts', async () => {
    let rpcAborted = false;

    const worktreeList = vi
      .fn<ExecutorGit['worktreeList']>()
      .mockImplementation(
        (_target, _address, options = {}) =>
          new Promise<GitWorktreeListResult>((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => {
                rpcAborted = true;
                reject(new Error('aborted'));
              },
              { once: true },
            );
          }),
      );

    const caller = new AbortController();

    const { service } = makeService({ worktreeList });

    const pending = service.read('owner-a', MAIN_ID, {
      signal: caller.signal,
    });

    await vi.waitFor(() => expect(worktreeList).toHaveBeenCalledOnce());
    caller.abort(new Error('client disconnected'));

    await expect(pending).rejects.toMatchObject({
      message: 'The request was aborted.',
    });
    expect(rpcAborted).toBe(true);
  });

  it('rejects an already-aborted caller without waiting for the deadline', async () => {
    const caller = new AbortController();
    caller.abort(new Error('client disconnected'));
    const { service } = makeService();

    await expect(
      service.read('owner-a', MAIN_ID, { signal: caller.signal }),
    ).rejects.toMatchObject({ message: 'The request was aborted.' });
  });

  it('passes the remaining end-to-end budget to each Git RPC', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const seen: Array<number | undefined> = [];

    const canonical = vi
      .fn<ExecutorGit['canonical']>()
      .mockImplementation((_target, _address, options = {}) => {
        seen.push(options.budgetMs);

        return new Promise<string>((resolve) => {
          setTimeout(() => resolve(MAIN_PATH), 100);
        });
      });

    const worktreeList = vi
      .fn<ExecutorGit['worktreeList']>()
      .mockImplementation((_target, _address, options = {}) => {
        seen.push(options.budgetMs);

        return Promise.resolve(observed);
      });

    try {
      const { service } = makeService({ canonical, worktreeList });
      const pending = service.read('owner-a', MAIN_ID);

      await vi.advanceTimersByTimeAsync(100);
      await pending;

      expect(seen).toEqual([5000, 4900]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cleans the deadline timer and caller abort listener after a successful read', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();

    try {
      const { service } = makeService();

      await service.read('owner-a', MAIN_ID, { signal: caller.signal });

      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds canonicalization by the five-second end-to-end deadline', async () => {
    vi.useFakeTimers();

    try {
      const seen: Array<{
        readonly signal?: AbortSignal;
        readonly budgetMs?: number;
      }> = [];

      const canonical = vi
        .fn<ExecutorGit['canonical']>()
        .mockImplementation((_target, _address, options = {}) => {
          seen.push(options);

          return new Promise<string>((_resolve, reject) => {
            options.signal?.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            );
          });
        });

      const { service } = makeService({ canonical });
      const pending = failureOf(service.read('owner-a', MAIN_ID));

      await vi.advanceTimersByTimeAsync(0);
      expect(canonical).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);

      await expect(pending).resolves.toMatchObject({
        statusCode: 502,
        code: 'git_failed',
        message:
          'The Git worktree inventory exceeded its five-second deadline.',
      });
      expect(seen[0]?.budgetMs).toBeLessThanOrEqual(5000);
      expect(seen[0]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['busy', 'worktree_inventory_busy', 503],
    ['output_bound', 'worktree_inventory_limit', 502],
    ['git_failed', 'git_failed', 502],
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
        message:
          type === 'busy'
            ? 'The Machine is already serving its worktree listing limit.'
            : type === 'output_bound'
              ? 'The worktree inventory exceeded its result limit.'
              : 'The worktree inventory failed on the Machine.',
      });
    },
  );

  it.each([
    [
      'machine_unavailable',
      503,
      'machine_unavailable',
      'The Machine is unavailable.',
    ],
    [
      'machine_update_required',
      503,
      'machine_update_required',
      'The Machine daemon requires an update.',
    ],
    [
      'path_not_registered',
      403,
      'permission_denied',
      'The host access policy does not allow this path.',
    ],
  ] as const)(
    'maps %s with a fixed redacted message',
    async (errorCode, statusCode, responseCode, message) => {
      const canonical = vi
        .fn<ExecutorGit['canonical']>()
        .mockRejectedValue(
          new ExecutorGitError(errorCode, 'secret /srv/private/path'),
        );

      const { service } = makeService({ canonical });

      await expect(
        failureOf(service.read('owner-a', MAIN_ID)),
      ).resolves.toEqual({
        statusCode,
        error: statusCode === 403 ? 'Forbidden' : 'Service Unavailable',
        code: responseCode,
        message,
      });
    },
  );
});
