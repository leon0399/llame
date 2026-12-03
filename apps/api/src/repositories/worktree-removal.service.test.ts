import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HttpException } from '@nestjs/common';
import { isRecord, isString } from '@workspace/runtime-safety';
import { drizzle } from 'drizzle-orm/postgres-js';
import { type Mock } from 'vitest';

import { type Checkout } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { type SteadConfig } from '../instance-config/stead-config';
import { BUILT_IN_DEFAULTS } from '../instance-config/stead-config-defaults';
import { ExecutorGit } from '../machines/executor-git.service';
import { MachineConnector } from '../machines/machine-connector.service';
import { CheckoutRemovalRepository } from './checkout-removal.repository';
import { RepositoriesRepository } from './repositories.repository';
import { createProtocolPeer } from '../testing/machine-protocol-peer';
import { machineFilesConnector } from '../testing/machine-files-peer';
import { compileToolPermissionMap } from '../tools/permissions/compile-permissions';
import { type PermissionGroup } from '../tools/permissions/types';
import { WorkspaceEntryAdmission } from '../tools/permissions/workspace-entry-admission';
import { WorktreeRemovalService } from './worktree-removal.service';

/*
 * Owner-initiated worktree removal (openspec `repositories` "Worktree removal is
 * owner-initiated and guarded"): each refusal keeps the directory and the row,
 * and only a clean removal with a provable base takes both away.
 *
 * The fixture is a real clone with a real worktree, so the dirty flag, the
 * upstream, the ahead count, and `git worktree remove` are git's own answers.
 */

for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'])
  .toString()
  .split('\n')) {
  if (name !== '') delete process.env[name];
}

const CREATED_AT = new Date('2026-10-24T00:00:00.000Z');

const created: Array<string> = [];
const parentRepositories = new Map<string, string>();
const connectors: Array<MachineConnector> = [];

afterEach(() => {
  vi.restoreAllMocks();

  for (const connector of connectors.splice(0)) connector.onModuleDestroy();

  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }

  parentRepositories.clear();
});

