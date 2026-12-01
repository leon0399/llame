import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import {
  EntryKind,
  GitFailureReason,
  OperationKind,
  SubmoduleMode,
  WorktreePathState,
} from '@workspace/machine-protocol';
import { MachineSession } from '../machine-session';
import { gitHandlers } from './git';

type GitClientStubs = Partial<
  Pick<
    MachineSession['clients']['git'],
    | 'getRepository'
    | 'locateRepository'
    | 'getStatus'
    | 'createWorktree'
    | 'listWorktrees'
    | 'deleteWorktree'
  >
>;

type FileClientStubs = Partial<
  Pick<MachineSession['clients']['files'], 'getEntry' | 'getEntryControl'>
>;

const sessions: Array<MachineSession> = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

function sessionWith(
  git: GitClientStubs,
  roots = ['/srv'],
  files: FileClientStubs = {},
): MachineSession {
  const connection = new PassThrough();

  const session = new MachineSession({
    name: 'host-a',
    hubVersion: 'test',
    transport: {
      input: connection,
      output: connection,
      close: () => connection.end(),
      ended: new Promise(() => undefined),
    },
  });

  Object.assign(session.clients.git, git);

  Object.assign(session.clients.files, files);

  Object.defineProperty(session, 'hello', { get: () => ({ roots }) });

  vi.spyOn(session, 'callOptions').mockReturnValue({});

  sessions.push(session);

  return session;
}

const options = { displayPrefix: 'machine://host-a' };
const envelope = { budgetMs: 30_000 };
const PATH_ACK = { epoch: 'epoch', evidenceId: 'evidence' };

type TimestampFixture = { readonly seconds: bigint; readonly nanos: number };

type WorktreeFixture = {
  readonly path: string;
  readonly canonicalPath: string;
  readonly branch: string | null;
  readonly head: string | null;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly pathState: WorktreePathState | number;
};

type ListResponseOverrides = {
  readonly mainRoot?: string;
  readonly observedAt?: TimestampFixture | undefined;
  readonly expiresAt?: TimestampFixture | undefined;
  readonly complete?: boolean;
  readonly worktrees?: ReadonlyArray<WorktreeFixture>;
};

function listResponse(overrides: ListResponseOverrides = {}) {
  return {
    result: {
      case: 'worktrees',
      value: {
        mainRoot: '/srv/repo',
        observedAt: { seconds: 1_700_000_000n, nanos: 0 },
        expiresAt: { seconds: 1_700_000_005n, nanos: 0 },
        complete: true,
        worktrees: [
          {
            path: '/srv/repo',
            canonicalPath: '/srv/repo',
            branch: 'main',
            head: 'a'.repeat(40),
            locked: false,
            prunable: false,
            pathState: WorktreePathState.PRESENT,
          },
        ],
        ...overrides,
      },
    },
  };
}

