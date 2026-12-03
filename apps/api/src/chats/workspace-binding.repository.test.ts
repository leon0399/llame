import { isRecord } from '@workspace/runtime-safety';
import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { drizzle } from 'drizzle-orm/postgres-js';

import * as schema from '../db/schema';
import { type Db } from '../db/tenant-db.service';
import { isWorkspaceDetachReason } from './workspace-binding';
import { WorkspaceBindingRepository } from './workspace-binding.repository';
import type { WorkspacePin } from '../db/schema';

type QueryValue = string | number | null | SQL | Date;

type QueryRow = Readonly<Record<string, QueryValue>>;

type QueryUpdate = Readonly<{
  workerId?: string;
  workspaceRoot?: string | null;
  workspaceExecutorId?: string | null;
  workspaceGeneration?: SQL;
  workspacePin?: WorkspacePin | null;
  workspaceDetachReason?: string | null;
  workspaceTold?: string | null;
  workspaceToldFrom?: string | null;
  workspaceToldAvailable?: boolean | null;
}>;

type QueryProjection = Readonly<{
  id?: typeof schema.chats.id;
  workspaceGeneration?: typeof schema.chats.workspaceGeneration;
}>;

type QueryCall = {
  method: string;
  value?: QueryUpdate;
  projection?: QueryProjection;
  /// The projection a `select` asked for, when it is not one of the two above.
  selection?: Readonly<{ id?: unknown }>;
};

type QueryRows = ReadonlyArray<QueryRow>;

function queryResult(value: QueryRows, calls: Array<QueryCall>) {
  const terminal = Promise.resolve(value);
  const chain = () => terminal;

  const set = (next: QueryUpdate) => {
    calls.push({ method: 'set', value: next });

    return terminal;
  };

  return Object.assign(terminal, {
    from: chain,
    innerJoin: chain,
    set,
    where: chain,
    for: chain,
    limit: chain,
    orderBy: chain,
    returning: (projection: QueryProjection) => {
      calls.push({ method: 'returning', projection });

      return terminal;
    },
  });
}

function asQuery<T extends object>(query: T): never {
  // SAFETY: this double implements the small fluent surface used by the repository.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  return query as never;
}

function makeDb(options: {
  select?: Array<QueryRows>;
  update?: Array<QueryRows>;
}) {
  const db: Db = drizzle.mock();
  const calls: Array<QueryCall> = [];
  const selects = [...(options.select ?? [])];
  const updates = [...(options.update ?? [])];
  vi.spyOn(db, 'select').mockImplementation((selection) => {
    calls.push({
      method: 'select',
      selection: isRecord(selection) ? selection : undefined,
    });

    return asQuery(queryResult(selects.shift() ?? [], calls));
  });
  vi.spyOn(db, 'update').mockImplementation(() =>
    asQuery(queryResult(updates.shift() ?? [], calls)),
  );

  return { db, calls };
}

const run = [{ id: 'run-1', status: 'running', cancelRequestedAt: null }];
const started = [{ sequence: 7 }];

const current = {
  workspaceRoot: '/work/old',
  workspaceExecutorId: 'worker-a',
  workspaceGeneration: 4,
  workspacePin: null,
};

function fenceSelect(
  chat: {
    workspaceRoot: string | null;
    workspaceExecutorId: string | null;
    workspaceGeneration: number;
    workspacePin: WorkspacePin | null;
  } = current,
): Array<QueryRows> {
  return [run, started, [chat]];
}

const unbound = {
  workspaceRoot: null,
  workspaceExecutorId: null,
  workspaceGeneration: 3,
  workspacePin: null,
};

const activePin: WorkspacePin = 'workspace-write';