function tempDirectory(prefix = 'worktree-removal-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  created.push(directory);

  return directory;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

/** One clone with a commit, in a directory of its own. */
function clone(): string {
  const directory = join(tempDirectory(), 'stead');
  mkdirSync(directory);
  runGit(directory, ['init', '--quiet', '--initial-branch=main', '.']);
  runGit(directory, ['config', 'user.name', 'stead tests']);
  runGit(directory, ['config', 'user.email', 'stead@test.invalid']);
  runGit(directory, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(directory, 'README.md'), 'readme\n');
  runGit(directory, ['add', 'README.md']);
  runGit(directory, ['commit', '--quiet', '--message', 'first']);

  return directory;
}

/** One worktree at `directory`, on `branch`, with its head returned. */
function worktree(source: string, branch: string) {
  const directory = join(tempDirectory(), branch.replaceAll('/', '-'));
  runGit(source, ['worktree', 'add', '--quiet', '-b', branch, directory]);

  parentRepositories.set(
    `machine://${MACHINE}${directory}`,
    `machine://${MACHINE}${source}`,
  );

  return { directory, head: runGit(directory, ['rev-parse', 'HEAD']).trim() };
}

/**
 * A clone whose own config asks for a file-system monitor and a checkout hook,
 * each of which writes `marker` when it runs. Every git call the executor makes
 * disables both, so the marker proves whether one started.
 */
function hostile(repository: string): string {
  const marker = join(tempDirectory('worktree-marker-'), 'ran');
  const script = `#!/bin/sh\n: > '${marker}'\n`;
  const hooks = tempDirectory('worktree-hooks-');
  writeFileSync(join(hooks, 'post-checkout'), script);
  chmodSync(join(hooks, 'post-checkout'), 0o755);
  const monitor = tempDirectory('worktree-monitor-');
  writeFileSync(join(monitor, 'fsmonitor.sh'), script);
  chmodSync(join(monitor, 'fsmonitor.sh'), 0o755);
  runGit(repository, ['config', 'core.hooksPath', hooks]);
  runGit(repository, [
    'config',
    'core.fsmonitor',
    join(monitor, 'fsmonitor.sh'),
  ]);

  return marker;
}

const MACHINE = 'worktree-host';

/** The canonical locator of one host path on the removal Machine. */
const at = (path: string): string => `machine://${MACHINE}${path}`;

/** One connector over the host Machine, torn down after the test. */
function connectorOf(): MachineConnector {
  const connector = machineFilesConnector({
    name: MACHINE,
    roots: [tmpdir()],
  });

  connectors.push(connector);

  return connector;
}

function executors(): ExecutorGit {
  return new ExecutorGit(connectorOf());
}

function configWith(tools: Partial<SteadConfig['tools']> = {}): SteadConfig {
  return {
    ...BUILT_IN_DEFAULTS,
    tools: {
      ...BUILT_IN_DEFAULTS.tools,
      allowed: ['enter_workspace'],
      ...tools,
    },
  };
}

type RemovalUnderTest = {
  readonly removal: WorktreeRemovalService;
  readonly deleteCheckout: Mock;
  readonly findLease: Mock;
  readonly activeWork: Mock;
};

function service(
  options: {
    readonly config?: SteadConfig;
    readonly executors?: ExecutorGit;
    readonly group?: PermissionGroup;
  } = {},
): RemovalUnderTest {
  const db: Db = drizzle.mock();

  const runner = {
    runAs: async <T>(_userId: string, operation: (tx: Db) => Promise<T>) =>
      operation(db),
  };

  // SAFETY: this service only calls `runAs`, which the stub supplies; the real
  // class opens a transaction and sets the RLS identity a unit test cannot.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  const tenantDb = runner as never;

  vi.spyOn(
    CheckoutRemovalRepository.prototype,
    'lockCheckout',
  ).mockImplementation((owner, id) =>
    new RepositoriesRepository(db).findCheckout(owner, id),
  );
  vi.spyOn(
    CheckoutRemovalRepository.prototype,
    'lockCheckoutChats',
  ).mockResolvedValue(['chat-1']);

  vi.spyOn(
    CheckoutRemovalRepository.prototype,
    'parentPath',
  ).mockImplementation((_owner, checkout) =>
    Promise.resolve(parentRepositories.get(checkout.path) ?? at('/repo')),
  );

  const config = options.config ?? configWith();

  const admission = new WorkspaceEntryAdmission(
    { config },
    connectorOf(),
    compileToolPermissionMap(
      { enter_workspace: options.group ?? { allow: true } },
      'removal-test',
    ),
  );

  return {
    removal: new WorktreeRemovalService(
      tenantDb,
      admission,
      options.executors ?? executors(),
    ),
    deleteCheckout: vi
      .spyOn(RepositoriesRepository.prototype, 'deleteCheckout')
      .mockResolvedValue(true),
    activeWork: vi
      .spyOn(CheckoutRemovalRepository.prototype, 'hasActiveCheckoutWork')
      .mockResolvedValue(false),
    findLease: vi
      .spyOn(RepositoriesRepository.prototype, 'findLease')
      .mockResolvedValue(undefined),
  };
}

/** One worktree row of this owner. */
function checkoutRow(directory: string): Checkout {
  return {
    id: 'checkout-1',
    ownerUserId: 'owner-1',
    repositoryId: 'repo-1',
    executorId: MACHINE,
    path: at(directory),
    kind: 'worktree',
    parentCheckoutId: 'main-1',
    branch: 'stead/x',
    origin: 'created',
    worktreeBase: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

/** The most important row a route reads first. */
function rowOf(row: Checkout | undefined): void {
  vi.spyOn(RepositoriesRepository.prototype, 'findCheckout').mockResolvedValue(
    row,
  );
}

/** The typed failure one removal answered, as its code, status, and message. */
async function failureOf(promise: Promise<void>): Promise<{
  readonly code: string;
  readonly status: number;
  readonly message: string;
}> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    const body: unknown = error.getResponse();
    const code = isRecord(body) ? body['code'] : undefined;
    const message = isRecord(body) ? body['message'] : undefined;

    if (!isString(code) || !isString(message)) throw error;

    return { code, status: error.getStatus(), message };
  }

  throw new Error('The removal resolved instead of failing.');
}

describe('WorktreeRemovalService', () => {
  it('removes a clean worktree with an upstream and keeps its branch', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    const remove = vi.spyOn(executorsOf, 'removeWorktree');
    const { removal, deleteCheckout } = service({ executors: executorsOf });

    await expect(
      removal.remove('owner-1', 'checkout-1'),
    ).resolves.toBeUndefined();

    expect(existsSync(directory)).toBe(false);
    expect(remove).toHaveBeenCalledOnce();
    expect(deleteCheckout).toHaveBeenCalledWith('owner-1', 'checkout-1');
    expect(runGit(source, ['branch', '--list', 'stead/x'])).toContain(
      'stead/x',
    );
  });

  it('removes a worktree of a clone whose config asks for a monitor and a hook', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    const marker = hostile(source);
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout } = service();

    await expect(
      removal.remove('owner-1', 'checkout-1'),
    ).resolves.toBeUndefined();

    expect(existsSync(directory)).toBe(false);
    expect(deleteCheckout).toHaveBeenCalledOnce();
    // Neither the repository's monitor nor its checkout hook started.
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps a dirty worktree', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    writeFileSync(join(directory, 'README.md'), 'changed\n');
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout } = service();

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message: 'The worktree holds uncommitted changes.',
    });
    expect(existsSync(directory)).toBe(true);
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it('keeps a worktree that is ahead of its upstream', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    writeFileSync(join(directory, 'later.txt'), 'later\n');
    runGit(directory, ['add', 'later.txt']);
    runGit(directory, ['commit', '--quiet', '--message', 'later']);
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout } = service();

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message: 'The worktree holds commits its upstream does not have.',
    });
    expect(existsSync(directory)).toBe(true);
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it('removes a fresh worktree whose HEAD is the recorded base commit', async () => {
    const source = clone();
    const { directory, head } = worktree(source, 'stead/x');
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout, findLease } = service();
    findLease.mockResolvedValue({
      id: 'lease-1',
      ownerUserId: 'owner-1',
      chatId: 'chat-1',
      checkoutId: 'checkout-1',
      baseRef: 'main',
      baseCommit: head,
      createdAt: CREATED_AT,
    });

    await expect(
      removal.remove('owner-1', 'checkout-1'),
    ).resolves.toBeUndefined();

    expect(existsSync(directory)).toBe(false);
    expect(deleteCheckout).toHaveBeenCalledOnce();
  });

  it('keeps a worktree with no upstream whose HEAD moved past its base', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    writeFileSync(join(directory, 'later.txt'), 'later\n');
    runGit(directory, ['add', 'later.txt']);
    runGit(directory, ['commit', '--quiet', '--message', 'later']);
    rowOf(checkoutRow(directory));
    const { removal, findLease } = service();
    findLease.mockResolvedValue({
      id: 'lease-1',
      ownerUserId: 'owner-1',
      chatId: 'chat-1',
      checkoutId: 'checkout-1',
      baseRef: 'main',
      baseCommit: 'b'.repeat(40),
      createdAt: CREATED_AT,
    });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message:
        'The worktree has no usable upstream and its HEAD is not the recorded base commit.',
    });
    expect(existsSync(directory)).toBe(true);
  });

  it('keeps a worktree with no lease and no upstream', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    rowOf(checkoutRow(directory));
    const { removal } = service();

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message:
        'The worktree has no usable upstream and its HEAD is not the recorded base commit.',
    });
    expect(existsSync(directory)).toBe(true);
  });

  it('A gone upstream fails closed', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['remote', 'add', 'origin', source]);
    runGit(directory, ['config', 'branch.stead/x.remote', 'origin']);
    runGit(directory, ['config', 'branch.stead/x.merge', 'refs/heads/gone']);
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout } = service();

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message:
        'The worktree has no usable upstream and its HEAD is not the recorded base commit.',
    });
    expect(existsSync(directory)).toBe(true);
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it('keeps a worktree whose upstream is present but its ahead count unknown', async () => {
    const source = clone();
    const { directory, head } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    vi.spyOn(executorsOf, 'state').mockResolvedValue({
      status: 'ok',
      toplevel: directory,
      rootRelative: '',
      branch: 'stead/x',
      detached: false,
      head,
      upstream: {
        name: 'main',
        gone: false,
        ahead: null,
        behind: null,
        updatedAt: null,
      },
      operation: null,
      counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
      entries: [],
      omitted: 0,
      submodules: [],
      commits: [],
      remotes: [],
    });
    const { removal, deleteCheckout } = service({ executors: executorsOf });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message:
        'The worktree has no usable upstream and its HEAD is not the recorded base commit.',
    });
    expect(existsSync(directory)).toBe(true);
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it('A dirty submodule keeps the worktree', async () => {
    const source = clone();
    const library = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      library,
      'library',
    ]);
    runGit(directory, ['commit', '--quiet', '--message', 'add library']);
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    runGit(directory, ['update-ref', 'refs/heads/main', 'HEAD']);
    writeFileSync(join(directory, 'library', 'README.md'), 'changed\n');
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout } = service();

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'worktree_not_clean',
      status: 409,
      message: 'The worktree holds uncommitted changes.',
    });
    expect(existsSync(directory)).toBe(true);
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a git failure',
      { status: 'error', type: 'git_failed', stderr: 'fatal: boom' } as const,
      'fatal: boom',
    ],
    [
      'a timeout',
      { status: 'error', type: 'timed_out', stderr: '' } as const,
      'The worktree command failed.',
    ],
  ])(
    'An unreadable state keeps the worktree: %s',
    async (_case, failure, message) => {
      const source = clone();
      const { directory } = worktree(source, 'stead/x');
      runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
      rowOf(checkoutRow(directory));
      const executorsOf = executors();
      vi.spyOn(executorsOf, 'state').mockResolvedValue(failure);
      const remove = vi.spyOn(executorsOf, 'removeWorktree');
      const { removal, deleteCheckout } = service({ executors: executorsOf });

      await expect(
        failureOf(removal.remove('owner-1', 'checkout-1')),
      ).resolves.toStrictEqual({ code: 'git_failed', status: 502, message });
      expect(existsSync(directory)).toBe(true);
      expect(remove).not.toHaveBeenCalled();
      expect(deleteCheckout).not.toHaveBeenCalled();
    },
  );

  it('keeps the worktree when the entry cannot be located', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    vi.spyOn(executorsOf, 'locateEntry').mockResolvedValue({
      status: 'error',
      type: 'root_missing',
      stderr: '',
    });
    const state = vi.spyOn(executorsOf, 'state');
    const { removal } = service({ executors: executorsOf });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toMatchObject({ code: 'git_failed' });
    expect(state).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(true);
  });

  it('Worktree removal reads the state method', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    const state = vi.spyOn(executorsOf, 'state');
    const { removal } = service({ executors: executorsOf });

    await removal.remove('owner-1', 'checkout-1');

    expect(state).toHaveBeenCalledOnce();
    expect(state).toHaveBeenCalledWith(
      expect.objectContaining({ machine: MACHINE }),
      at(directory),
      { gitEntry: at(join(directory, '.git')), limit: 0, submodules: 'check' },
    );
  });

  it('refuses a removal when enter_workspace is not allowlisted', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    const locate = vi.spyOn(executorsOf, 'locateEntry');

    const { removal } = service({
      config: configWith({ allowed: [] }),
      executors: executorsOf,
    });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'tool_not_allowed',
      status: 403,
      message:
        'enter_workspace is not offered on this installation, so this path may not be inspected.',
    });
    expect(locate).not.toHaveBeenCalled();
  });

  it('refuses a removal a bare-path reject names, starting no git call', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    const locate = vi.spyOn(executorsOf, 'locateEntry');

    const { removal } = service({
      executors: executorsOf,
      group: {
        allow: [{ field: 'path', regex: '^machine://worktree-host/' }],
        // The stored locator is canonical, and the decoded Machine path is a
        // second text a reject is evaluated on, so a bare-path reject keeps
        // refusing a removal the allow would otherwise admit.
        reject: [{ field: 'path', regex: '^/' }],
      },
    });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'permission_denied',
      status: 403,
      message: 'The host access policy does not allow this path.',
    });
    expect(locate).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'refuses a denied parent before any Git read or removal (force=%s)',
    async (force) => {
      const source = clone();
      const { directory } = worktree(source, 'stead/x');
      runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
      rowOf(checkoutRow(directory));
      const executorsOf = executors();
      const state = vi.spyOn(executorsOf, 'state');
      const locate = vi.spyOn(executorsOf, 'locateEntry');
      const remove = vi.spyOn(executorsOf, 'removeWorktree');

      const { removal, deleteCheckout } = service({
        executors: executorsOf,
        group: { allow: true, reject: [{ field: 'path', regex: '/stead$' }] },
      });

      await expect(
        failureOf(removal.remove('owner-1', 'checkout-1', force)),
      ).resolves.toMatchObject({
        code: 'permission_denied',
        status: 403,
      });
      expect(state).not.toHaveBeenCalled();
      expect(locate).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(deleteCheckout).not.toHaveBeenCalled();
      expect(existsSync(directory)).toBe(true);
    },
  );

  it('removes a worktree the group allows by its canonical stored locator', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    rowOf(checkoutRow(directory));

    const { removal, deleteCheckout } = service({
      group: {
        allow: [{ field: 'path', regex: '^machine://worktree-host/' }],
      },
    });

    // The row stores the canonical locator, and an allow is decided on that one
    // text, so a group written against the Machine form admits the removal.
    await expect(
      removal.remove('owner-1', 'checkout-1'),
    ).resolves.toBeUndefined();
    expect(existsSync(directory)).toBe(false);
    expect(deleteCheckout).toHaveBeenCalledOnce();
  });

  it('refuses a removal when the stored Machine is not configured', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    rowOf(checkoutRow(directory));

    const connector = new MachineConnector({
      hubVersion: 'test-hub',
      machines: undefined,
      bindIdentity: () => Promise.resolve('match'),
      transportFactory: createProtocolPeer().factory,
      idleCloseMs: 1000,
    });

    connectors.push(connector);
    const executorsOf = new ExecutorGit(connector);
    const locate = vi.spyOn(executorsOf, 'locateEntry');

    const { removal } = service({ executors: executorsOf });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'executor_unavailable',
      status: 503,
      message:
        'No Machine named worktree-host is configured, so its git surface cannot run.',
    });
    expect(locate).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'answers a missing or foreign row as not found (force=%s)',
    async (force) => {
      rowOf(undefined);
      const executorsOf = executors();
      const remove = vi.spyOn(executorsOf, 'removeWorktree');
      const { removal, deleteCheckout } = service({ executors: executorsOf });

      await expect(
        failureOf(removal.remove('owner-1', 'checkout-1', force)),
      ).resolves.toStrictEqual({
        code: 'not_found',
        status: 404,
        message: 'Repository record not found',
      });
      expect(remove).not.toHaveBeenCalled();
      expect(deleteCheckout).not.toHaveBeenCalled();
    },
  );

  it('refuses a main checkout through this route', async () => {
    const source = clone();
    rowOf({ ...checkoutRow(source), kind: 'main', parentCheckoutId: null });
    const { removal, deleteCheckout } = service();

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'invalid_path',
      status: 422,
      message:
        'Only a worktree checkout can be removed this way; delete the row to forget a main checkout.',
    });
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it('answers a git removal failure with its standard error', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    rowOf(checkoutRow(directory));
    const executorsOf = executors();
    vi.spyOn(executorsOf, 'removeWorktree').mockResolvedValue({
      status: 'error',
      type: 'git_failed',
      stderr: 'fatal: working tree is locked',
    });
    const { removal, deleteCheckout } = service({ executors: executorsOf });

    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1')),
    ).resolves.toStrictEqual({
      code: 'git_failed',
      status: 502,
      message: 'fatal: working tree is locked',
    });
    expect(deleteCheckout).not.toHaveBeenCalled();
  });

  it('keeps the row when the directory is already gone', async () => {
    const source = clone();
    const { directory } = worktree(source, 'stead/x');
    runGit(directory, ['branch', '--set-upstream-to=main', 'stead/x']);
    rmSync(directory, { recursive: true, force: true });
    rowOf(checkoutRow(directory));
    const { removal, deleteCheckout } = service();

    const failure = await failureOf(removal.remove('owner-1', 'checkout-1'));

    expect(failure).toMatchObject({ code: 'git_failed', status: 502 });
    // Git states the path is not a worktree; the service reports its words.
    expect(failure.message).not.toBe('');
    expect(deleteCheckout).not.toHaveBeenCalled();
  });
});

