import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '@workspace/machine-protocol';
import { isRecord } from '@workspace/runtime-safety';

import { MACHINE_BINARY, stopLocalDaemon } from '../../testing/local-daemon';
import { createLocalChildTransportFactory } from '../local-child-transport';
import { MachineSession } from '../machine-session';

const NAME = 'git-wire-test';
const OPTIONS = { displayPrefix: `machine://${NAME}` };
const ENVELOPE = { budgetMs: 60_000 };

async function admitCreationUses(
  session: MachineSession,
  source: string,
  copySource: string,
  destination: string,
) {
  const admit = async (input: {
    readonly path: string;
    readonly fileOperation: boolean;
  }) => {
    const response = await session.clients.machine.registerExecutionPathUse(
      { useId: randomUUID(), ...input },
      session.callOptions(),
    );

    if (response.result.case !== 'ack')
      throw new Error(
        `creation path admission refused: ${response.result.case === 'failure' ? response.result.value.reason : 'empty'}`,
      );

    return response.result.value;
  };

  const sourceUse = await admit({ path: source, fileOperation: false });
  const copySourceUse = await admit({ path: copySource, fileOperation: false });

  const destinationUse = await admit({
    path: destination,
    fileOperation: true,
  });

  return {
    sourceUse,
    copySourceUse,
    destinationUse,
  };
}

async function releaseCreationUses(
  session: MachineSession,
  uses: Awaited<ReturnType<typeof admitCreationUses>>,
): Promise<void> {
  for (const ack of Object.values(uses))
    await session.clients.machine.releaseExecutionPathUse(
      { ack },
      session.callOptions(),
    );
}

