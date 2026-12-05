import { drizzle } from 'drizzle-orm/postgres-js';
import { asDouble } from '../testing/support';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { type Chat, type Run, type RunEvent } from '../db/schema';
import { ChatsRepository } from '../chats/chats-repository';
import { NativeReceiptsRepository } from './persistence/native-receipts-repository';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { RunRowFenceRepository } from './persistence/run-row-fence.repository';
import { NativeFilesRepository } from './native-files-repository';
import { renderToolResultText } from '../tools/model-text';

type StoredEvent = { eventType: string; payload: unknown };

/** A repository whose event query answers exactly `rows`. */
function repositoryOf(...rows: Array<StoredEvent>) {
  const db: Db = drizzle.mock();

  const query = db.select({
    eventType: schema.runEvents.eventType,
    payload: schema.runEvents.payload,
  });

  const terminal = Promise.resolve(rows);
  Object.assign(query, {
    from: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => terminal,
  });
  vi.spyOn(db, 'select').mockReturnValue(query);

  return new NativeFilesRepository(db);
}

describe('NativeFilesRepository prior outcomes', () => {
  it('identifies an unknown MCP dispatch without allowing a replay', async () => {
    const repository = repositoryOf({
      eventType: 'native.attempt',
      payload: { toolCallId: 'mcp-call', operation: 'mcp' },
    });

    await expect(repository.priorOutcome('run-1', 'mcp-call')).resolves.toEqual(
      {
        status: 'error',
        type: 'outcome_unknown',
        message:
          'A previous host command, mutation, or MCP operation may have executed; it will not be repeated.',
      },
    );
  });

  it('keeps the artifact locator of a settled error result', async () => {
    const repository = repositoryOf({
      eventType: 'native.result',
      payload: {
        toolCallId: 'bash-call',
        result: {
          status: 'error',
          type: 'command_failed',
          message: 'exit 1',
          artifact: 'artifact://bash-4/stderr',
        },
      },
    });

    await expect(
      repository.priorOutcome('run-1', 'bash-call'),
    ).resolves.toEqual({
      status: 'error',
      type: 'command_failed',
      message: 'exit 1',
      artifact: 'artifact://bash-4/stderr',
    });
  });

  it('keeps the left directory of a settled worktree failure, never in model text', async () => {
    const repository = repositoryOf({
      eventType: 'native.result',
      payload: {
        toolCallId: 'enter-call',
        result: {
          status: 'error',
          type: 'worktree_failed',
          message: 'copy failed: .env',
          leftDirectory: '/work/trees/entry-1',
        },
      },
    });

    const replayed = await repository.priorOutcome('run-1', 'enter-call');

    expect(replayed).toEqual({
      status: 'error',
      type: 'worktree_failed',
      message: 'copy failed: .env',
      leftDirectory: '/work/trees/entry-1',
    });
    expect(replayed).toBeDefined();
    expect(renderToolResultText('enter_workspace', replayed!)).not.toContain(
      '/work/trees/entry-1',
    );
  });

  it('drops an artifact value that is not a locator', async () => {
    const repository = repositoryOf({
      eventType: 'native.result',
      payload: {
        toolCallId: 'bash-call',
        result: {
          status: 'error',
          type: 'command_failed',
          message: 'exit 1',
          artifact: 'x',
        },
      },
    });

    await expect(
      repository.priorOutcome('run-1', 'bash-call'),
    ).resolves.toEqual({
      status: 'error',
      type: 'command_failed',
      message: 'exit 1',
    });
  });

  it('treats any other recorded status as the unknown outcome', async () => {
    const repository = repositoryOf({
      eventType: 'native.result',
      payload: {
        toolCallId: 'bash-call',
        result: { status: 'pending', artifact: 'artifact://bash-4/stdout' },
      },
    });

    await expect(
      repository.priorOutcome('run-1', 'bash-call'),
    ).resolves.toEqual({
      status: 'error',
      type: 'outcome_unknown',
      message:
        'A previous host command, mutation, or MCP operation may have executed; it will not be repeated.',
    });
  });

  it('keeps the artifact locator of a settled success result', async () => {
    const repository = repositoryOf({
      eventType: 'native.result',
      payload: {
        toolCallId: 'bash-call',
        result: {
          status: 'success',
          exitCode: 0,
          artifact: 'artifact://bash-4/stdout',
        },
      },
    });

    await expect(
      repository.priorOutcome('run-1', 'bash-call'),
    ).resolves.toEqual({
      status: 'success',
      exitCode: 0,
      artifact: 'artifact://bash-4/stdout',
    });
  });
});