it('explicit force bypasses dirty and upstream checks and is forwarded to Git', async () => {
  const source = clone();
  const tree = worktree(source, 'stead/force');
  writeFileSync(join(tree.directory, 'untracked.txt'), 'discarded');
  const git = executors();

  const remove = vi
    .spyOn(git, 'removeWorktree')
    .mockResolvedValue({ status: 'ok' });

  const { removal, deleteCheckout } = service({ executors: git });
  vi.spyOn(RepositoriesRepository.prototype, 'findCheckout').mockResolvedValue(
    checkoutRow(tree.directory),
  );

  await removal.remove('owner-1', 'checkout-1', true);

  expect(remove).toHaveBeenCalledWith(expect.anything(), at(tree.directory), {
    force: true,
    repository: at(source),
  });
  expect(deleteCheckout).toHaveBeenCalledWith('owner-1', 'checkout-1');
});

it.each([false, true])(
  'refuses active work even when force is %s',
  async (force) => {
    const source = clone();
    const tree = worktree(source, 'stead/busy');
    const git = executors();
    const remove = vi.spyOn(git, 'removeWorktree');
    const { removal, activeWork, deleteCheckout } = service({ executors: git });
    activeWork.mockResolvedValue(true);
    vi.spyOn(
      RepositoriesRepository.prototype,
      'findCheckout',
    ).mockResolvedValue(checkoutRow(tree.directory));

    await expect(
      removal.remove('owner-1', 'checkout-1', force),
    ).rejects.toMatchObject({
      response: {
        statusCode: 409,
        code: 'worktree_in_use',
        message: 'The worktree is in use by an active Run or job.',
      },
    });
    expect(remove).not.toHaveBeenCalled();
    expect(deleteCheckout).not.toHaveBeenCalled();
    expect(existsSync(tree.directory)).toBe(true);
  },
);

