/**
 * The single-flight part of admission (durable-runs): what counts as a live
 * blocking Run, and the bounded job-state read that decides it. The stuck-Run
 * expiry itself is covered by the follow-up integration suite; these are the
 * branches that pick between 409 and expiry.
 */

import { ConflictException } from '@nestjs/common';

import { type Run } from '../../db/schema';
import { type Db } from '../../db/tenant-db.service';
import { type InstanceConfigReader } from '../../instance-config/instance-config.service';
import { BUILT_IN_DEFAULTS } from '../../instance-config/stead-config-defaults';
import { type JobState } from '../../queue/queue';
import { type RunDispatcher } from '../../runs/run-dispatch.service';
import { type RunWaitService } from '../../runs/run-wait.service';
import {
  RunEventsRepository,
  RunsRepository,
} from '../../runs/runs-repository';
import { asDouble } from '../../testing/support';
import { clearActiveRunSlot, notifyLiveRunSteering } from './chat-admission';

const now = new Date('2026-10-27T00:00:00.000Z');

const blockingRun: Run = {
  id: 'run-blocking',
  kind: 'turn',
  origin: 'owner',
  chatId: 'chat-id',
  messageId: 'message-id',
  userId: 'user-id',
  modelId: 'system:openai:gpt-5.4-mini',
  selector: 'system:openai:gpt-5.4-mini',
  status: 'running_model',
  workerId: 'worker-1',
  activeAttemptId: 'attempt-1',
  completedAttemptId: null,
  turnToolAvailability: null,
  cancelRequestedAt: null,
  error: null,
  createdAt: now,
  startedAt: now,
  finishedAt: null,
  effort: null,
  selectedEffort: null,
  selectionRevision: null,
  permissionMode: 'default',
  followUpAction: null,
  sourceRunId: null,
  wakeGeneration: 0,
  currentJobId: null,
  awaiting: null,
};

