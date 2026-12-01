import {
  GitFailureReason,
  WorktreeRemovalInspectionState,
  type GitInspectSuccess,
  type GitStateSuccess,
  type GitWorktreeListResult,
} from '@workspace/machine-protocol';

import { type LlameConfig } from '../instance-config/llame-config';
import {
  createProtocolPeer,
  type ProtocolPeerOptions,
} from '../testing/machine-protocol-peer';
import { asDouble } from '../testing/support';
import { isRecord, isString } from '@workspace/runtime-safety';
import type { MachineRequestOptions, MachineSession } from './machine-session';

import { ExecutorGitError } from './executor-git-error';
import { MACHINE_GIT_BUDGET_MS } from './executor-git-machine';
import { ExecutorGit } from './executor-git.service';
import { MachineConnector } from './machine-connector.service';

/**
 * The executor dispatch: which executor a submitted path runs on, how a Machine
 * call carries it, and how a Machine failure maps. The daemon's suite pins the
 * git operations themselves; this suite covers the derivation, the locator
 * form, the canonical address, and the failure mapping.
 */
const NAS = 'nas';
const LOCAL_EXECUTOR = 'hub-host';
const MACHINE_PATH = '/srv/app';
const LOCAL_MACHINE = `machine://${LOCAL_EXECUTOR}`;
const LOCATOR = `machine://${NAS}${MACHINE_PATH}`;
const PATH_ACK = { epoch: 'epoch', evidenceId: 'evidence' };

const MACHINES = {
  local: LOCAL_EXECUTOR,
  default: LOCAL_EXECUTOR,
  hosts: {
    [LOCAL_EXECUTOR]: {},
    [NAS]: { destination: 'nas.example' },
  },
};

const opened: Array<MachineConnector> = [];

/**
 * One ExecutorGit over a connector whose peer answers `options`: one peer
 * answers every session, the host Machine's own daemon included, so a host
 * target and a remote target speak the same wire. Anything the suite did not
 * script fails the call loudly instead of quietly succeeding.
 */
function hub(
  options: ProtocolPeerOptions = {},
  machines: LlameConfig['machines'] = MACHINES,
) {
  const peer = createProtocolPeer({
    roots: ['/srv'],
    ...options,
    answer: (call, requestOptions, notify) => {
      const answered = options.answer?.(call, requestOptions, notify);

      if (answered !== undefined) return answered;

      // The `answers` table answers the named method; anything else reaching a
      // daemon here is a call the suite did not script.
      if (options.answers?.[call.method] !== undefined) return undefined;

      throw new Error(
        `the peer received a ${call.method} request; the suite did not script it`,
      );
    },
  });

  const connector = new MachineConnector({
    hubVersion: 'test-hub',
    bindIdentity: () => Promise.resolve('match'),
    machines,
    transportFactory: peer.factory,
    idleCloseMs: 1000,
  });

  opened.push(connector);

  return { connector, executors: new ExecutorGit(connector), peer };
}

/** An ExecutorGit whose connector has no configured Machine at all. */
function unconfiguredHub(): ExecutorGit {
  const connector = new MachineConnector({
    hubVersion: 'test-hub',
    bindIdentity: () => Promise.resolve('match'),
    machines: undefined,
    transportFactory: createProtocolPeer().factory,
    idleCloseMs: 1000,
  });

  opened.push(connector);

  return new ExecutorGit(connector);
}

const IMPORTED: GitInspectSuccess = {
  status: 'ok',
  toplevel: '/srv/app',
  commonDir: '/srv/app/.git',
  linked: false,
  mainWorktree: null,
  remotes: [{ name: 'origin', url: 'github.com/leon0399/llame' }],
  branch: 'main',
  head: 'a'.repeat(40),
};

afterEach(() => {
  for (const connector of opened.splice(0)) connector.onModuleDestroy();

  vi.restoreAllMocks();
});

/** The typed rejection of one dispatch, for its code and message. */
async function rejectionOf(
  promise: Promise<unknown>,
): Promise<ExecutorGitError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ExecutorGitError) return error;
    throw error;
  }

  throw new Error('The call resolved instead of failing.');
}

describe('ExecutorGit.locate', () => {
  it('resolves a bare absolute path on machines.default', () => {
    const { executors } = hub();

    expect(executors.locate('/srv/app')).toEqual({
      executorId: LOCAL_EXECUTOR,
      machine: LOCAL_EXECUTOR,
      path: '/srv/app',
    });
  });

  it('resolves a bare path on the Machine the caller names', () => {
    const { executors } = hub();

    expect(executors.locate('/srv/app', NAS)).toEqual({
      executorId: NAS,
      machine: NAS,
      path: '/srv/app',
    });
  });

  it('refuses a bare path with no machines.default', () => {
    const { executors } = hub(
      {},
      {
        hosts: { [NAS]: { destination: 'nas.example' } },
      },
    );

    expect(() => executors.locate('/srv/app')).toThrow(
      'No machines.default is configured, so a bare path names no Machine.',
    );
  });

  it.each([
    ['srv/app'],
    ['/srv/app\0'],
    [''],
    ['machine://nas'],
    ['machine://Not A Name/srv/app'],
    ['machine://nas/srv/app:12-14'],
  ])('refuses %j as an invalid path', (path) => {
    const { executors } = hub();

    expect(() => executors.locate(path)).toThrow(
      expect.objectContaining({ code: 'invalid_path' }),
    );
  });

  it('refuses a locator that names no configured Machine', () => {
    const executors = unconfiguredHub();

    expect(() => executors.locate(LOCATOR)).toThrow(
      expect.objectContaining({ code: 'executor_unavailable' }),
    );
  });

  it('derives the Machine and its own path from a locator', () => {
    const { executors } = hub();

    expect(executors.locate(LOCATOR)).toEqual({
      executorId: NAS,
      machine: NAS,
      path: MACHINE_PATH,
    });
  });
});