describe('NativeFilesRepository host-promotion recovery', () => {
  const fallback = {
    status: 'error',
    type: 'outcome_unknown',
    message: 'The host command is still unresolved.',
  } as const;

  afterEach(() => vi.restoreAllMocks());

  function setup(
    lockedRun: Run | undefined,
    prior: RunEvent | undefined,
    attemptExists = true,
  ) {
    const db: Db = drizzle.mock();
    const candidate = asDouble<Run>({ chatId: 'chat-1' });

    vi.spyOn(RunsRepository.prototype, 'findById').mockResolvedValue(candidate);

    const chatLock = vi
      .spyOn(ChatsRepository.prototype, 'lock')
      .mockResolvedValue(asDouble<Chat>({}));

    const lock = vi
      .spyOn(RunRowFenceRepository.prototype, 'lockHostPromotionRecovery')
      .mockResolvedValue(lockedRun);

    vi.spyOn(
      NativeReceiptsRepository.prototype,
      'findNativeResult',
    ).mockResolvedValue(prior);

    vi.spyOn(
      NativeReceiptsRepository.prototype,
      'hasNativeAttempt',
    ).mockResolvedValue(attemptExists);

    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockResolvedValue(asDouble<RunEvent>({}));

    return {
      repository: new NativeFilesRepository(db),
      chatLock,
      lock,
      append,
    };
  }

  it('publishes the fallback as recovery winner while holding the current Run lock', async () => {
    const run = asDouble<Run>({ activeAttemptId: 'attempt-1' });
    const { repository, chatLock, lock, append } = setup(run, undefined);

    await expect(
      repository.recoverHostPromotion({
        runId: 'run-1',
        userId: 'owner-1',
        attemptId: 'attempt-1',
        toolCallId: 'call-1',
        result: fallback,
      }),
    ).resolves.toEqual({ disposition: 'recovery_won', result: fallback });

    expect(lock).toHaveBeenCalledWith('run-1', 'owner-1', 'attempt-1');
    expect(chatLock).toHaveBeenCalledWith('chat-1', 'owner-1');
    expect(chatLock.mock.invocationCallOrder[0]).toBeLessThan(
      lock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(append).toHaveBeenCalledWith('run-1', 'native.result', {
      toolCallId: 'call-1',
      result: fallback,
    });
  });

  it('does not create a native.result without a prior native.attempt', async () => {
    const run = asDouble<Run>({ activeAttemptId: 'attempt-1' });
    const { repository, append } = setup(run, undefined, false);

    await expect(
      repository.recoverHostPromotion({
        runId: 'run-1',
        userId: 'owner-1',
        attemptId: 'attempt-1',
        toolCallId: 'call-1',
        result: fallback,
      }),
    ).resolves.toEqual({ disposition: 'fenced', result: fallback });

    expect(append).not.toHaveBeenCalled();
  });

  it('returns the promotion receipt rather than replacing it', async () => {
    const run = asDouble<Run>({ activeAttemptId: 'attempt-1' });

    const prior: RunEvent = {
      sequence: 1,
      runId: 'run-1',
      eventType: 'native.result',
      payload: {
        toolCallId: 'call-1',
        result: { status: 'success', backgrounded: true, job: 'job://bash-7' },
      },
      createdAt: new Date(),
    };

    const { repository, append } = setup(run, prior);

    await expect(
      repository.recoverHostPromotion({
        runId: 'run-1',
        userId: 'owner-1',
        attemptId: 'attempt-1',
        toolCallId: 'call-1',
        result: fallback,
      }),
    ).resolves.toEqual({
      disposition: 'receipt',
      result: { status: 'success', backgrounded: true, job: 'job://bash-7' },
    });

    expect(append).not.toHaveBeenCalled();
  });

  it('does not append when the Run was already terminal or reclaimed', async () => {
    const { repository, append } = setup(undefined, undefined);

    await expect(
      repository.recoverHostPromotion({
        runId: 'run-1',
        userId: 'owner-1',
        attemptId: 'attempt-1',
        toolCallId: 'call-1',
        result: fallback,
      }),
    ).resolves.toEqual({ disposition: 'fenced', result: fallback });

    expect(append).not.toHaveBeenCalled();
  });
});

type SelectChain = {
  from: () => SelectChain;
  where: () => SelectChain;
  orderBy: () => SelectChain;
  for: () => SelectChain;
  limit: () => Promise<Array<unknown> | undefined>;
};

/** A repository whose successive queries answer `answers` in order, recording each. */
function sequencedRepository(...answers: Array<Array<unknown>>) {
  const pending = [...answers];

  const chain: SelectChain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    for: () => chain,
    limit: () => Promise.resolve(pending.shift()),
  };

  const select = vi.fn(() => chain);
  const db = asDouble<Db>({ select });

  return { repository: new NativeFilesRepository(db), select };
}