it('force keeps the selected path literal instead of resolving its symlink', async () => {
  const source = clone();
  const tree = worktree(source, 'stead/registered');
  const other = worktree(source, 'stead/other');
  rmSync(tree.directory, { recursive: true });
  symlinkSync(other.directory, tree.directory);
  const git = executors();
  const canonical = vi.spyOn(git, 'canonical');

  const remove = vi
    .spyOn(git, 'removeWorktree')
    .mockResolvedValue({ status: 'ok' });

  const { removal, deleteCheckout } = service({ executors: git });
  rowOf(checkoutRow(tree.directory));

  await removal.remove('owner-1', 'checkout-1', true);

  expect(canonical).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith(expect.anything(), at(tree.directory), {
    force: true,
    repository: at(source),
  });
  expect(deleteCheckout).toHaveBeenCalledWith('owner-1', 'checkout-1');
  expect(existsSync(other.directory)).toBe(true);
});

it.each([false, true])(
  'keeps metadata when the recorded parent is unavailable (force=%s)',
  async (force) => {
    rowOf(checkoutRow('/unread-parent'));
    const git = executors();
    const remove = vi.spyOn(git, 'removeWorktree');
    const { removal, deleteCheckout } = service({ executors: git });
    vi.spyOn(
      CheckoutRemovalRepository.prototype,
      'parentPath',
    ).mockResolvedValue(undefined);
    await expect(
      failureOf(removal.remove('owner-1', 'checkout-1', force)),
    ).resolves.toStrictEqual({
      code: 'invalid_path',
      status: 422,
      message: 'The parent checkout is unavailable.',
    });
    expect(remove).not.toHaveBeenCalled();
    expect(deleteCheckout).not.toHaveBeenCalled();
  },
);