describe('ExecutorGit.worktreeRemovalOutcome', () => {
  it('reads a pending daemon receipt through the private Git client', async () => {
    const { connector, executors } = hub();

    const getWorktreeRemovalOutcome = vi.fn().mockResolvedValue({
      result: { case: 'pending', value: {} },
    });

    vi.spyOn(connector, 'gitClient').mockResolvedValue({
      client: asDouble<MachineSession['gitClient']>({
        getWorktreeRemovalOutcome,
      }),
      callOptions: () => ({}),
      ended: Promise.resolve({ reason: 'closed', established: true }),
      instanceId: '11111111-1111-4111-8111-111111111111',
    });

    const target = executors.locate(LOCATOR);

    await expect(
      executors.worktreeRemovalOutcome(target, LOCATOR, {
        operationId: 'operation-1',
        force: false,
      }),
    ).resolves.toEqual({ status: 'pending' });
    expect(getWorktreeRemovalOutcome).toHaveBeenCalledWith(
      { requestId: 'operation-1', path: MACHINE_PATH, force: false },
      {},
    );
  });

  it('maps terminal failure and deleted receipts, and fails closed on unknown cases', async () => {
    const cases = [
      [{ case: 'deleted', value: {} }, { status: 'succeeded' }],
      [
        {
          case: 'failure',
          value: {
            reason: GitFailureReason.GIT_FAILED,
            message: '',
            stderr: 'fatal: removal failed',
          },
        },
        {
          status: 'failed',
          failure: {
            status: 'error',
            type: 'git_failed',
            stderr: 'fatal: removal failed',
          },
        },
      ],
      [{ case: 'unsupported' }, { status: 'unknown' }],
    ] as const;

    for (const [result, expected] of cases) {
      const { connector, executors } = hub();

      const getWorktreeRemovalOutcome = vi.fn().mockResolvedValue({ result });

      vi.spyOn(connector, 'gitClient').mockResolvedValue({
        client: asDouble<MachineSession['gitClient']>({
          getWorktreeRemovalOutcome,
        }),
        callOptions: () => ({}),
        ended: Promise.resolve({ reason: 'closed', established: true }),
        instanceId: '11111111-1111-4111-8111-111111111111',
      });

      await expect(
        executors.worktreeRemovalOutcome(executors.locate(LOCATOR), LOCATOR, {
          operationId: 'operation-1',
          force: false,
        }),
      ).resolves.toEqual(expected);
    }
  });

  it('reads fresh removal inspection evidence through the private Git client', async () => {
    const { connector, executors } = hub();

    const inspectWorktreeRemoval = vi.fn().mockResolvedValue({
      result: {
        case: 'inspection',
        value: {
          directoryState: WorktreeRemovalInspectionState.MISSING,
          registrationState: WorktreeRemovalInspectionState.MISSING,
        },
      },
    });

    vi.spyOn(connector, 'gitClient').mockResolvedValue({
      client: asDouble<MachineSession['gitClient']>({
        inspectWorktreeRemoval,
      }),
      callOptions: () => ({}),
      ended: Promise.resolve({ reason: 'closed', established: true }),
      instanceId: '11111111-1111-4111-8111-111111111111',
    });

    await expect(
      executors.inspectWorktreeRemoval(
        executors.locate(LOCATOR),
        LOCATOR,
        `${LOCATOR}/linked`,
      ),
    ).resolves.toEqual({
      status: 'ok',
      directory: 'missing',
      registration: 'missing',
    });
    expect(inspectWorktreeRemoval).toHaveBeenCalledWith(
      { repository: MACHINE_PATH, path: `${MACHINE_PATH}/linked` },
      {},
    );
  });
});

describe('ExecutorGit.address', () => {
  it('states every path as the canonical locator of its Machine', () => {
    const { executors } = hub();

    const local = executors.locate('/srv/app');
    expect(executors.address(local, '/srv/app')).toBe(
      `${LOCAL_MACHINE}/srv/app`,
    );
    const machine = executors.locate(LOCATOR);
    expect(executors.address(machine, MACHINE_PATH)).toBe(LOCATOR);
  });
});