function makeApi(state: JobState) {
  // Every repository call is prototype-spied; the transaction handle only has
  // to exist for `new RunsRepository(tx)` / `new RunEventsRepository(tx)`.
  const tx = asDouble<Db>({});

  const jobState = vi.fn<RunDispatcher['jobState']>(() =>
    Promise.resolve(state),
  );

  const runWait: Pick<
    RunWaitService,
    'wakeForChatInTransaction' | 'wakeInTransaction'
  > = {
    wakeForChatInTransaction: vi.fn(() => Promise.resolve(false)),
    wakeInTransaction: vi.fn(() => Promise.resolve(false)),
  };

  const findActiveByChatId = vi
    .spyOn(RunsRepository.prototype, 'findActiveByChatId')
    .mockResolvedValue(blockingRun);

  const markFinished = vi.spyOn(RunsRepository.prototype, 'markFinished');
  const append = vi.spyOn(RunEventsRepository.prototype, 'append');
  const instanceConfig: InstanceConfigReader = { config: BUILT_IN_DEFAULTS };
  const dispatch: Pick<RunDispatcher, 'jobState'> = { jobState };

  const slot = {
    tx,
    chatId: blockingRun.chatId,
    userId: blockingRun.userId,
    dispatch,
    instanceConfig,
    runWait,
  };

  return { slot, jobState, findActiveByChatId, markFinished, append, runWait };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('clearActiveRunSlot', () => {
  it('refuses the Chat while the blocking Run’s job is retrying', async () => {
    const { slot, markFinished } = makeApi('retrying');

    await expect(clearActiveRunSlot(slot)).rejects.toMatchObject({
      constructor: ConflictException,
      message: 'Another run is already in flight for this chat',
    });
    expect(markFinished).not.toHaveBeenCalled();
  });

  it('clears the job-state read timeout once the state arrives', async () => {
    vi.useFakeTimers();
    const { slot } = makeApi('active');

    // The live state still refuses the Chat, but the bounded wait that
    // produced it must not leave its timer behind.
    await expect(clearActiveRunSlot(slot)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(vi.getTimerCount()).toBe(0);
  });
  it('reads the recorded current job without initial grace', async () => {
    const { slot, jobState, findActiveByChatId } = makeApi('active');
    const currentJobId = 'wake-job-uuid';
    findActiveByChatId.mockResolvedValue({
      ...blockingRun,
      currentJobId,
    });

    await expect(clearActiveRunSlot(slot)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(jobState).toHaveBeenCalledWith(currentJobId);
  });
  it('expires a recorded job immediately when queue state is absent', async () => {
    const { slot, jobState, findActiveByChatId, markFinished } =
      makeApi('absent');

    markFinished.mockResolvedValue(undefined);
    const currentJobId = 'missing-wake-job';
    findActiveByChatId.mockResolvedValue({
      ...blockingRun,
      startedAt: new Date(),
      currentJobId,
    });

    await clearActiveRunSlot(slot);

    expect(jobState).toHaveBeenCalledWith(currentJobId);
    expect(markFinished).toHaveBeenCalledWith(
      blockingRun.id,
      blockingRun.userId,
      'expired',
      expect.anything(),
    );
  });
  it('keeps the initial run job grace when its queue state is absent', async () => {
    const { slot, jobState, markFinished, findActiveByChatId } =
      makeApi('absent');

    findActiveByChatId.mockResolvedValue({
      ...blockingRun,
      startedAt: new Date(),
      currentJobId: null,
    });

    await expect(clearActiveRunSlot(slot)).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(jobState).toHaveBeenCalledWith(blockingRun.id);
    expect(markFinished).not.toHaveBeenCalled();
  });
});

describe('notifyLiveRunSteering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const runWait: Pick<RunWaitService, 'wakeForChatInTransaction'> = {
    wakeForChatInTransaction: vi.fn(() => Promise.resolve(false)),
  };

  it('sends the interrupt pointer for the live Run of the Chat', async () => {
    const execute = vi.fn(() => Promise.resolve([]));
    const tx = asDouble<Db>({ execute });

    const find = vi
      .spyOn(RunsRepository.prototype, 'findActiveByChatId')
      .mockResolvedValue(blockingRun);

    await notifyLiveRunSteering(
      tx,
      { chatId: 'chat-id', userId: 'user-id' },
      'interrupt',
      runWait,
    );

    expect(find).toHaveBeenCalledWith('chat-id', 'user-id');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(execute.mock.calls)).toContain(
      JSON.stringify(
        JSON.stringify({ runId: blockingRun.id, kind: 'interrupt' }),
      ),
    );
  });

  it('sends the steer pointer for a steer item', async () => {
    const execute = vi.fn(() => Promise.resolve([]));

    vi.spyOn(RunsRepository.prototype, 'findActiveByChatId').mockResolvedValue(
      blockingRun,
    );
    await notifyLiveRunSteering(
      asDouble<Db>({ execute }),
      { chatId: 'chat-id', userId: 'user-id' },
      'steer',
      runWait,
    );

    expect(JSON.stringify(execute.mock.calls)).toContain(
      JSON.stringify(JSON.stringify({ runId: blockingRun.id, kind: 'steer' })),
    );
  });

  it.each(['steer', 'interrupt'] as const)(
    'wakes a Run awaiting jobs for a %s item instead of notifying its worker',
    async (kind) => {
      const execute = vi.fn(() => Promise.resolve([]));
      const tx = asDouble<Db>({ execute });

      const awaitingRun = {
        ...blockingRun,
        status: 'awaiting_jobs' as const,
        workerId: null,
        activeAttemptId: null,
        awaiting: {
          kind: 'jobs' as const,
          toolCallId: 'tool-call-id',
          toolInput: { jobs: ['job-id'] },
          jobIds: ['job-id'],
          deadline: '2026-10-27T01:00:00.000Z',
        },
      };

      const wakeForChatInTransaction = vi.fn(() => Promise.resolve(true));

      vi.spyOn(
        RunsRepository.prototype,
        'findActiveByChatId',
      ).mockResolvedValue(awaitingRun);

      await notifyLiveRunSteering(
        tx,
        { chatId: 'chat-id', userId: 'user-id' },
        kind,
        { wakeForChatInTransaction },
      );

      expect(wakeForChatInTransaction).toHaveBeenCalledWith(tx, {
        chatId: 'chat-id',
        userId: 'user-id',
        kind,
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it('notifies a queued Run that still carries awaiting jobs data', async () => {
    const execute = vi.fn(() => Promise.resolve([]));
    const tx = asDouble<Db>({ execute });
    const wakeForChatInTransaction = vi.fn(() => Promise.resolve(true));

    const queuedRun = {
      ...blockingRun,
      status: 'queued' as const,
      activeAttemptId: null,
      workerId: null,
      awaiting: {
        kind: 'jobs' as const,
        toolCallId: 'tool-call-id',
        toolInput: { jobs: ['job-id'] },
        jobIds: ['job-id'],
        deadline: '2026-10-27T01:00:00.000Z',
      },
    };

    vi.spyOn(RunsRepository.prototype, 'findActiveByChatId').mockResolvedValue(
      queuedRun,
    );

    await notifyLiveRunSteering(
      tx,
      { chatId: 'chat-id', userId: 'user-id' },
      'steer',
      { wakeForChatInTransaction },
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(execute.mock.calls)).toContain(
      JSON.stringify(JSON.stringify({ runId: queuedRun.id, kind: 'steer' })),
    );
    expect(wakeForChatInTransaction).not.toHaveBeenCalled();
  });

  it('leaves steering pending for a Run awaiting quota', async () => {
    const execute = vi.fn(() => Promise.resolve([]));
    const wakeForChatInTransaction = vi.fn(() => Promise.resolve(true));
    const tx = asDouble<Db>({ execute });

    vi.spyOn(RunsRepository.prototype, 'findActiveByChatId').mockResolvedValue({
      ...blockingRun,
      status: 'awaiting_quota',
      activeAttemptId: null,
      awaiting: {
        kind: 'quota',
        failureClass: 'rate_limited',
        resetsAt: '2026-10-27T02:00:00.000Z',
        wakeAt: '2026-10-27T02:01:00.000Z',
        resumeAt: 'request',
        waitCount: 1,
      },
    });

    await notifyLiveRunSteering(
      tx,
      { chatId: 'chat-id', userId: 'user-id' },
      'steer',
      { wakeForChatInTransaction },
    );

    expect(wakeForChatInTransaction).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('sends nothing when the Chat holds no live Run', async () => {
    const execute = vi.fn(() => Promise.resolve([]));
    vi.spyOn(RunsRepository.prototype, 'findActiveByChatId').mockResolvedValue(
      undefined,
    );

    await notifyLiveRunSteering(
      asDouble<Db>({ execute }),
      { chatId: 'chat-id', userId: 'user-id' },
      'steer',
      runWait,
    );

    expect(execute).not.toHaveBeenCalled();
  });
});