describe('Git wire handlers against the real daemon', () => {
  let configDir: string;
  let stateDir: string;
  let root: string;
  let repository: string;
  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), 'llame-git-wire-config-'));
    stateDir = mkdtempSync(join(tmpdir(), 'llame-git-wire-state-'));
    root = realpathSync(mkdtempSync(join(tmpdir(), 'llame-git-wire-root-')));
    repository = join(root, 'repo');
    execFileSync('git', ['init', '-b', 'main', repository]);
    execFileSync('git', [
      '-C',
      repository,
      'config',
      'user.email',
      'test@example.invalid',
    ]);
    execFileSync('git', [
      '-C',
      repository,
      'config',
      'user.name',
      'Git wire test',
    ]);
    writeFileSync(join(repository, 'README.md'), 'real daemon git test\n');
    writeFileSync(join(repository, '.gitignore'), '.env\n');
    execFileSync('git', ['-C', repository, 'add', 'README.md', '.gitignore']);
    execFileSync('git', ['-C', repository, 'commit', '-m', 'initial']);
    writeFileSync(join(repository, '.env'), 'SECRET=copied\n');
    writeFileSync(join(repository, '.worktreeinclude'), '.env\n');
    execFileSync(MACHINE_BINARY, ['paths', 'add', root, '--recursive'], {
      env: {
        ...process.env,
        LLAME_MACHINE_CONFIG_DIR: configDir,
        LLAME_MACHINE_STATE_DIR: stateDir,
      },
      stdio: 'pipe',
    });
  });
  afterAll(() => {
    try {
      stopLocalDaemon(stateDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('inspects, reads state, and adds/lists/removes a worktree through v3', async () => {
    const factory = createLocalChildTransportFactory({
      command: MACHINE_BINARY,
      env: {
        ...process.env,
        LLAME_MACHINE_CONFIG_DIR: configDir,
        LLAME_MACHINE_STATE_DIR: stateDir,
      },
    });

    const session = new MachineSession({
      name: NAME,
      transport: factory.open({ name: NAME }),
      hubVersion: `0.0.0-${PROTOCOL_VERSION}`,
    });

    const path = `machine://${NAME}${repository}`;
    const worktreePath = join(root, 'tree');

    try {
      const inspect = await session.call('git.inspect', {
        envelope: ENVELOPE,
        path,
        options: OPTIONS,
      });

      expect(inspect).toMatchObject({
        status: 'ok',
        toplevel: path,
        linked: false,
      });

      const locate = await session.call('git.locate', {
        envelope: ENVELOPE,
        path,
        options: OPTIONS,
      });

      expect(locate).toEqual({
        status: 'ok',
        gitEntry: `${path}/.git`,
        kind: 'directory',
      });

      const state = await session.call('git.state', {
        envelope: ENVELOPE,
        path,
        gitEntry: `${path}/.git`,
        limit: 10,
        submodules: 'skip',
        options: OPTIONS,
      });

      expect(state).toMatchObject({
        status: 'ok',
        toplevel: path,
        branch: 'main',
        detached: false,
        commits: [{ subject: 'initial' }],
      });

      const wrongUses = await admitCreationUses(
        session,
        repository,
        repository,
        worktreePath,
      );

      const refused = await session.call('git.worktreeAdd', {
        ...wrongUses,
        sourceUse: {
          ...wrongUses.sourceUse,
          evidenceId: randomUUID(),
        },
        envelope: ENVELOPE,
        source: path,
        branch: 'git-wire-wrong-proof',
        copySource: path,
        directory: `machine://${NAME}${worktreePath}`,
        options: OPTIONS,
      });

      expect(refused).toMatchObject({
        status: 'error',
        type: 'removal_protection_conflict',
      });
      expect(existsSync(worktreePath)).toBe(false);
      await releaseCreationUses(session, wrongUses);

      const uses = await admitCreationUses(
        session,
        repository,
        repository,
        worktreePath,
      );

      const added = await session.call('git.worktreeAdd', {
        ...uses,
        envelope: ENVELOPE,
        source: path,
        branch: 'git-wire-branch',
        copySource: path,
        directory: `machine://${NAME}${worktreePath}`,
        options: OPTIONS,
      });

      expect(added).toMatchObject({
        status: 'ok',
        path: `machine://${NAME}${worktreePath}`,
        branch: 'git-wire-branch',
      });
      // The daemon copies the selected ignored file, and the result carries no bytes.
      expect(readFileSync(join(worktreePath, '.env'), 'utf8')).toBe(
        'SECRET=copied\n',
      );
      expect(JSON.stringify(added)).not.toContain('copied');

      await releaseCreationUses(session, uses);

      const listed = await session.call('git.worktreeList', {
        envelope: ENVELOPE,
        source: path,
        options: OPTIONS,
      });

      const worktrees =
        isRecord(listed) &&
        listed['status'] === 'ok' &&
        Array.isArray(listed['worktrees'])
          ? listed['worktrees']
          : [];

      expect(
        worktrees.some(
          (worktree) =>
            isRecord(worktree) &&
            worktree['path'] === `machine://${NAME}${worktreePath}` &&
            worktree['branch'] === 'git-wire-branch',
        ),
      ).toBe(true);

      const operationId = randomUUID();

      const prepared = await session.clients.machine.prepareWorktreeRemoval(
        { operationId, path: worktreePath, force: false },
        session.callOptions(),
      );

      if (prepared.result.case !== 'ack')
        throw new Error(
          'removal preparation did not return an acknowledgement',
        );

      const removed = await session.call('git.worktreeRemove', {
        envelope: ENVELOPE,
        path: `machine://${NAME}${worktreePath}`,
        operationId,
        force: false,
        removalGuard: prepared.result.value,
        options: OPTIONS,
      });

      expect(removed).toEqual({ status: 'ok' });
      await session.clients.machine.releaseWorktreeRemoval(
        { ack: prepared.result.value },
        session.callOptions(),
      );
    } finally {
      session.close();
    }
  });

  it('reports a refused manifest as copy_failed with no manifest text', async () => {
    const factory = createLocalChildTransportFactory({
      command: MACHINE_BINARY,
      env: {
        ...process.env,
        LLAME_MACHINE_CONFIG_DIR: configDir,
        LLAME_MACHINE_STATE_DIR: stateDir,
      },
    });

    const session = new MachineSession({
      name: NAME,
      transport: factory.open({ name: NAME }),
      hubVersion: `0.0.0-${PROTOCOL_VERSION}`,
    });

    const source = join(root, 'bad-manifest');
    const target = join(root, 'bad-tree');
    execFileSync('git', ['clone', '--quiet', repository, source]);
    writeFileSync(join(source, '.worktreeinclude'), '../SECRET_PATTERN\n');

    try {
      const uses = await admitCreationUses(session, source, source, target);

      const added = await session.call('git.worktreeAdd', {
        ...uses,
        envelope: ENVELOPE,
        source: `machine://${NAME}${source}`,
        branch: 'git-wire-bad',
        copySource: `machine://${NAME}${source}`,
        directory: `machine://${NAME}${target}`,
        options: OPTIONS,
      });

      expect(added).toMatchObject({ status: 'error', type: 'copy_failed' });
      expect(JSON.stringify(added)).not.toContain('SECRET_PATTERN');
      // The worktree is retained for the owner to inspect.
      expect(existsSync(target)).toBe(true);
      await releaseCreationUses(session, uses);
    } finally {
      session.close();
    }
  });

  it('refuses creation path admission while an overlapping removal is prepared', async () => {
    const factory = createLocalChildTransportFactory({
      command: MACHINE_BINARY,
      env: {
        ...process.env,
        LLAME_MACHINE_CONFIG_DIR: configDir,
        LLAME_MACHINE_STATE_DIR: stateDir,
      },
    });

    const session = new MachineSession({
      name: NAME,
      transport: factory.open({ name: NAME }),
      hubVersion: `0.0.0-${PROTOCOL_VERSION}`,
    });

    const operationId = randomUUID();

    try {
      const prepared = await session.clients.machine.prepareWorktreeRemoval(
        { operationId, path: repository, force: false },
        session.callOptions(),
      );

      if (prepared.result.case !== 'ack')
        throw new Error(
          'removal preparation did not return an acknowledgement',
        );

      const blocked = await session.clients.machine.registerExecutionPathUse(
        { useId: randomUUID(), path: repository, fileOperation: false },
        session.callOptions(),
      );

      expect(blocked.result.case).toBe('failure');
      await session.clients.machine.releaseWorktreeRemoval(
        { ack: prepared.result.value },
        session.callOptions(),
      );
    } finally {
      session.close();
    }
  });
});