describe('ExecutorGit.canonical', () => {
  it('forwards the caller signal and remaining budget to fs.stat', async () => {
    const signal = new AbortController().signal;
    const seen: Array<MachineRequestOptions> = [];

    const { executors } = hub({
      answer: (call, options) => {
        if (call.method !== 'fs.stat') return undefined;
        seen.push(options);

        return {
          value: {
            kind: 'directory',
            isLink: false,
            realPath: '/srv/app',
          },
        };
      },
    });

    await expect(
      executors.canonical(executors.locate('/srv/app'), '/srv/app', {
        signal,
        budgetMs: 1234,
      }),
    ).resolves.toBe(`${LOCAL_MACHINE}/srv/app`);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ signal, budgetMs: 1234 });
  });

  it("sends the host Machine's path to its daemon and renders the locator", async () => {
    const { executors, peer } = hub({
      methods: ['git.inspect'],
      answers: {
        'fs.stat': {
          value: { kind: 'directory', isLink: true, realPath: '/srv/real' },
        },
      },
    });

    const target = executors.locate('/srv/app');

    await expect(executors.canonical(target, '/srv/link')).resolves.toBe(
      `${LOCAL_MACHINE}/srv/real`,
    );
    // The host Machine is an ordinary Machine: its own daemon decides the real
    // path, and this process never touches the filesystem.
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'fs.stat')?.params,
    ).toMatchObject({ path: '/srv/link' });
  });

  it('asks the daemon for the real path and renders the canonical locator', async () => {
    const { executors, peer } = hub({
      methods: ['git.inspect'],
      answers: {
        'fs.stat': {
          value: {
            kind: 'directory',
            isLink: false,
            realPath: '/srv/a#b/100%',
          },
        },
      },
    });

    await expect(
      executors.canonical(executors.locate(LOCATOR), LOCATOR),
    ).resolves.toBe('machine://nas/srv/a%23b/100%25');
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'fs.stat')?.params,
    ).toMatchObject({ path: MACHINE_PATH });
  });

  it('maps a daemon refusal and a missing directory to typed codes', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answer: (call) =>
        call.method === 'fs.stat'
          ? { value: { kind: 'missing', isLink: false } }
          : undefined,
    });

    await expect(
      executors.canonical(executors.locate(LOCATOR), LOCATOR),
    ).rejects.toMatchObject({ code: 'invalid_path' });

    const refused = hub({
      methods: ['git.inspect'],
      answers: { 'fs.stat': { error: 'path_not_registered' } },
    });

    await expect(
      refused.executors.canonical(refused.executors.locate(LOCATOR), LOCATOR),
    ).rejects.toMatchObject({ code: 'path_not_registered' });
  });

  it('refuses an answer that is not a directory or carries no real path', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answers: {
        'fs.stat': { value: { kind: 'file', isLink: false, size: 12 } },
      },
    });

    await expect(
      executors.canonical(executors.locate(LOCATOR), LOCATOR),
    ).rejects.toMatchObject({ code: 'not_a_directory' });

    const unusable = hub({
      methods: ['git.inspect'],
      answers: { 'fs.stat': { value: { kind: 'directory', isLink: false } } },
    });

    await expect(
      unusable.executors.canonical(unusable.executors.locate(LOCATOR), LOCATOR),
    ).rejects.toMatchObject({ code: 'git_failed' });
  });
});

describe('ExecutorGit.canonicalTarget', () => {
  it('forwards the same deadline through every ancestor stat', async () => {
    const signal = new AbortController().signal;
    const seen: Array<MachineRequestOptions> = [];

    const { executors } = hub({
      answer: (call, options) => {
        if (call.method !== 'fs.stat') return undefined;
        seen.push(options);

        return { value: { kind: 'missing', isLink: false } };
      },
    });

    await expect(
      executors.canonicalTarget(executors.locate('/srv/app'), '/srv/a/b', {
        signal,
        budgetMs: 4321,
      }),
    ).resolves.toBe(`${LOCAL_MACHINE}/srv/a/b`);

    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((options) => options.signal === signal)).toBe(true);
    expect(seen.every((options) => options.budgetMs === 4321)).toBe(true);
  });

  it("resolves the host Machine's deepest existing ancestor through its daemon", async () => {
    const { executors, peer } = hub({
      methods: ['git.inspect'],
      answer: (call) => {
        if (call.method !== 'fs.stat') return undefined;
        const path = isRecord(call.params) ? call.params['path'] : undefined;

        return path === '/srv/trees'
          ? {
              value: { kind: 'directory', isLink: true, realPath: '/srv/real' },
            }
          : { value: { kind: 'missing', isLink: false } };
      },
    });

    await expect(
      executors.canonicalTarget(executors.locate('/srv/app'), '/srv/trees/a/b'),
    ).resolves.toBe(`${LOCAL_MACHINE}/srv/real/a/b`);
    // The host Machine's daemon decided the symlinked ancestor, not this
    // process.
    const machine = await peer.session(0);
    expect(
      machine.calls.some(
        (call) =>
          call.method === 'fs.stat' &&
          isRecord(call.params) &&
          call.params['path'] === '/srv/trees',
      ),
    ).toBe(true);
  });

  it('refuses a relative, empty, or escaping path before touching the disk', async () => {
    const { executors } = hub();
    const target = executors.locate('/srv/app');

    for (const value of ['relative/path', '/srv/app/../etc', '/srv/./app']) {
      await expect(
        executors.canonicalTarget(target, value),
      ).rejects.toMatchObject({
        code: 'invalid_path',
        message:
          'A worktree directory must be an absolute path without `.` or `..` segments.',
      });
    }
  });

  it('walks a Machine path through the daemon and renders one locator', async () => {
    const asked: Array<string> = [];

    const { executors } = hub({
      methods: ['git.inspect'],
      answer: (call) => {
        if (call.method !== 'fs.stat') return undefined;
        const path = isRecord(call.params) ? call.params['path'] : undefined;

        if (!isString(path)) return undefined;
        asked.push(path);

        return path === '/srv'
          ? { value: { kind: 'directory', isLink: false, realPath: '/srv' } }
          : { value: { kind: 'missing', isLink: false } };
      },
    });

    await expect(
      executors.canonicalTarget(
        executors.locate(LOCATOR),
        `${LOCATOR}/worktrees/a`,
      ),
    ).resolves.toBe(`${LOCATOR}/worktrees/a`);
    expect(asked).toStrictEqual([
      '/srv/app/worktrees/a',
      '/srv/app/worktrees',
      '/srv/app',
      '/srv',
    ]);
  });

  it('refuses a Machine ancestor that is not a directory', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answer: (call) =>
        call.method === 'fs.stat'
          ? {
              value: {
                kind: 'file',
                isLink: false,
                size: 4,
                // A file still carries a real path, so only the kind refuses it.
                realPath: '/srv/app',
              },
            }
          : undefined,
    });

    await expect(
      executors.canonicalTarget(
        executors.locate(LOCATOR),
        `${LOCATOR}/worktrees/a`,
      ),
    ).rejects.toMatchObject({
      code: 'invalid_path',
      message: 'A worktree parent on this Machine is not a directory.',
    });
  });

  it('keeps a Machine path whose ancestors all do not exist yet', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answer: (call) =>
        call.method === 'fs.stat'
          ? { value: { kind: 'missing', isLink: false } }
          : undefined,
    });

    await expect(
      executors.canonicalTarget(
        executors.locate(LOCATOR),
        `${LOCATOR}/worktrees/a`,
      ),
    ).resolves.toBe(`${LOCATOR}/worktrees/a`);
  });

  it('answers a daemon refusal of an ancestor with its own code', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answers: { 'fs.stat': { error: 'path_not_registered' } },
    });

    await expect(
      executors.canonicalTarget(
        executors.locate(LOCATOR),
        `${LOCATOR}/elsewhere/a`,
      ),
    ).rejects.toMatchObject({ code: 'path_not_registered' });
  });
});