describe('WorkspaceBindingRepository.bindAtCreation', () => {
  const input = {
    chatId: 'chat-a',
    ownerUserId: 'owner-a',
    executorId: 'worker-b',
    root: '/work/new',
  };

  it('binds an unbound Chat and answers the generation the update wrote', async () => {
    const { db, calls } = makeDb({
      select: [[unbound], [], []],
      update: [[{ workspaceGeneration: 4 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).bindAtCreation(input),
    ).resolves.toEqual({ status: 'bound', generation: 4 });
    const setCall = calls.find(({ method }) => method === 'set');
    expect(setCall?.value?.workspaceRoot).toBe('/work/new');
    expect(setCall?.value?.workspaceExecutorId).toBe('worker-b');
  });

  it('refuses a Chat that already holds a message or a Run', async () => {
    const withMessage = makeDb({ select: [[unbound], [{ id: 'message-1' }]] });
    await expect(
      new WorkspaceBindingRepository(withMessage.db).bindAtCreation(input),
    ).resolves.toEqual({ status: 'conflict' });
    expect(withMessage.calls).toContainEqual({
      method: 'select',
      selection: { id: schema.messages.id },
    });

    const withRun = makeDb({ select: [[unbound], [], [{ id: 'run-1' }]] });
    await expect(
      new WorkspaceBindingRepository(withRun.db).bindAtCreation(input),
    ).resolves.toEqual({ status: 'conflict' });
    expect(withRun.calls).toContainEqual({
      method: 'select',
      selection: { id: schema.runs.id },
    });
  });

  it('binds the root of its own creation lease', async () => {
    const { db, calls } = makeDb({
      select: [[current], [], [], [{ id: 'lease-1' }]],
      update: [[{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).bindAtCreation({
        ...input,
        root: current.workspaceRoot,
      }),
    ).resolves.toEqual({ status: 'bound', generation: 5 });
    expect(calls).toContainEqual({
      method: 'select',
      selection: { id: schema.worktreeLeases.id },
    });
  });

  it('refuses a stored root that no creation lease of this Chat names', async () => {
    const { db } = makeDb({ select: [[current], [], [], []] });

    await expect(
      new WorkspaceBindingRepository(db).bindAtCreation({
        ...input,
        root: current.workspaceRoot,
      }),
    ).resolves.toEqual({ status: 'conflict' });
  });
});

describe('WorkspaceBindingRepository', () => {
  it.each(['enter', 'exit'] as const)(
    'refuses model %s while the Chat is pinned',
    async (transition) => {
      const { db, calls } = makeDb({
        select: fenceSelect({ ...current, workspacePin: activePin }),
        update: [[{ workspaceGeneration: 5 }]],
      });

      const repository = new WorkspaceBindingRepository(db);

      const input = {
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-b',
        root: '/work/new',
      };

      await expect(repository[transition](input)).resolves.toEqual({
        status: 'fence_lost',
      });
      expect(calls.filter(({ method }) => method === 'set')).toHaveLength(0);
    },
  );

  it.each([
    { ...current, workspaceRoot: null },
    { ...current, workspaceExecutorId: null },
  ])(
    'refuses a pin when either binding component is absent: %j',
    async (binding) => {
      const { db, calls } = makeDb({ select: [[binding], []], update: [[]] });
      await expect(
        new WorkspaceBindingRepository(db).setWorkspacePin({
          chatId: 'chat-a',
          ownerUserId: 'owner-a',
          expectedGeneration: current.workspaceGeneration,
          pinned: true,
        }),
      ).resolves.toEqual({ status: 'unbound' });
      expect(calls.filter(({ method }) => method === 'set')).toHaveLength(0);
    },
  );

  it('pins the current binding only when the owner generation is current and idle', async () => {
    const { db, calls } = makeDb({
      select: [[current], []],
      update: [[]],
    });

    await expect(
      new WorkspaceBindingRepository(db).setWorkspacePin({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        expectedGeneration: current.workspaceGeneration,
        pinned: true,
      }),
    ).resolves.toEqual({ status: 'pinned', workspacePin: activePin });

    expect(calls).toContainEqual({
      method: 'set',
      value: { workspacePin: activePin },
    });
  });

  it('rejects a stale pin toggle and a toggle while a Run is nonterminal', async () => {
    const stale = makeDb({ select: [[current]] });
    await expect(
      new WorkspaceBindingRepository(stale.db).setWorkspacePin({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        expectedGeneration: current.workspaceGeneration - 1,
        pinned: true,
      }),
    ).resolves.toEqual({ status: 'stale_generation' });
    expect(stale.calls.filter(({ method }) => method === 'set')).toHaveLength(
      0,
    );

    const busy = makeDb({ select: [[current], [{ id: 'run-1' }]] });
    await expect(
      new WorkspaceBindingRepository(busy.db).setWorkspacePin({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        expectedGeneration: current.workspaceGeneration,
        pinned: false,
      }),
    ).resolves.toEqual({ status: 'busy' });
    expect(busy.calls.filter(({ method }) => method === 'set')).toHaveLength(0);

    const empty = makeDb({ select: [[unbound], []] });
    await expect(
      new WorkspaceBindingRepository(empty.db).setWorkspacePin({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        expectedGeneration: unbound.workspaceGeneration,
        pinned: true,
      }),
    ).resolves.toEqual({ status: 'unbound' });
  });

  it('unpins an unavailable binding while preserving owner and generation fencing', async () => {
    const unavailable: WorkspacePin = 'workspace-write';

    const { db, calls } = makeDb({
      select: [
        [
          {
            workspaceRoot: null,
            workspaceExecutorId: null,
            workspaceGeneration: 8,
            workspacePin: unavailable,
          },
        ],
        [],
      ],
      update: [[]],
    });

    await expect(
      new WorkspaceBindingRepository(db).setWorkspacePin({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        expectedGeneration: 8,
        pinned: false,
      }),
    ).resolves.toEqual({ status: 'unpinned', workspacePin: null });

    expect(calls).toContainEqual({
      method: 'set',
      value: { workspacePin: null },
    });
  });

  it('stores told state with the compaction epoch that rendered it', async () => {
    const { db, calls } = makeDb({ update: [[]] });

    await new WorkspaceBindingRepository(db).setTold({
      chatId: 'chat-a',
      ownerUserId: 'owner-a',
      told: '/work/project',
      toldFrom: 'compaction-a',
      clearDetachReason: true,
    });

    expect(calls).toContainEqual({
      method: 'set',
      value: {
        workspaceTold: '/work/project',
        workspaceToldFrom: 'compaction-a',
        workspaceDetachReason: null,
      },
    });
  });

  it('returns fence_lost before a stale delivery can update the Run or Chat', async () => {
    const { db, calls } = makeDb({
      select: [run, [{ sequence: 6 }], [current]],
      update: [[{ id: 'run-1' }], [{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-a',
        root: '/work/new',
      }),
    ).resolves.toEqual({ status: 'fence_lost' });
    expect(calls.filter(({ method }) => method === 'set')).toHaveLength(0);
  });
  it('refuses an entry while the Run is cancel-requested', async () => {
    const { db, calls } = makeDb({
      select: [
        [{ id: 'run-1', status: 'running', cancelRequestedAt: new Date() }],
        started,
        [current],
      ],
      update: [[{ id: 'run-1' }], [{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-a',
        root: '/work/new',
      }),
    ).resolves.toEqual({ status: 'fence_lost' });
    expect(calls.filter(({ method }) => method === 'set')).toHaveLength(0);
  });

  it('fences a stale exit before it can clear the binding', async () => {
    const { db, calls } = makeDb({
      select: [run, [{ sequence: 6 }], [current]],
      update: [[{ workspaceGeneration: 6 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).exit({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
      }),
    ).resolves.toEqual({ status: 'fence_lost' });
    expect(calls.filter(({ method }) => method === 'set')).toHaveLength(0);
  });

  it('refuses an exit from a finished Run before it clears the binding', async () => {
    const { db, calls } = makeDb({
      select: [
        [{ id: 'run-1', status: 'completed', cancelRequestedAt: null }],
        started,
        [current],
      ],
      update: [[{ workspaceGeneration: 6 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).exit({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
      }),
    ).resolves.toEqual({ status: 'fence_lost' });
    expect(calls.filter(({ method }) => method === 'set')).toHaveLength(0);
  });

  it('clears the binding on an exit while the Run is cancel-requested', async () => {
    const { db, calls } = makeDb({
      select: [
        [{ id: 'run-1', status: 'running', cancelRequestedAt: new Date() }],
        started,
        [current],
      ],
      update: [[{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).exit({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
      }),
    ).resolves.toEqual({
      status: 'cleared',
      previousRoot: current.workspaceRoot,
      generation: 5,
    });
    expect(calls.filter(({ method }) => method === 'set')).toHaveLength(1);
  });

  it('records Machine availability only for a narration that passes one', async () => {
    const { db, calls } = makeDb({ update: [[], [], []] });
    const repository = new WorkspaceBindingRepository(db);

    const told = {
      chatId: 'chat-a',
      ownerUserId: 'owner-a',
      told: '/work/project',
      toldFrom: 'compaction-a',
      clearDetachReason: false,
    };

    await repository.setTold({ ...told, available: false });
    await repository.setTold({ ...told, available: null });
    await repository.setTold(told);

    expect(
      calls
        .filter(({ method, value }) => method === 'set' && value !== undefined)
        .map(({ value }) => value),
    ).toStrictEqual([
      {
        workspaceTold: '/work/project',
        workspaceToldFrom: 'compaction-a',
        workspaceToldAvailable: false,
      },
      {
        workspaceTold: '/work/project',
        workspaceToldFrom: 'compaction-a',
        workspaceToldAvailable: null,
      },
      { workspaceTold: '/work/project', workspaceToldFrom: 'compaction-a' },
    ]);
  });

  it('narrates availability for every bound root', async () => {
    const machine = makeDb({
      select: fenceSelect(),
      update: [[{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(machine.db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'build-1',
        root: 'machine://build-1/home/operator/app',
      }),
    ).resolves.toMatchObject({
      status: 'switched',
      previousRoot: '/work/old',
      generation: 5,
    });

    const sets = machine.calls
      .filter(({ method, value }) => method === 'set' && value !== undefined)
      .map(({ value }) => value);

    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({
      workspaceRoot: 'machine://build-1/home/operator/app',
      workspaceExecutorId: 'build-1',
      workspaceToldAvailable: true,
    });

    const local = makeDb({
      select: fenceSelect(),
      update: [[{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(local.db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'host-a',
        root: 'machine://host-a/work/new',
      }),
    ).resolves.toMatchObject({ status: 'switched' });

    const localSets = local.calls
      .filter(({ method, value }) => method === 'set' && value !== undefined)
      .map(({ value }) => value);

    expect(localSets).toHaveLength(1);
    expect(localSets[0]).toMatchObject({
      workspaceExecutorId: 'host-a',
      workspaceToldAvailable: true,
    });
  });

  it('checks the current owner delivery without writing', async () => {
    const current = makeDb({ select: [run, started] });
    await expect(
      new WorkspaceBindingRepository(current.db).isCurrentDelivery({
        runId: 'run-1',
        ownerUserId: 'owner-a',
        deliverySequence: 7,
      }),
    ).resolves.toBe(true);
    expect(current.calls.filter(({ method }) => method === 'set')).toHaveLength(
      0,
    );

    const stale = makeDb({ select: [run, [{ sequence: 6 }]] });
    await expect(
      new WorkspaceBindingRepository(stale.db).isCurrentDelivery({
        runId: 'run-1',
        ownerUserId: 'owner-a',
        deliverySequence: 7,
      }),
    ).resolves.toBe(false);
    await expect(
      new WorkspaceBindingRepository(stale.db).isCurrentDelivery({
        runId: 'run-1',
        ownerUserId: 'owner-a',
        deliverySequence: undefined,
      }),
    ).resolves.toBe(false);
  });

  it('keeps the generation on same-root re-entry and increments on a switch', async () => {
    const same = makeDb({ select: fenceSelect(), update: [[{ id: 'run-1' }]] });
    await expect(
      new WorkspaceBindingRepository(same.db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-a',
        root: '/work/old',
      }),
    ).resolves.toMatchObject({
      status: 'unchanged',
      previousRoot: '/work/old',
    });
    expect(same.calls.filter(({ method }) => method === 'set')).toHaveLength(0);

    const switched = makeDb({
      select: fenceSelect(),
      update: [[{ id: 'run-1' }], [{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(switched.db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-a',
        root: '/work/new',
      }),
    ).resolves.toMatchObject({
      status: 'switched',
      previousRoot: '/work/old',
    });

    const sets = switched.calls
      .filter(({ method, value }) => method === 'set' && value !== undefined)
      .map(({ value }) => value);

    // A Machine root names its Machine: the entry writes the binding and no
    // worker pin (design D15).
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({
      workspaceRoot: '/work/new',
      workspaceExecutorId: 'worker-a',
      workspaceDetachReason: null,
    });
    expect(sets[0]).not.toHaveProperty('workerId');
    const bindGeneration = sets[0]?.workspaceGeneration;

    if (bindGeneration === undefined) {
      throw new Error('expected a bind generation SQL expression');
    }

    expect(new PgDialect().sqlToQuery(bindGeneration).sql).toBe(
      '"chats"."workspace_generation" + 1',
    );

    const executorChanged = makeDb({
      select: fenceSelect(),
      update: [[{ id: 'run-1' }], [{ workspaceGeneration: 5 }]],
    });

    await expect(
      new WorkspaceBindingRepository(executorChanged.db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-b',
        root: '/work/old',
      }),
    ).resolves.toMatchObject({
      status: 'switched',
      previousRoot: '/work/old',
    });
  });

  it('increments the generation when an unbound Chat is first entered', async () => {
    const unbound = {
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceGeneration: 0,
      workspacePin: null,
    };

    const { db } = makeDb({
      select: fenceSelect(unbound),
      update: [[{ id: 'run-1' }], [{ workspaceGeneration: 1 }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).enter({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        executorId: 'worker-a',
        root: '/work/new',
      }),
    ).resolves.toMatchObject({
      status: 'bound',
      previousRoot: null,
    });
  });

  it('increments on exit only while bound and fences stale detach generations', async () => {
    const exiting = makeDb({
      select: fenceSelect(),
      update: [[{ id: 'run-1' }], [{ workspaceGeneration: 6 }]],
    });

    await expect(
      new WorkspaceBindingRepository(exiting.db).exit({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
      }),
    ).resolves.toMatchObject({
      status: 'cleared',
      previousRoot: '/work/old',
    });

    const exitSets = exiting.calls
      .filter(({ method, value }) => method === 'set' && value !== undefined)
      .map(({ value }) => value);

    expect(exitSets).toHaveLength(1);
    expect(exitSets[0]).toMatchObject({
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceDetachReason: null,
    });
    expect(exitSets[0]).not.toHaveProperty('workerId');
    const exitGeneration = exitSets[0]?.workspaceGeneration;

    if (exitGeneration === undefined) {
      throw new Error('expected an exit generation SQL expression');
    }

    expect(new PgDialect().sqlToQuery(exitGeneration).sql).toBe(
      '"chats"."workspace_generation" + 1',
    );

    const stale = makeDb({
      select: fenceSelect(),
      update: [[{ id: 'run-1' }]],
    });

    await expect(
      new WorkspaceBindingRepository(stale.db).detach({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        expectedGeneration: 3,
        reason: 'root_missing',
      }),
    ).resolves.toBe('stale');

    const unbound = {
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceGeneration: 4,
      workspacePin: null,
    };

    const unboundDetach = makeDb({
      select: fenceSelect(unbound),
      update: [[{ id: 'chat-a' }]],
    });

    await expect(
      new WorkspaceBindingRepository(unboundDetach.db).detach({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        expectedGeneration: 4,
        reason: 'root_missing',
      }),
    ).resolves.toBe('stale');
    expect(
      unboundDetach.calls.filter(({ method }) => method === 'set'),
    ).toHaveLength(0);

    const noRow = makeDb({
      select: fenceSelect(),
      update: [[]],
    });

    await expect(
      new WorkspaceBindingRepository(noRow.db).detach({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        expectedGeneration: 4,
        reason: 'root_missing',
      }),
    ).resolves.toBe('stale');
    expect(stale.calls.filter(({ method }) => method === 'set')).toHaveLength(
      0,
    );
  });

  it('detaches with a reason and increments only the matching generation', async () => {
    const { db, calls } = makeDb({
      select: fenceSelect(),
      update: [[{ id: 'run-1' }], [{ id: 'chat-a' }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).detach({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        expectedGeneration: 4,
        reason: 'permission_rejected',
      }),
    ).resolves.toBe('detached');

    const sets = calls
      .filter(({ method, value }) => method === 'set' && value !== undefined)
      .map(({ value }) => value);

    expect(sets[0]).toMatchObject({
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceDetachReason: 'permission_rejected',
    });
    const detachGeneration = sets[0]?.workspaceGeneration;

    if (detachGeneration === undefined) {
      throw new Error('expected a detach generation SQL expression');
    }

    expect(new PgDialect().sqlToQuery(detachGeneration).sql).toBe(
      '"chats"."workspace_generation" + 1',
    );
    expect(calls).toContainEqual({
      method: 'returning',
      projection: { id: schema.chats.id },
    });
  });

  it('keeps a pinned binding unavailable when detach advances its generation', async () => {
    const pinned = { ...current, workspacePin: activePin };

    const { db, calls } = makeDb({
      select: fenceSelect(pinned),
      update: [[{ id: 'chat-a' }]],
    });

    await expect(
      new WorkspaceBindingRepository(db).detach({
        chatId: 'chat-a',
        ownerUserId: 'owner-a',
        runId: 'run-1',
        deliverySequence: 7,
        expectedGeneration: current.workspaceGeneration,
        reason: 'root_missing',
      }),
    ).resolves.toBe('detached');

    const sets = calls
      .filter(({ method, value }) => method === 'set' && value !== undefined)
      .map(({ value }) => value);

    expect(sets[0]).not.toHaveProperty('workspacePin');
  });
});

describe('Workspace detach reason validation', () => {
  it('accepts every shipped reason and rejects unknown values', () => {
    for (const reason of [
      'executor_mismatch',
      'executor_absent',
      'root_missing',
      'root_moved',
      'permission_rejected',
      'tool_not_allowed',
    ]) {
      expect(isWorkspaceDetachReason(reason)).toBe(true);
    }

    expect(isWorkspaceDetachReason('unknown')).toBe(false);
  });
});