describe('NativeFilesRepository.isCurrentDelivery', () => {
  const base = { runId: 'run-1', userId: 'user-1' };

  it('is false without reading anything when the caller has no delivery sequence', async () => {
    const { repository, select } = sequencedRepository();

    await expect(
      repository.isCurrentDelivery({ ...base, deliverySequence: undefined }),
    ).resolves.toBe(false);
    expect(select).not.toHaveBeenCalled();
  });

  it('is false when the Run row is not visible to the owner', async () => {
    const { repository, select } = sequencedRepository([]);

    await expect(
      repository.isCurrentDelivery({ ...base, deliverySequence: 3 }),
    ).resolves.toBe(false);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('is true when the latest started sequence is the caller sequence', async () => {
    const { repository } = sequencedRepository(
      [{ activeAttemptId: 'attempt-9' }],
      [{ sequence: 3 }],
    );

    await expect(
      repository.isCurrentDelivery({ ...base, deliverySequence: 3 }),
    ).resolves.toBe(true);
  });

  it('is false when a later started sequence superseded the caller sequence', async () => {
    const { repository } = sequencedRepository(
      [{ activeAttemptId: 'attempt-9' }],
      [{ sequence: 7 }],
    );

    await expect(
      repository.isCurrentDelivery({ ...base, deliverySequence: 3 }),
    ).resolves.toBe(false);
  });

  it('is false for a named attempt that is no longer the active attempt', async () => {
    const { repository, select } = sequencedRepository(
      [{ activeAttemptId: 'attempt-2' }],
      [{ sequence: 3 }],
    );

    await expect(
      repository.isCurrentDelivery({
        ...base,
        deliverySequence: 3,
        attemptId: 'attempt-1',
      }),
    ).resolves.toBe(false);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('is true for a named attempt that is the active attempt', async () => {
    const { repository } = sequencedRepository(
      [{ activeAttemptId: 'attempt-1' }],
      [{ sequence: 3 }],
    );

    await expect(
      repository.isCurrentDelivery({
        ...base,
        deliverySequence: 3,
        attemptId: 'attempt-1',
      }),
    ).resolves.toBe(true);
  });
});

describe('NativeFilesRepository.isCurrentUnfinishedDelivery', () => {
  const base = { runId: 'run-1', userId: 'user-1' };

  it('is false without reading anything when the caller has no delivery sequence', async () => {
    const { repository, select } = sequencedRepository();

    await expect(
      repository.isCurrentUnfinishedDelivery({
        ...base,
        deliverySequence: undefined,
      }),
    ).resolves.toBe(false);
    expect(select).not.toHaveBeenCalled();
  });
});

describe('NativeFilesRepository.begin effect admission', () => {
  afterEach(() => vi.restoreAllMocks());

  const edit = {
    runId: 'run-1',
    userId: 'owner-1',
    fence: { bound: false },
    deliverySequence: 4,
    attemptId: 'attempt-1',
    toolCallId: 'call-1',
    operation: 'edit',
    path: 'machine://host-a/work/a.ts',
  } as const;

  const executorUnavailableResult = {
    status: 'error',
    type: 'executor_unavailable',
    message: 'This Run cannot use this native executor.',
  };

  function admitted(answers: Array<Array<unknown>>) {
    const append = vi
      .spyOn(RunEventsRepository.prototype, 'append')
      .mockResolvedValue(asDouble<RunEvent>({}));

    return { ...sequencedRepository(...answers), append };
  }

  it('refuses a cancel-requested Run and records no native attempt', async () => {
    const { repository, append } = admitted([
      [
        {
          activeAttemptId: 'attempt-1',
          status: 'running',
          cancelRequestedAt: new Date(),
        },
      ],
    ]);

    await expect(repository.begin(edit)).resolves.toEqual(
      executorUnavailableResult,
    );
    expect(append).not.toHaveBeenCalled();
  });

  it('refuses a finished Run and records no native attempt', async () => {
    const { repository, append } = admitted([
      [
        {
          activeAttemptId: 'attempt-1',
          status: 'completed',
          cancelRequestedAt: null,
        },
      ],
    ]);

    await expect(
      repository.begin({ ...edit, operation: 'worktree' }),
    ).resolves.toEqual(executorUnavailableResult);
    expect(append).not.toHaveBeenCalled();
  });

  it('records the attempt of an uncancelled running Run', async () => {
    const { repository, append } = admitted([
      [
        {
          activeAttemptId: 'attempt-1',
          status: 'running',
          cancelRequestedAt: null,
        },
      ],
      [{ sequence: 4 }],
      [],
    ]);

    await expect(repository.begin(edit)).resolves.toBeUndefined();
    expect(append).toHaveBeenCalledWith('run-1', 'native.attempt', {
      toolCallId: 'call-1',
      operation: 'edit',
      path: 'machine://host-a/work/a.ts',
    });
  });
});