describe('ExecutorGit.exists', () => {
  it("answers a host path from the host Machine's daemon", async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answer: (call) =>
        call.method === 'fs.stat'
          ? {
              value:
                call.params?.['path'] === '/srv/app'
                  ? { kind: 'directory', isLink: false, realPath: '/srv/app' }
                  : { kind: 'missing', isLink: false },
            }
          : undefined,
    });

    const target = executors.locate('/srv/app');

    await expect(executors.exists(target, '/srv/app')).resolves.toBe(true);
    await expect(executors.exists(target, '/srv/missing')).resolves.toBe(false);
  });

  it('answers a Machine path from the daemon', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answer: (call) =>
        call.method === 'fs.stat'
          ? {
              value:
                call.params?.['path'] === MACHINE_PATH
                  ? { kind: 'directory', isLink: false, realPath: MACHINE_PATH }
                  : { kind: 'missing', isLink: false },
            }
          : undefined,
    });

    const target = executors.locate(LOCATOR);

    await expect(executors.exists(target, LOCATOR)).resolves.toBe(true);
    await expect(executors.exists(target, `${LOCATOR}/missing`)).resolves.toBe(
      false,
    );
  });
});

describe('ExecutorGit.inspect', () => {
  it("inspects a host path through the host Machine's daemon", async () => {
    const { executors, peer } = hub({
      methods: ['git.inspect'],
      answers: {
        'git.inspect': {
          value: {
            ...IMPORTED,
            toplevel: `${LOCAL_MACHINE}/srv/app`,
            commonDir: `${LOCAL_MACHINE}/srv/app/.git`,
          },
        },
      },
    });

    const target = executors.locate('/srv/app');

    await expect(
      executors.inspect(target, `${LOCAL_MACHINE}/srv/app`),
    ).resolves.toEqual({
      ...IMPORTED,
      toplevel: `${LOCAL_MACHINE}/srv/app`,
      commonDir: `${LOCAL_MACHINE}/srv/app/.git`,
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.inspect')?.params,
    ).toMatchObject({
      path: '/srv/app',
      options: { displayPrefix: LOCAL_MACHINE },
    });
  });

  it('answers the daemon locators for a Machine path', async () => {
    const { executors, peer } = hub({
      methods: ['git.inspect', 'git.worktreeAdd'],
      answers: {
        'git.inspect': {
          value: {
            ...IMPORTED,
            toplevel: `machine://${NAS}${MACHINE_PATH}`,
            commonDir: `machine://${NAS}${MACHINE_PATH}/.git`,
          },
        },
      },
    });

    const target = executors.locate(LOCATOR);

    await expect(executors.inspect(target, LOCATOR)).resolves.toMatchObject({
      status: 'ok',
      toplevel: LOCATOR,
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.inspect')?.params,
    ).toMatchObject({
      path: MACHINE_PATH,
      envelope: { budgetMs: MACHINE_GIT_BUDGET_MS },
      options: { displayPrefix: `machine://${NAS}` },
    });
  });

  it('maps UNIMPLEMENTED to machine_update_required', async () => {
    const { executors } = hub({
      answers: { 'git.inspect': { unimplemented: true } },
    });

    const target = executors.locate(LOCATOR);

    const error = await rejectionOf(executors.inspect(target, LOCATOR));

    expect(error.code).toBe('machine_update_required');
    expect(error.message).toContain('Update the daemon on that Machine');
  });

  it('fails as machine_unavailable without quoting the transport', async () => {
    const { executors } = hub({
      openFailure: () =>
        'ssh: connect to host nas.example port 22: No route to host',
    });

    const target = executors.locate(LOCATOR);

    const error = await rejectionOf(executors.inspect(target, LOCATOR));

    // Registration answers this error's message as the HTTP response body, so
    // the ssh diagnostic stays in the hub's own logs.
    expect(error.code).toBe('machine_unavailable');
    expect(error.message).toBe(
      `The Machine ${NAS} is unavailable (unreachable).`,
    );
    expect(error.message).not.toContain('ssh:');
  });

  it('fails as machine_identity_mismatch when another id answers for the name', async () => {
    const peer = createProtocolPeer({
      roots: ['/srv'],
      methods: ['git.inspect'],
    });

    const connector = new MachineConnector({
      hubVersion: 'test-hub',
      machines: MACHINES,
      transportFactory: peer.factory,
      idleCloseMs: 1000,
      bindIdentity: () => Promise.resolve('mismatch'),
    });

    opened.push(connector);

    const executors = new ExecutorGit(connector);

    const error = await rejectionOf(
      executors.inspect(executors.locate(LOCATOR), LOCATOR),
    );

    expect(error.code).toBe('machine_identity_mismatch');
    // Nothing was sent, so a mutation's effect is not in doubt either.
    expect(error.sent).toBe(false);
    expect((await peer.session(0)).requests).toEqual([]);
  });

  it('marks only a mutation whose link dropped after sending as sent', async () => {
    const added = hub({
      methods: ['git.inspect', 'git.worktreeAdd'],
      answer: (call) =>
        call.method === 'git.worktreeAdd' ? { hold: true } : undefined,
    });

    const target = added.executors.locate(LOCATOR);

    const add = added.executors.worktreeAdd(target, {
      source: LOCATOR,
      branch: 'llame/probe',
      copySource: LOCATOR,
      directory: `${LOCATOR}/.llame-worktrees/probe/probe`,
      sourceUse: PATH_ACK,
      copySourceUse: PATH_ACK,
      destinationUse: PATH_ACK,
    });

    const addSession = await added.peer.session(0);
    await addSession.awaitRequests(1);
    addSession.drop();

    // The daemon received the request, so the add may have happened.
    await expect(add).rejects.toMatchObject({
      code: 'machine_unavailable',
      sent: true,
    });

    const removed = hub({
      methods: ['git.inspect', 'git.worktreeRemove'],
      answer: (call) =>
        call.method === 'git.worktreeRemove' ? { hold: true } : undefined,
    });

    const removal = removed.executors.removeWorktree(
      removed.executors.locate(LOCATOR),
      `${LOCATOR}/.llame-worktrees/probe/probe`,
      {
        operationId: 'operation-1',
        force: false,
        removalGuard: {
          epoch: '11111111-1111-4111-8111-111111111111',
          evidenceId: '22222222-2222-4222-8222-222222222222',
        },
      },
    );

    const removeSession = await removed.peer.session(0);
    await removeSession.awaitRequests(1);
    removeSession.drop();

    // A removal sent before the link dropped is a mutation too.
    await expect(removal).rejects.toMatchObject({
      code: 'machine_unavailable',
      sent: true,
    });

    const read = hub({
      methods: ['git.inspect'],
      answer: (call) =>
        call.method === 'git.inspect' ? { hold: true } : undefined,
    });

    const inspection = read.executors.inspect(
      read.executors.locate(LOCATOR),
      LOCATOR,
    );

    const readSession = await read.peer.session(0);
    await readSession.awaitRequests(1);
    readSession.drop();

    // A read writes nothing, so its loss is never an unknown outcome.
    await expect(inspection).rejects.toMatchObject({
      code: 'machine_unavailable',
      sent: false,
    });
  });

  it('keeps the daemon root refusal, and maps another refusal to git_failed', async () => {
    const refused = hub({
      methods: ['git.inspect'],
      answers: { 'git.inspect': { error: 'path_not_registered' } },
    });

    const target = refused.executors.locate(LOCATOR);

    await expect(refused.executors.inspect(target, LOCATOR)).rejects.toThrow(
      expect.objectContaining({ code: 'path_not_registered' }),
    );

    const invalid = hub({
      methods: ['git.inspect'],
      answers: { 'git.inspect': { error: 'invalid_argument' } },
    });

    await expect(
      invalid.executors.inspect(invalid.executors.locate(LOCATOR), LOCATOR),
    ).rejects.toThrow(expect.objectContaining({ code: 'git_failed' }));
  });

  it('fails as git_failed on an answer it cannot read', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answers: { 'git.inspect': { value: { status: 'ok' } } },
    });

    const target = executors.locate(LOCATOR);

    const error = await rejectionOf(executors.inspect(target, LOCATOR));

    expect(error.code).toBe('git_failed');
    expect(error.message).toContain('unusable');
  });
});

