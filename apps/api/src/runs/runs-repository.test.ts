import { drizzle } from 'drizzle-orm/postgres-js';

import { ChatDeliveriesRepository } from '../chats/chat-deliveries.repository';
import * as schema from '../db/schema';
import { type Run, type RunEvent } from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { NativeReceiptsRepository } from './persistence/native-receipts-repository';
import { RunEventsRepository, RunsRepository } from './runs-repository';
import { RunRowFenceRepository } from './persistence/run-row-fence.repository';

type QueryCall = { method: string; args: Array<unknown> };

type LoggedQuery = { sql: string; params: Array<unknown> };

type ActiveRunSummary = {
  id: string;
  chatId: string;
  chatTitle: string | null;
  status: Run['status'];
  createdAt: Date;
};

type QueryRows =
  | ReadonlyArray<Run>
  | ReadonlyArray<{ runId: string }>
  | ReadonlyArray<{ seq: number }>
  | ReadonlyArray<RunEvent>
  | ReadonlyArray<{ runs: Run; triggeringSeq: number }>
  | ReadonlyArray<{ run_events: RunEvent }>
  | ReadonlyArray<{ id: string }>
  | ReadonlyArray<ActiveRunSummary>;

type QueryInput =
  | typeof schema.runs.$inferInsert
  | typeof schema.runEvents.$inferInsert
  | { status: Run['status']; startedAt: Date; workerId?: string }
  | { status: Run['status']; finishedAt: Date; error?: unknown }
  | { cancelRequestedAt: Date };

/** A Promise fluent query double with the small surface these repositories use. */
function queryResult(value: QueryRows, calls: Array<QueryCall>) {
  const terminal = Promise.resolve(value);
  const chain = () => terminal;

  const values = (valueToInsert: QueryInput) => {
    calls.push({ method: 'values', args: [valueToInsert] });

    return terminal;
  };

  const set = (valueToSet: QueryInput) => {
    calls.push({ method: 'set', args: [valueToSet] });

    return terminal;
  };

  return Object.assign(terminal, {
    from: chain,
    innerJoin: chain,
    where: chain,
    orderBy: chain,
    limit: chain,
    for: chain,
    values,
    set,
    returning: () => {
      calls.push({ method: 'returning', args: [] });

      return terminal;
    },
  });
}

function asQuery(value: ReturnType<typeof queryResult>): never {
  // SAFETY: this double implements only the fluent methods exercised by the
  // repository, and every terminal is a real Promise.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  return value as never;
}

function makeDb(options: {
  select?: Array<QueryRows>;
  insert?: Array<QueryRows>;
  update?: Array<QueryRows>;
}) {
  const db: Db = drizzle.mock();
  const calls: Array<QueryCall> = [];
  const selectResults = [...(options.select ?? [])];
  const insertResults = [...(options.insert ?? [])];
  const updateResults = [...(options.update ?? [])];

  const select = vi
    .spyOn(db, 'select')
    .mockImplementation(() =>
      asQuery(queryResult(selectResults.shift() ?? [], calls)),
    );

  const insert = vi
    .spyOn(db, 'insert')
    .mockImplementation(() =>
      asQuery(queryResult(insertResults.shift() ?? [], calls)),
    );

  const update = vi
    .spyOn(db, 'update')
    .mockImplementation(() =>
      asQuery(queryResult(updateResults.shift() ?? [], calls)),
    );

  // `execute` carries the run-control NOTIFY; the mock driver has no client.
  const execute = vi.spyOn(db, 'execute').mockImplementation(
    () =>
      // SAFETY: the NOTIFY result is never read; the repository awaits it only.
      // eslint-disable-next-line typescript/no-unsafe-type-assertion
      Promise.resolve([]) as never,
  );

  return { db, calls, select, insert, update, execute };
}

function makeLoggedDb() {
  const queries: Array<LoggedQuery> = [];

  const db: Db = drizzle.mock({
    logger: { logQuery: (sql, params) => queries.push({ sql, params }) },
  });

  return { db, queries };
}

const now = new Date('2026-09-02T00:00:00.000Z');