describe('Git wire handlers', () => {
  it('forwards a prepared removal guard and stable operation id', async () => {
    const deleteWorktree = vi.fn().mockResolvedValue({
      result: { case: 'deleted', value: {} },
    });

    const session = sessionWith({ deleteWorktree });

    const removalGuard = {
      epoch: '11111111-1111-4111-8111-111111111111',
      evidenceId: '22222222-2222-4222-8222-222222222222',
    };

    await expect(
      gitHandlers['git.worktreeRemove'](
        session,
        {
          envelope,
          path: 'machine://host-a/srv/repo',
          operationId: 'operation-1',
          force: true,
          removalGuard,
          options,
        },
        {},
      ),
    ).resolves.toEqual({ status: 'ok' });

    expect(deleteWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'operation-1',
        path: '/srv/repo',
        force: true,
      }),
      {},
    );
    expect(JSON.stringify(deleteWorktree.mock.calls)).toContain(
      removalGuard.epoch,
    );
    expect(JSON.stringify(deleteWorktree.mock.calls)).toContain(
      removalGuard.evidenceId,
    );
  });

  it('maps inspect to GetRepository and renders repository paths as locators', async () => {
    const getRepository = vi.fn().mockResolvedValue({
      result: {
        case: 'repository',
        value: {
          worktree: '/srv/repo',
          gitDir: '/srv/repo/.git',
          commonDir: '/srv/repo/.git',
          remotes: [],
          branch: 'main',
          head: 'abc',
        },
      },
    });

    const session = sessionWith({ getRepository });

    const result = await gitHandlers['git.inspect'](
      session,
      { envelope, path: 'machine://host-a/srv/repo', options },
      {},
    );

    expect(getRepository).toHaveBeenCalledWith({ path: '/srv/repo' }, {});
    expect(result).toMatchObject({
      status: 'ok',
      toplevel: 'machine://host-a/srv/repo',
      commonDir: 'machine://host-a/srv/repo/.git',
      linked: false,
    });
  });

  it('redacts a malformed inspect path with a fixed boundary error', async () => {
    const secretPath = 'secret-relative-path';

    const getRepository = vi.fn().mockResolvedValue({
      result: {
        case: 'repository',
        value: {
          worktree: secretPath,
          gitDir: secretPath,
          commonDir: secretPath,
          remotes: [],
          branch: 'main',
          head: 'a'.repeat(40),
        },
      },
    });

    await expect(
      gitHandlers['git.inspect'](
        sessionWith({ getRepository }),
        { envelope, path: '/srv/repo', options },
        {},
      ),
    ).rejects.toMatchObject({
      message: 'Git returned a path that cannot be rendered.',
    });
  });

  it('maps one worktree inventory with freshness and path evidence', async () => {
    const listWorktrees = vi.fn().mockResolvedValue({
      result: {
        case: 'worktrees',
        value: {
          mainRoot: '/srv/repo',
          observedAt: { seconds: 1_700_000_000n, nanos: 0 },
          expiresAt: { seconds: 1_700_000_005n, nanos: 0 },
          complete: false,
          worktrees: [
            {
              path: '/srv/repo',
              canonicalPath: '/srv/repo',
              branch: 'main',
              head: 'a'.repeat(40),
              locked: false,
              prunable: false,
              pathState: WorktreePathState.PRESENT,
            },
            {
              path: '/srv/missing',
              canonicalPath: '/srv/real/missing',
              branch: null,
              head: null,
              locked: false,
              prunable: true,
              pathState: WorktreePathState.MISSING,
            },
          ],
        },
      },
    });

    const result = await gitHandlers['git.worktreeList'](
      sessionWith({ listWorktrees }),
      { envelope, source: '/srv/repo', options },
      {},
    );

    expect(listWorktrees).toHaveBeenCalledWith({ repository: '/srv/repo' }, {});
    expect(result).toEqual({
      status: 'ok',
      mainRoot: 'machine://host-a/srv/repo',
      observedAt: '2023-11-14T22:13:20.000Z',
      expiresAt: '2023-11-14T22:13:25.000Z',
      complete: false,
      worktrees: [
        {
          path: 'machine://host-a/srv/repo',
          canonicalPath: 'machine://host-a/srv/repo',
          branch: 'main',
          head: 'a'.repeat(40),
          locked: false,
          prunable: false,
          pathState: 'present',
        },
        {
          path: 'machine://host-a/srv/missing',
          canonicalPath: 'machine://host-a/srv/real/missing',
          branch: null,
          head: null,
          locked: false,
          prunable: true,
          pathState: 'missing',
        },
      ],
    });
  });

  it('redacts malformed daemon paths at the typed inventory boundary', async () => {
    const listWorktrees = vi.fn().mockResolvedValue({
      result: {
        case: 'worktrees',
        value: {
          mainRoot: '/srv/repo',
          observedAt: { seconds: 1_700_000_000n, nanos: 0 },
          expiresAt: { seconds: 1_700_000_005n, nanos: 0 },
          complete: true,
          worktrees: [
            {
              path: '/srv/repo',
              canonicalPath: '',
              branch: 'main',
              head: 'a'.repeat(40),
              locked: false,
              prunable: false,
              pathState: WorktreePathState.PRESENT,
            },
          ],
        },
      },
    });

    await expect(
      gitHandlers['git.worktreeList'](
        sessionWith({ listWorktrees }),
        { envelope, source: '/srv/repo', options },
        {},
      ),
    ).resolves.toEqual({ status: 'error', type: 'git_failed', stderr: '' });
  });

  it.each([
    [
      'unknown path state',
      listResponse({
        worktrees: [
          {
            path: '/srv/repo',
            canonicalPath: '/srv/repo',
            branch: 'main',
            head: 'a'.repeat(40),
            locked: false,
            prunable: false,
            pathState: 99,
          },
        ],
      }),
    ],
    ['missing timestamps', listResponse({ observedAt: undefined })],
    [
      'out-of-range timestamp',
      listResponse({
        observedAt: { seconds: 9_000_000_000_000n, nanos: 0 },
      }),
    ],
  ] as const)(
    'redacts malformed %s inventory payloads',
    async (_label, response) => {
      const listWorktrees = vi.fn().mockResolvedValue(response);

      await expect(
        gitHandlers['git.worktreeList'](
          sessionWith({ listWorktrees }),
          { envelope, source: '/srv/repo', options },
          {},
        ),
      ).resolves.toEqual({ status: 'error', type: 'git_failed', stderr: '' });
    },
  );

  it.each([{}, { result: { case: undefined } }])(
    'redacts a missing inventory result',
    async (response) => {
      const listWorktrees = vi.fn().mockResolvedValue(response);

      await expect(
        gitHandlers['git.worktreeList'](
          sessionWith({ listWorktrees }),
          { envelope, source: '/srv/repo', options },
          {},
        ),
      ).resolves.toEqual({ status: 'error', type: 'git_failed', stderr: '' });
    },
  );

  it('maps a saturated inventory to a typed busy failure', async () => {
    const listWorktrees = vi.fn().mockResolvedValue({
      result: {
        case: 'failure',
        value: { reason: GitFailureReason.BUSY, message: '', stderr: '' },
      },
    });

    const result = await gitHandlers['git.worktreeList'](
      sessionWith({ listWorktrees }),
      { envelope, source: '/srv/repo', options },
      {},
    );

    expect(result).toEqual({ status: 'error', type: 'busy', stderr: '' });
  });

  it('maps locate to LocateRepository and returns the located entry kind', async () => {
    const locateRepository = vi.fn().mockResolvedValue({
      result: { case: 'gitEntry', value: '/srv/repo/.git' },
    });

    const getEntry = vi.fn().mockResolvedValue({
      result: { case: 'entry', value: { kind: EntryKind.DIRECTORY } },
    });

    const getEntryControl = vi.fn().mockResolvedValue({
      result: { case: 'entry', value: { kind: EntryKind.DIRECTORY } },
    });

    const session = sessionWith({ locateRepository }, ['/srv'], {
      getEntry,
      getEntryControl,
    });

    const result = await gitHandlers['git.locate'](
      session,
      { envelope, path: '/srv/repo/src', options },
      {},
    );

    expect(locateRepository).toHaveBeenCalledWith(
      { path: '/srv/repo/src' },
      {},
    );
    expect(getEntryControl).toHaveBeenCalledWith(
      { path: '/srv/repo/.git' },
      {},
    );
    expect(result).toEqual({
      status: 'ok',
      gitEntry: 'machine://host-a/srv/repo/.git',
      kind: 'directory',
    });
  });

  it('fails state when the located git entry changed after admission', async () => {
    const locateRepository = vi.fn().mockResolvedValue({
      result: { case: 'gitEntry', value: '/srv/repo/replaced.git' },
    });

    const getStatus = vi.fn().mockResolvedValue({
      result: {
        case: 'failure',
        value: {
          reason: GitFailureReason.ENTRY_CHANGED,
          message: 'Git entry changed.',
          stderr: '',
        },
      },
    });

    const session = sessionWith({ locateRepository, getStatus });

    const result = await gitHandlers['git.state'](
      session,
      {
        envelope,
        path: '/srv/repo/src',
        gitEntry: 'machine://host-a/srv/repo/.git',
        limit: 8,
        submodules: 'check',
        options,
      },
      {},
    );

    expect(getStatus).toHaveBeenCalledWith(
      expect.objectContaining({ gitEntry: '/srv/repo/.git' }),
      {},
    );
    expect(result).toEqual({
      status: 'error',
      type: 'git_entry_changed',
      stderr: '',
    });
  });

  it('maps state to entry-bound GetStatus and maps status fields', async () => {
    const locateRepository = vi.fn().mockResolvedValue({
      result: { case: 'gitEntry', value: '/srv/repo/.git' },
    });

    const getStatus = vi.fn().mockResolvedValue({
      result: {
        case: 'status',
        value: {
          repository: {
            worktree: '/srv/repo',
            remotes: [],
            branch: 'main',
            head: 'abc',
          },
          relativePath: 'src',
          upstream: {
            name: 'origin/main',
            gone: false,
            ahead: 1,
            behind: 2,
            updatedAt: { seconds: 1_700_000_000n, nanos: 0 },
          },
          operation: { kind: OperationKind.REBASE, step: 2, total: 4 },
          counts: { staged: 1, unstaged: 2, untracked: 3, conflicted: 4 },
          changes: [
            { status: ' M', path: 'packages/outside.ts' },
            { status: '??', path: 'src/inside.ts' },
            {
              status: 'R ',
              path: 'src/renamed.ts',
              from: 'packages/old-name.ts',
            },
          ],
          omitted: 0,
          submodules: [],
          commits: [
            {
              id: '0123456789abcdef0123456789abcdef01234567',
              subject: 'change',
            },
          ],
        },
      },
    });

    const session = sessionWith({ locateRepository, getStatus });

    const result = await gitHandlers['git.state'](
      session,
      {
        envelope,
        path: '/srv/repo/src',
        gitEntry: 'machine://host-a/srv/repo/.git',
        limit: 8,
        submodules: 'check',
        options,
      },
      {},
    );

    expect(getStatus).toHaveBeenCalledWith(
      {
        path: '/srv/repo/src',
        gitEntry: '/srv/repo/.git',
        maxEntries: 8,
        maxCommits: 10,
        submodules: SubmoduleMode.CHECK,
      },
      {},
    );
    expect(result).toMatchObject({
      status: 'ok',
      toplevel: 'machine://host-a/srv/repo',
      rootRelative: 'src',
      operation: { kind: 'rebase', step: 2, total: 4 },
      upstream: { updatedAt: '2023-11-14T22:13:20.000Z' },
      counts: { staged: 1, unstaged: 2, untracked: 3, conflicted: 4 },
      entries: [
        { xy: '??', path: 'inside.ts' },
        {
          xy: 'R ',
          path: 'renamed.ts',
          from: '../packages/old-name.ts',
        },
        { xy: ' M', path: '../packages/outside.ts' },
      ],
      commits: [{ short: '0123456', subject: 'change' }],
    });
  });

  it('rewrites registered root paths in failure stderr, including root /', async () => {
    const getRepository = vi.fn().mockResolvedValue({
      result: {
        case: 'failure',
        value: {
          reason: GitFailureReason.GIT_FAILED,
          message: '',
          stderr: "fatal: bad path '/srv/repo' and '/repo'",
        },
      },
    });

    const session = sessionWith({ getRepository }, ['/srv', '/']);

    const result = await gitHandlers['git.inspect'](
      session,
      { envelope, path: '/srv/repo', options },
      {},
    );

    expect(result).toEqual({
      status: 'error',
      type: 'git_failed',
      stderr:
        "fatal: bad path 'machine://host-a/srv/repo' and 'machine://host-a/repo'",
    });
  });

  it('maps an option-like base refusal to invalid_input', async () => {
    const createWorktree = vi.fn().mockResolvedValue({
      result: {
        case: 'failure',
        value: {
          reason: GitFailureReason.INVALID_INPUT,
          message: 'base must not start with -',
          stderr: '',
        },
      },
    });

    const result = await gitHandlers['git.worktreeAdd'](
      sessionWith({ createWorktree }),
      {
        envelope,
        source: '/srv/repo',
        branch: 'feature',
        baseRef: '-option',
        copySource: '/srv/repo',
        directory: '/srv/worktree',
        sourceUse: PATH_ACK,
        copySourceUse: PATH_ACK,
        destinationUse: PATH_ACK,
        options,
      },
      {},
    );

    expect(createWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ base: '-option' }),
      {},
    );
    expect(result).toEqual({
      status: 'error',
      type: 'invalid_input',
      message: 'base must not start with -',
    });
  });

  it('sends copySource and maps COPY_FAILED to a message-only failure', async () => {
    const createWorktree = vi.fn().mockResolvedValue({
      result: {
        case: 'failure',
        value: {
          reason: GitFailureReason.COPY_FAILED,
          message: 'copy failed: config/secret.env',
          stderr: 'SYNTHETIC_SECRET_VALUE',
        },
      },
    });

    const result = await gitHandlers['git.worktreeAdd'](
      sessionWith({ createWorktree }),
      {
        envelope,
        source: '/srv/repo',
        branch: 'feature',
        copySource: 'machine://host-a/srv/linked',
        directory: '/srv/worktree',
        sourceUse: PATH_ACK,
        copySourceUse: PATH_ACK,
        destinationUse: PATH_ACK,
        options,
      },
      {},
    );

    expect(createWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        repository: '/srv/repo',
        copySource: '/srv/linked',
      }),
      {},
    );
    expect(createWorktree.mock.calls[0]?.[0]).toMatchObject({
      sourceUse: PATH_ACK,
      copySourceUse: PATH_ACK,
      destinationUse: PATH_ACK,
    });
    expect(result).toEqual({
      status: 'error',
      type: 'copy_failed',
      message: 'copy failed: config/secret.env',
    });
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_SECRET_VALUE');
  });
});