const OBSERVED: GitStateSuccess = {
  status: 'ok',
  toplevel: '/srv/app',
  rootRelative: '',
  branch: 'main',
  detached: false,
  head: 'a'.repeat(40),
  upstream: null,
  operation: null,
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  entries: [],
  omitted: 0,
  submodules: [],
  commits: [],
  remotes: [],
};

const STATE_INPUT = {
  gitEntry: `${LOCATOR}/.git`,
  limit: 5,
  submodules: 'check',
} as const;

describe('ExecutorGit.locateEntry', () => {
  it("locates a host path through the host Machine's daemon", async () => {
    const { executors, peer } = hub({
      methods: ['git.locate'],
      answers: {
        'git.locate': {
          value: {
            status: 'ok',
            gitEntry: `${LOCAL_MACHINE}/srv/app/.git`,
            kind: 'directory',
          },
        },
      },
    });

    const signal = new AbortController().signal;

    await expect(
      executors.locateEntry(executors.locate('/srv/app'), '/srv/app', {
        signal,
      }),
    ).resolves.toEqual({
      status: 'ok',
      gitEntry: `${LOCAL_MACHINE}/srv/app/.git`,
      kind: 'directory',
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.locate')?.params,
    ).toMatchObject({
      path: '/srv/app',
      options: { displayPrefix: LOCAL_MACHINE },
    });
  });

  it('sends the executor path and answers the entry as a locator', async () => {
    const { executors, peer } = hub({
      methods: ['git.locate'],
      answers: {
        'git.locate': {
          value: {
            status: 'ok',
            gitEntry: `machine://${NAS}${MACHINE_PATH}/.git`,
            kind: 'file',
          },
        },
      },
    });

    await expect(
      executors.locateEntry(executors.locate(LOCATOR), LOCATOR),
    ).resolves.toEqual({
      status: 'ok',
      gitEntry: `${LOCATOR}/.git`,
      kind: 'file',
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.locate')?.params,
    ).toMatchObject({
      path: MACHINE_PATH,
      options: { displayPrefix: `machine://${NAS}` },
    });
  });
});

describe('ExecutorGit.state', () => {
  it("reads a host state through the host Machine's daemon", async () => {
    const { executors, peer } = hub({
      methods: ['git.state'],
      answers: {
        'git.state': {
          value: { ...OBSERVED, toplevel: `${LOCAL_MACHINE}/srv/app` },
        },
      },
    });

    const signal = new AbortController().signal;

    await expect(
      executors.state(
        executors.locate('/srv/app'),
        '/srv/app',
        { ...STATE_INPUT, gitEntry: '/srv/app/.git', timeoutMs: 5000 },
        { signal },
      ),
    ).resolves.toEqual({
      ...OBSERVED,
      toplevel: `${LOCAL_MACHINE}/srv/app`,
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.state')?.params,
    ).toMatchObject({
      path: '/srv/app',
      gitEntry: '/srv/app/.git',
      limit: 5,
      submodules: 'check',
      timeoutMs: 5000,
      envelope: { budgetMs: 20_000 },
      options: { displayPrefix: LOCAL_MACHINE },
    });
  });

  it('sends executor paths for the path and the entry, and a deadline-based budget', async () => {
    const { executors, peer } = hub({
      methods: ['git.state'],
      answers: {
        'git.state': {
          value: { ...OBSERVED, toplevel: `machine://${NAS}${MACHINE_PATH}` },
        },
      },
    });

    await expect(
      executors.state(executors.locate(LOCATOR), LOCATOR, {
        ...STATE_INPUT,
        timeoutMs: 5000,
      }),
    ).resolves.toEqual({ ...OBSERVED, toplevel: LOCATOR });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.state')?.params,
    ).toMatchObject({
      envelope: { budgetMs: 20_000 },
      path: MACHINE_PATH,
      gitEntry: `${MACHINE_PATH}/.git`,
      limit: 5,
      submodules: 'check',
      timeoutMs: 5000,
    });
  });

  it('budgets the default deadline and omits an unset timeout', async () => {
    const { executors, peer } = hub({
      methods: ['git.state'],
      answers: { 'git.state': { value: { ...OBSERVED, toplevel: LOCATOR } } },
    });

    await executors.state(executors.locate(LOCATOR), LOCATOR, STATE_INPUT);

    const params = (await peer.session(0)).calls.find(
      (call) => call.method === 'git.state',
    )?.params;

    expect(params).toMatchObject({ envelope: { budgetMs: 25_000 } });
    expect(params).not.toHaveProperty('timeoutMs');
  });

  it('ends a Machine call when its signal aborts', async () => {
    const { executors, peer } = hub({
      methods: ['git.state'],
      answer: (call) =>
        call.method === 'git.state' ? { hold: true } : undefined,
    });

    const controller = new AbortController();

    const call = executors.state(
      executors.locate(LOCATOR),
      LOCATOR,
      STATE_INPUT,
      { signal: controller.signal },
    );

    const machine = await peer.session(0);
    await machine.awaitRequests(1);

    controller.abort(new Error('the caller gave up'));

    await expect(call).rejects.toThrow('was cancelled');
  });

  it('fails as git_failed on an unreadable answer', async () => {
    const { executors } = hub({
      methods: ['git.state'],
      answers: { 'git.state': { value: { ...OBSERVED, counts: 3 } } },
    });

    const error = await rejectionOf(
      executors.state(executors.locate(LOCATOR), LOCATOR, STATE_INPUT),
    );

    expect(error.code).toBe('git_failed');
    expect(error.message).toContain('unusable');
  });

  it('maps an UNIMPLEMENTED state method to machine_update_required', async () => {
    const { executors, peer } = hub({
      answers: { 'git.state': { unimplemented: true } },
    });

    const error = await rejectionOf(
      executors.state(executors.locate(LOCATOR), LOCATOR, STATE_INPUT),
    );

    expect(error.code).toBe('machine_update_required');
    expect((await peer.session(0)).requests).toContain('git.state');
  });
});

describe('ExecutorGit.worktreeAdd', () => {
  it('sends the executor paths of both the source and the directory', async () => {
    const { executors, peer } = hub({
      methods: ['git.worktreeAdd'],
      answers: {
        'git.worktreeAdd': {
          value: {
            status: 'ok',
            path: `machine://${NAS}/srv/trees/shop`,
            branch: 'llame/shop',
            head: 'b'.repeat(40),
          },
        },
      },
    });

    const target = executors.locate(LOCATOR);

    await expect(
      executors.worktreeAdd(target, {
        source: LOCATOR,
        branch: 'llame/shop',
        baseRef: 'HEAD',
        copySource: LOCATOR,
        directory: `machine://${NAS}/srv/trees/shop`,
        sourceUse: PATH_ACK,
        copySourceUse: PATH_ACK,
        destinationUse: PATH_ACK,
      }),
    ).resolves.toMatchObject({ status: 'ok', branch: 'llame/shop' });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.worktreeAdd')?.params,
    ).toMatchObject({
      source: MACHINE_PATH,
      branch: 'llame/shop',
      baseRef: 'HEAD',
      copySource: MACHINE_PATH,
      directory: '/srv/trees/shop',
      options: { displayPrefix: `machine://${NAS}` },
    });
  });
});

describe('ExecutorGit.worktreeList', () => {
  it('forwards the caller signal and remaining budget to the Git RPC', async () => {
    const signal = new AbortController().signal;
    let seen: MachineRequestOptions | undefined;

    const { executors } = hub({
      answer: (call, options) => {
        if (call.method !== 'git.worktreeList') return undefined;
        seen = options;

        return {
          value: {
            status: 'ok',
            mainRoot: `${LOCAL_MACHINE}/srv/app`,
            observedAt: '2026-11-30T12:00:00.000Z',
            expiresAt: '2026-11-30T12:00:05.000Z',
            complete: true,
            worktrees: [
              {
                path: `${LOCAL_MACHINE}/srv/app`,
                canonicalPath: `${LOCAL_MACHINE}/srv/app`,
                branch: 'main',
                head: 'a'.repeat(40),
                locked: false,
                prunable: false,
                pathState: 'present',
              },
            ],
          },
        };
      },
    });

    await expect(
      executors.worktreeList(executors.locate('/srv/app'), '/srv/app', {
        signal,
        budgetMs: 2345,
      }),
    ).resolves.toMatchObject({ status: 'ok' });

    expect(seen).toMatchObject({ signal, budgetMs: 2345 });
  });

  const LISTED: GitWorktreeListResult = {
    status: 'ok',
    mainRoot: '/srv/app',
    observedAt: '2026-11-30T12:00:00.000Z',
    expiresAt: '2026-11-30T12:00:05.000Z',
    complete: true,
    worktrees: [
      {
        path: '/srv/app',
        canonicalPath: '/srv/app',
        branch: 'main',
        head: 'a'.repeat(40),
        locked: false,
        prunable: false,
        pathState: 'present',
      },
    ],
  };

  it("lists a host repository through the host Machine's daemon", async () => {
    const { executors, peer } = hub({
      methods: ['git.worktreeList'],
      answers: {
        'git.worktreeList': {
          value: {
            ...LISTED,
            mainRoot: `${LOCAL_MACHINE}${LISTED.mainRoot}`,
            worktrees: LISTED.worktrees.map((entry) => ({
              ...entry,
              path: `${LOCAL_MACHINE}${entry.path}`,
              canonicalPath: `${LOCAL_MACHINE}${entry.canonicalPath}`,
            })),
          },
        },
      },
    });

    const target = executors.locate('/srv/app');

    await expect(executors.worktreeList(target, '/srv/app')).resolves.toEqual({
      ...LISTED,
      mainRoot: `${LOCAL_MACHINE}${LISTED.mainRoot}`,
      worktrees: LISTED.worktrees.map((entry) => ({
        ...entry,
        path: `${LOCAL_MACHINE}/srv/app`,
        canonicalPath: `${LOCAL_MACHINE}/srv/app`,
      })),
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.worktreeList')?.params,
    ).toMatchObject({
      source: '/srv/app',
      options: { displayPrefix: LOCAL_MACHINE },
    });
  });

  it('answers the daemon worktrees as locators for a Machine path', async () => {
    const { executors, peer } = hub({
      methods: ['git.worktreeList'],
      answers: {
        'git.worktreeList': {
          value: {
            status: 'ok',
            mainRoot: `machine://${NAS}${MACHINE_PATH}`,
            observedAt: '2026-11-30T12:00:00.000Z',
            expiresAt: '2026-11-30T12:00:05.000Z',
            complete: true,
            worktrees: [
              {
                path: `machine://${NAS}${MACHINE_PATH}`,
                canonicalPath: `machine://${NAS}${MACHINE_PATH}`,
                branch: 'main',
                head: 'a'.repeat(40),
                locked: false,
                prunable: false,
                pathState: 'present',
              },
              {
                path: `machine://${NAS}/srv/trees/shop`,
                canonicalPath: `machine://${NAS}/srv/trees/shop`,
                branch: null,
                head: null,
                locked: true,
                prunable: true,
                pathState: 'missing',
              },
            ],
          },
        },
      },
    });

    const target = executors.locate(LOCATOR);

    await expect(executors.worktreeList(target, LOCATOR)).resolves.toEqual({
      status: 'ok',
      mainRoot: LOCATOR,
      observedAt: '2026-11-30T12:00:00.000Z',
      expiresAt: '2026-11-30T12:00:05.000Z',
      complete: true,
      worktrees: [
        {
          path: LOCATOR,
          canonicalPath: LOCATOR,
          branch: 'main',
          head: 'a'.repeat(40),
          locked: false,
          prunable: false,
          pathState: 'present',
        },
        {
          path: `machine://${NAS}/srv/trees/shop`,
          canonicalPath: `machine://${NAS}/srv/trees/shop`,
          branch: null,
          head: null,
          locked: true,
          prunable: true,
          pathState: 'missing',
        },
      ],
    });
    const machine = await peer.session(0);
    expect(
      machine.calls.find((call) => call.method === 'git.worktreeList')?.params,
    ).toMatchObject({
      source: MACHINE_PATH,
      envelope: { budgetMs: MACHINE_GIT_BUDGET_MS },
      options: { displayPrefix: `machine://${NAS}` },
    });
  });

  it('fails as git_failed on a worktree outside the Machine prefix', async () => {
    const { executors } = hub({
      methods: ['git.worktreeList'],
      answers: {
        'git.worktreeList': {
          value: {
            status: 'ok',
            mainRoot: `machine://${NAS}${MACHINE_PATH}`,
            observedAt: '2026-11-30T12:00:00.000Z',
            expiresAt: '2026-11-30T12:00:05.000Z',
            complete: true,
            worktrees: [
              {
                path: 'machine://other/srv/app',
                canonicalPath: 'machine://other/srv/app',
                branch: 'main',
                head: 'a'.repeat(40),
                locked: false,
                prunable: false,
                pathState: 'present',
              },
            ],
          },
        },
      },
    });

    const target = executors.locate(LOCATOR);

    const error = await rejectionOf(executors.worktreeList(target, LOCATOR));

    expect(error.code).toBe('git_failed');
    expect(error.message).toContain('unusable');
  });
});

describe('ExecutorGit refusals', () => {
  it('states why a path cannot be addressed', async () => {
    const { executors } = hub();
    const machine = executors.locate(LOCATOR);

    expect(() => executors.locate('/srv/app\0')).toThrow(
      'A checkout path must not contain a NUL byte.',
    );
    expect(() => executors.locate('srv/app')).toThrow(
      'A checkout path must be absolute.',
    );
    expect(() => executors.locate('machine://Not A Name/srv/app')).toThrow(
      'A machine:// locator must name a Machine as [a-z0-9-], up to 63 characters.',
    );
    expect(() => executors.locate(`machine://${NAS}`)).toThrow(
      'A checkout path must name one Machine path.',
    );
    expect(() => executors.locate(`${LOCATOR}:12-14`)).toThrow(
      'A checkout path must not carry a read selector.',
    );
    expect(() => executors.address(machine, 'relative')).toThrow(
      'This path cannot be written as a Machine locator.',
    );
    await expect(
      executors.inspect(machine, `machine://${NAS}`),
    ).rejects.toThrow('This address does not name one Machine path.');
  });

  it('names the missing default and the unconfigured Machine', () => {
    const unset = hub(
      {},
      {
        hosts: { [NAS]: { destination: 'nas.example' } },
      },
    );

    expect(() => unset.executors.locate('/srv/app')).toThrow(
      'No machines.default is configured, so a bare path names no Machine.',
    );
    expect(() => unconfiguredHub().locate(LOCATOR)).toThrow(
      `No Machine named ${NAS} is configured, so its git surface cannot run.`,
    );
  });

  it('states the Machine canonical refusal', async () => {
    const missing = hub({
      methods: ['git.inspect'],
      answer: () => ({ value: { kind: 'missing', isLink: false } }),
    });

    await expect(
      missing.executors.canonical(missing.executors.locate(LOCATOR), LOCATOR),
    ).rejects.toThrow('The checkout path does not exist.');

    const file = hub({
      methods: ['git.inspect'],
      answer: () => ({ value: { kind: 'file', isLink: false, size: 12 } }),
    });

    await expect(
      file.executors.canonical(file.executors.locate(LOCATOR), LOCATOR),
    ).rejects.toThrow('The checkout path is not a directory.');

    const noRealPath = hub({
      methods: ['git.inspect'],
      answer: () => ({ value: { kind: 'directory', isLink: false } }),
    });

    await expect(
      noRealPath.executors.canonical(
        noRealPath.executors.locate(LOCATOR),
        LOCATOR,
      ),
    ).rejects.toThrow(`The Machine ${NAS} answered no real path for fs.stat.`);

    const unusable = hub({
      methods: ['git.inspect'],
      answer: () => ({ value: { kind: 'directory' } }),
    });

    await expect(
      unusable.executors.canonical(unusable.executors.locate(LOCATOR), LOCATOR),
    ).rejects.toThrow(
      `The Machine ${NAS} answered an unusable fs.stat result.`,
    );
  });

  it('names the method and the Machine of a refusal', async () => {
    const { executors } = hub({
      methods: ['git.inspect'],
      answers: { 'fs.stat': { error: 'invalid_argument' } },
    });

    await expect(
      executors.canonical(executors.locate(LOCATOR), LOCATOR),
    ).rejects.toThrow(`fs.stat failed on ${NAS}:`);
  });

  it('defaults a typed refusal to a read that left no effect', () => {
    const error = new ExecutorGitError('git_failed', 'git exited 1');

    // A read writes nothing, so an unspecified `sent` must never claim that a
    // request may have landed.
    expect(error).toMatchObject({
      name: 'ExecutorGitError',
      code: 'git_failed',
      message: 'git exited 1',
      sent: false,
    });
  });
});