const run: Run = {
  id: 'run-1',
  kind: 'turn',
  origin: 'owner',
  chatId: 'chat-1',
  messageId: 'message-1',
  userId: 'owner-1',
  modelId: 'model-1',
  selector: 'model-1',
  selectedEffort: null,
  selectionRevision: null,
  activeAttemptId: null,
  completedAttemptId: null,
  turnToolAvailability: null,
  status: 'queued',
  workerId: null,
  cancelRequestedAt: null,
  error: null,
  createdAt: now,
  startedAt: null,
  finishedAt: null,
  wakeGeneration: 0,
  currentJobId: null,
  awaiting: null,
  effort: null,
  permissionMode: 'default' as const,
  followUpAction: null,
  sourceRunId: null,
};

const event: RunEvent = {
  sequence: 1,
  runId: run.id,
  eventType: 'run.started',
  payload: { status: 'running_model' },
  createdAt: now,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RunsRepository', () => {
  it('includes optional id and effort only when supplied to create', async () => {
    const { db, calls } = makeDb({
      select: [[{ id: run.chatId }], [{ id: run.chatId }]],
      insert: [[run], [run]],
    });

    const repository = new RunsRepository(db);

    const input = {
      chatId: run.chatId,
      messageId: 'message-1',
      userId: run.userId,
      modelId: run.modelId,
    };

    await expect(
      repository.create({ ...input, id: run.id, effort: 'high' }),
    ).resolves.toBe(run);
    await expect(repository.create(input)).resolves.toBe(run);

    const values = calls
      .filter(({ method }) => method === 'values')
      .map(({ args }) => args[0]);

    expect(values[0]).toMatchObject({ id: run.id, effort: 'high' });
    expect(values[0]).not.toHaveProperty('workspacePin');
    expect(values[1]).not.toHaveProperty('id');
    expect(values[1]).not.toHaveProperty('effort');
    expect(values[1]).not.toHaveProperty('workspacePin');
  });
  it('persists an explicit permission mode and receives the database default when omitted', async () => {
    const bypassRun = { ...run, permissionMode: 'bypass' as const };

    const { db, calls } = makeDb({
      select: [[{ id: run.chatId }], [{ id: run.chatId }]],
      insert: [[bypassRun], [run]],
    });

    const repository = new RunsRepository(db);

    const input = {
      chatId: run.chatId,
      messageId: 'message-1',
      userId: run.userId,
      modelId: run.modelId,
    };

    await expect(
      repository.create({ ...input, permissionMode: 'bypass' }),
    ).resolves.toBe(bypassRun);
    await expect(repository.create(input)).resolves.toBe(run);

    const values = calls
      .filter(({ method }) => method === 'values')
      .map(({ args }) => args[0]);

    expect(values[0]).toHaveProperty('permissionMode', 'bypass');
    expect(values[1]).not.toHaveProperty('permissionMode');
  });

  it('stores the follow-up action and source Run only when supplied to create', async () => {
    const followUpRun = {
      ...run,
      followUpAction: 'continue' as const,
      sourceRunId: 'run-source',
    };

    const { db, calls } = makeDb({
      select: [[{ id: run.chatId }], [{ id: run.chatId }]],
      insert: [[followUpRun], [run]],
    });

    const repository = new RunsRepository(db);

    const input = {
      chatId: run.chatId,
      messageId: 'message-1',
      userId: run.userId,
      modelId: run.modelId,
    };

    await expect(
      repository.create({
        ...input,
        followUpAction: 'continue',
        sourceRunId: 'run-source',
      }),
    ).resolves.toBe(followUpRun);
    await expect(repository.create(input)).resolves.toBe(run);

    const values = calls
      .filter(({ method }) => method === 'values')
      .map(({ args }) => args[0]);

    expect(values[0]).toStrictEqual({
      ...input,
      selector: 'model-1',
      origin: 'owner',
      followUpAction: 'continue',
      sourceRunId: 'run-source',
    });
    expect(values[1]).toStrictEqual({
      ...input,
      selector: 'model-1',
      origin: 'owner',
    });
  });

  it('compiles Run admission with the owner Chat row lock', async () => {
    const { db, queries } = makeLoggedDb();

    await new RunsRepository(db)
      .create({
        chatId: run.chatId,
        messageId: run.messageId,
        userId: run.userId,
        modelId: run.modelId,
      })
      .catch(() => undefined);

    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('from "chats"');
    expect(queries[0]?.sql).toContain('"chats"."id" = $');
    expect(queries[0]?.sql).toContain('"chats"."owner_user_id" = $');
    expect(queries[0]?.sql).toContain('for update');
    expect(queries[0]?.params).toContain(run.chatId);
    expect(queries[0]?.params).toContain(run.userId);
  });

  it('locks the owner Chat without persisting a Run Workspace snapshot', async () => {
    const { db, calls, select } = makeDb({
      select: [[{ id: run.chatId }]],
      insert: [[run]],
    });

    await expect(
      new RunsRepository(db).create({
        chatId: run.chatId,
        messageId: run.messageId,
        userId: run.userId,
        modelId: run.modelId,
      }),
    ).resolves.toBe(run);
    expect(select).toHaveBeenCalledTimes(1);

    const values = calls
      .filter(({ method }) => method === 'values')
      .map(({ args }) => args[0]);

    expect(values[0]).not.toHaveProperty('workspacePin');
  });

  it('findMostRecentByMessageSequence returns the run and triggering sequence, with a strict message-sequence bound', async () => {
    const triggeringUserSeq = 7;

    const { db } = makeDb({
      select: [[{ runs: run, triggeringSeq: triggeringUserSeq }], []],
    });

    const repository = new RunsRepository(db);

    await expect(
      repository.findMostRecentByMessageSequence(run.chatId, run.userId),
    ).resolves.toEqual({ run, triggeringUserSeq });
    await expect(
      repository.findMostRecentByMessageSequence(run.chatId, run.userId, {
        beforeSeq: 10,
      }),
    ).resolves.toBeUndefined();
  });

  it('binds owner, chat, and sequence cursor in the recent-run query', async () => {
    const { db, queries } = makeLoggedDb();
    await new RunsRepository(db)
      .findMostRecentByMessageSequence('chat-bound', 'owner-bound', {
        beforeSeq: 10,
      })
      .catch(() => undefined);

    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('"runs"."chat_id" = $');
    expect(queries[0]?.sql).toContain('"runs"."user_id" = $');
    expect(queries[0]?.sql).toContain('"messages"."seq" < $');
    expect(queries[0]?.params).toEqual(['chat-bound', 'owner-bound', 10, 1]);
  });

  it('reads runs by chat, active chat, active user, and owner-scoped id', async () => {
    const activeSummary = {
      id: run.id,
      chatId: run.chatId,
      chatTitle: 'Chat',
      status: run.status,
      createdAt: run.createdAt,
    };

    const { db, select } = makeDb({
      select: [[run], [run], [activeSummary], [run]],
    });

    const repository = new RunsRepository(db);

    await expect(
      repository.findByChatId(run.chatId, run.userId),
    ).resolves.toEqual([run]);
    await expect(
      repository.findActiveByChatId(run.chatId, run.userId),
    ).resolves.toBe(run);
    await expect(repository.findActiveByUser(run.userId)).resolves.toEqual([
      activeSummary,
    ]);
    await expect(repository.findById(run.id, run.userId)).resolves.toBe(run);
    expect(select).toHaveBeenCalledTimes(4);
  });

  it('records an optional worker id only when markStarted receives one', async () => {
    const { db, calls } = makeDb({ update: [[run], [run]] });
    const repository = new RunsRepository(db);

    await expect(
      repository.markStarted(run.id, run.userId, { workerId: 'worker-1' }),
    ).resolves.toBe(run);
    await expect(repository.markStarted(run.id, run.userId)).resolves.toBe(run);

    const sets = calls
      .filter(({ method }) => method === 'set')
      .map(({ args }) => args[0]);

    expect(sets[0]).toMatchObject({
      workerId: 'worker-1',
      status: 'running_model',
    });
    expect(sets[1]).not.toHaveProperty('workerId');
  });

  it('updates cancellation and terminal state with the requested fields', async () => {
    const { db, calls, execute } = makeDb({
      update: [[run], [run], [run], [run]],
    });

    const repository = new RunsRepository(db);

    await expect(
      repository.cancelActiveRunsForMessage(run.messageId!, run.userId),
    ).resolves.toEqual([run]);
    await expect(repository.requestCancel(run.id, run.userId)).resolves.toBe(
      run,
    );
    await expect(
      repository.markFinished(run.id, run.userId, 'failed', {
        error: { message: 'boom' },
      }),
    ).resolves.toBe(run);
    await expect(
      repository.markFinished(run.id, run.userId, 'completed'),
    ).resolves.toBe(run);

    const sets = calls
      .filter(({ method }) => method === 'set')
      .map(({ args }) => args[0]);

    expect(sets[0]).toMatchObject({ status: 'cancelled' });
    expect(sets[1]).toHaveProperty('cancelRequestedAt');
    expect(sets[2]).toMatchObject({
      status: 'failed',
      error: { message: 'boom' },
    });
    expect(sets[3]).toMatchObject({ status: 'completed' });
    expect(sets[3]).not.toHaveProperty('error');
    // Only the recorded cancel request sends a control pointer.
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('sends no control pointer when the cancel guard matched no run', async () => {
    const { db, execute } = makeDb({ update: [[]] });

    await expect(
      new RunsRepository(db).requestCancel(run.id, run.userId),
    ).resolves.toBeUndefined();

    expect(execute).not.toHaveBeenCalled();
  });

  it('records the completed attempt only for a completed run and never the availability record', async () => {
    const { db, calls } = makeDb({ update: [[run], [run]] });
    const repository = new RunsRepository(db);

    await expect(
      repository.markFinished(run.id, run.userId, 'completed', {
        attemptId: 'attempt-1',
      }),
    ).resolves.toBe(run);
    await expect(
      repository.markFinished(run.id, run.userId, 'failed', {
        attemptId: 'attempt-2',
      }),
    ).resolves.toBe(run);

    const sets = calls
      .filter(({ method }) => method === 'set')
      .map(({ args }) => args[0]);

    expect(sets[0]).toMatchObject({
      status: 'completed',
      completedAttemptId: 'attempt-1',
    });
    // The availability record is written by the dispatch transaction; a
    // terminal update never touches it.
    expect(sets[0]).not.toHaveProperty('turnToolAvailability');
    // A terminal non-success must not claim an attempt.
    expect(sets[1]).toMatchObject({ status: 'failed' });
    expect(sets[1]).not.toHaveProperty('completedAttemptId');
    expect(sets[1]).not.toHaveProperty('turnToolAvailability');
  });

  it('pauses the queue behind the Run it finished, and only when it finished one', async () => {
    const pauseBehind = vi
      .spyOn(ChatDeliveriesRepository.prototype, 'pauseBehind')
      .mockResolvedValue();

    const { db } = makeDb({ update: [[run], []] });
    const repository = new RunsRepository(db);

    await repository.markFinished(run.id, run.userId, 'failed');
    expect(pauseBehind).toHaveBeenCalledTimes(1);
    expect(pauseBehind).toHaveBeenCalledWith(run);

    await expect(
      repository.markFinished(run.id, run.userId, 'failed'),
    ).resolves.toBeUndefined();
    expect(pauseBehind).toHaveBeenCalledTimes(1);
  });

  it('fences the terminal update on the caller attempt when one is supplied', async () => {
    const { db, queries } = makeLoggedDb();

    await new RunsRepository(db)
      .markFinished(run.id, run.userId, 'completed', {
        attemptId: 'attempt-1',
      })
      .catch(() => undefined);

    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('"runs"."active_attempt_id" = $');
    expect(queries[0]?.params).toContain('attempt-1');
  });
});

describe('RunEventsRepository', () => {
  it('appends events and reads them after an optional sequence cursor', async () => {
    const { db, calls } = makeDb({
      insert: [[event]],
      select: [[{ run_events: event }], []],
    });

    const repository = new RunEventsRepository(db);

    await expect(
      repository.append(run.id, 'run.started', event.payload),
    ).resolves.toBe(event);
    await expect(repository.listByRunId(run.id, run.userId)).resolves.toEqual([
      event,
    ]);
    await expect(
      repository.listByRunId(run.id, run.userId, {
        afterSequence: event.sequence,
      }),
    ).resolves.toEqual([]);

    const values = calls.find(({ method }) => method === 'values');
    expect(values?.args[0]).toEqual({
      runId: run.id,
      eventType: event.eventType,
      payload: event.payload,
    });
  });
});

describe('RunsRepository.findCompletedReplyRunBefore', () => {
  const completedRun: Run = {
    ...run,
    id: 'run-named',
    status: 'completed',
    completedAttemptId: 'attempt-1',
    messageId: 'message-trigger',
  };

  it('answers the completed Run the reply names, with its trigger sequence', async () => {
    const { db } = makeDb({
      select: [[{ runId: completedRun.id }], [completedRun], [{ seq: 4 }]],
    });

    await expect(
      new RunsRepository(db).findCompletedReplyRunBefore(
        run.chatId,
        run.userId,
        { beforeSeq: 10 },
      ),
    ).resolves.toEqual({ run: completedRun, triggeringUserSeq: 4 });
  });

  it('falls back when the named Run recorded no completed attempt', async () => {
    const previous: Run = { ...run, id: 'run-previous' };

    const { db } = makeDb({
      select: [
        [{ runId: completedRun.id }],
        // Completed, but with no link to the attempt that answered it: its
        // reply carries no receipt a summary could reproduce.
        [{ ...completedRun, completedAttemptId: null }],
        [{ runs: previous, triggeringSeq: 3 }],
      ],
    });

    await expect(
      new RunsRepository(db).findCompletedReplyRunBefore(
        run.chatId,
        run.userId,
        { beforeSeq: 10 },
      ),
    ).resolves.toEqual({ run: previous, triggeringUserSeq: 3 });
  });

  it('falls back to the newest completed turn when the named Run is not completed', async () => {
    const previous: Run = { ...run, id: 'run-previous' };

    const { db } = makeDb({
      select: [
        [{ runId: completedRun.id }],
        [{ ...completedRun, status: 'failed' }],
        [{ runs: previous, triggeringSeq: 3 }],
      ],
    });

    await expect(
      new RunsRepository(db).findCompletedReplyRunBefore(
        run.chatId,
        run.userId,
        { beforeSeq: 10 },
      ),
    ).resolves.toEqual({ run: previous, triggeringUserSeq: 3 });
  });

  it('falls back when the reply names no Run', async () => {
    const previous: Run = { ...run, id: 'run-previous' };

    const { db } = makeDb({
      select: [[], [{ runs: previous, triggeringSeq: 3 }]],
    });

    await expect(
      new RunsRepository(db).findCompletedReplyRunBefore(
        run.chatId,
        run.userId,
        { beforeSeq: 10 },
      ),
    ).resolves.toEqual({ run: previous, triggeringUserSeq: 3 });
  });

  it('falls back when the named Run has no trigger row', async () => {
    const previous: Run = { ...run, id: 'run-previous' };

    const { db } = makeDb({
      select: [
        [{ runId: completedRun.id }],
        [completedRun],
        [],
        [{ runs: previous, triggeringSeq: 3 }],
      ],
    });

    await expect(
      new RunsRepository(db).findCompletedReplyRunBefore(
        run.chatId,
        run.userId,
        { beforeSeq: 10 },
      ),
    ).resolves.toEqual({ run: previous, triggeringUserSeq: 3 });
  });

  it('selects the run id from the reply usage and bounds it by sequence', async () => {
    const { db, queries } = makeLoggedDb();

    await new RunsRepository(db)
      .findCompletedReplyRunBefore('chat-bound', 'owner-bound', {
        beforeSeq: 10,
      })
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain("->> 'runId'");
    expect(queries[0]?.sql).toContain('"messages"."role" = $');
    expect(queries[0]?.sql).toContain('"messages"."seq" < $');
  });
});

describe('RunEventsRepository reads', () => {
  it('answers no event when the Run holds none of the requested type', async () => {
    const { db } = makeDb({ select: [[]] });

    await expect(
      new RunEventsRepository(db).findFirstByType(
        run.id,
        run.userId,
        'run.continued',
      ),
    ).resolves.toBeUndefined();
  });

  it('filters by event type only when the caller asks for types', async () => {
    const { db, queries } = makeLoggedDb();

    await new RunEventsRepository(db)
      .listByRunId(run.id, run.userId, {
        eventTypes: ['tool.requested', 'tool.completed'],
      })
      .catch(() => undefined);
    await new RunEventsRepository(db)
      .listByRunId(run.id, run.userId)
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain('"run_events"."event_type" in (');
    expect(queries[1]?.sql).not.toContain('"run_events"."event_type" in (');
  });
  it('filters event history to a specific attempt when requested', async () => {
    const { db, queries } = makeLoggedDb();

    await new RunEventsRepository(db)
      .listByRunId(run.id, run.userId, { attemptId: 'attempt-1' })
      .catch(() => undefined);
    await new RunEventsRepository(db)
      .listByRunId(run.id, run.userId)
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain(
      `"run_events"."payload"->>'attemptId' = $`,
    );
    expect(queries[0]?.params).toContain('attempt-1');
    expect(queries[1]?.sql).not.toContain(`->>'attemptId'`);
  });
});

describe('RunEventsRepository.findFirstByType ordering', () => {
  it('reads the oldest event unless the caller asks for the newest', async () => {
    const { db, queries } = makeLoggedDb();
    const repo = new RunEventsRepository(db);

    await repo
      .findFirstByType(run.id, run.userId, 'run.delivered')
      .catch(() => undefined);
    await repo
      .findFirstByType(run.id, run.userId, 'run.delivered', { newest: true })
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain('order by "run_events"."sequence" asc');
    expect(queries[1]?.sql).toContain('order by "run_events"."sequence" desc');
  });
});

describe('NativeReceiptsRepository.findNativeResult', () => {
  it('queries only committed results for the owner and call', async () => {
    const { db, queries } = makeLoggedDb();

    await new NativeReceiptsRepository(db)
      .findNativeResult(run.id, run.userId, 'call-1')
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain('"runs"."user_id" = $');
    expect(queries[0]?.sql).toContain('"run_events"."event_type" = $');
    expect(queries[0]?.sql).toContain('"run_events"."payload"');
    expect(queries[0]?.params).toContain('call-1');
  });

  it('returns the stored result when a call has a committed receipt', async () => {
    const nativeResult: RunEvent = {
      ...event,
      eventType: 'native.result',
      payload: { toolCallId: 'call-1', result: { status: 'success' } },
    };

    const { db } = makeDb({ select: [[{ run_events: nativeResult }]] });

    await expect(
      new NativeReceiptsRepository(db).findNativeResult(
        run.id,
        run.userId,
        'call-1',
      ),
    ).resolves.toBe(nativeResult);
  });
});

describe('RunRowFenceRepository.lockHostPromotion', () => {
  it('returns only an owned, current, nonterminal Run under row lock', async () => {
    const { db, queries } = makeLoggedDb();

    await new RunRowFenceRepository(db)
      .lockHostPromotion(run.id, run.userId, 'attempt-1')
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain('"runs"."id" = $');
    expect(queries[0]?.sql).toContain('"runs"."user_id" = $');
    expect(queries[0]?.sql).toContain('"runs"."active_attempt_id" = $');
    expect(queries[0]?.sql).toContain('for update');
    expect(queries[0]?.params).toContain('attempt-1');
  });

  it('returns the locked Run, or no row when the fence misses', async () => {
    const { db } = makeDb({ select: [[run], []] });
    const repository = new RunRowFenceRepository(db);

    await expect(
      repository.lockHostPromotion(run.id, run.userId, 'attempt-1'),
    ).resolves.toBe(run);
    await expect(
      repository.lockHostPromotion(run.id, run.userId, 'attempt-2'),
    ).resolves.toBeUndefined();
  });
});

describe('RunRowFenceRepository.lockHostPromotionRecovery', () => {
  it("locks the owner's current nonterminal Run, including after cancellation is requested", async () => {
    const { db, queries } = makeLoggedDb();

    await new RunRowFenceRepository(db)
      .lockHostPromotionRecovery(run.id, run.userId, 'attempt-1')
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain('"runs"."user_id" = $');
    expect(queries[0]?.sql).toContain('"runs"."active_attempt_id" = $');
    expect(queries[0]?.sql).toContain('for update');
    expect(queries[0]?.sql).not.toContain('"runs"."cancel_requested_at"');
  });
});

describe('NativeReceiptsRepository.hasNativeAttempt', () => {
  it('checks the owner-scoped call attempt', async () => {
    const { db, queries } = makeLoggedDb();

    await new NativeReceiptsRepository(db)
      .hasNativeAttempt(run.id, run.userId, 'call-1')
      .catch(() => undefined);

    expect(queries[0]?.sql).toContain('"runs"."user_id" = $');
    expect(queries[0]?.sql).toContain('"run_events"."event_type" = $');
    expect(queries[0]?.params).toContain('call-1');
  });
});
