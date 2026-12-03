/**
 * Workspace binding repository integration coverage against real PostgreSQL.
 *
 * TEST_DATABASE_URL-gated; the integration project provisions a FORCE-RLS
 * database when no external URL is supplied.
 */
import { and, eq, sql as sqlStatement } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import * as schema from '../db/schema';
import { TenantDbService, type Db } from '../db/tenant-db.service';
import { ChatsRepository, MessagesRepository } from './chats-repository';
import { RunEventsRepository, RunsRepository } from '../runs/runs-repository';
import { WorkspaceBindingRepository } from './workspace-binding.repository';
import { type WorkspaceDetachReason } from './workspace-binding';
import type { WorkspacePin } from '../db/schema';

const TEST_DB_URL = process.env['TEST_DATABASE_URL'];

if (TEST_DB_URL === undefined)
  throw new Error('Integration setup did not provision TEST_DATABASE_URL');

type WorkspaceRow = {
  workspaceRoot: string | null;
  workspaceExecutorId: string | null;
  workspaceGeneration: number;
  workspacePin: WorkspacePin | null;
  workspaceTold: string | null;
  workspaceToldFrom: string | null;
  workspaceToldAvailable: boolean | null;
  workspaceDetachReason: string | null;
};

describe('WorkspaceBindingRepository — PostgreSQL lifecycle', () => {
  let sql: Sql;
  let db: Db;
  let tenantDb: TenantDbService;
  const owner = crypto.randomUUID();
  const otherOwner = crypto.randomUUID();
  let chatId: string;
  let runId: string;
  let startedSequence: number;

  beforeAll(async () => {
    sql = postgres(TEST_DB_URL, {
      max: 4,
      ssl: /sslmode=require/.test(TEST_DB_URL) ? 'require' : false,
    });
    db = drizzle({ client: sql });
    tenantDb = new TenantDbService(db);
    await sql`INSERT INTO users (id, name, email) VALUES (${owner}, 'Workspace binding', ${`${owner}@test.com`})`;
    await sql`INSERT INTO users (id, name, email) VALUES (${otherOwner}, 'Other owner', ${`${otherOwner}@test.com`})`;
  });

  beforeEach(async () => {
    chatId = crypto.randomUUID();

    const seeded = await tenantDb.runAs(owner, async (tx) => {
      const createdChat = await new ChatsRepository(tx).createIfAbsent({
        id: chatId,
        ownerUserId: owner,
        title: 'Workspace binding',
      });

      if (createdChat === undefined) {
        throw new Error('Workspace binding integration chat was not created');
      }

      const message = await new MessagesRepository(tx).create({
        chatId,
        role: 'user',
        senderUserId: owner,
        parts: [{ type: 'text', text: 'Bind a workspace.' }],
      });

      const run = await new RunsRepository(tx).create({
        chatId,
        userId: owner,
        messageId: message.id,
        modelId: 'workspace-binding-test',
      });

      const started = await new RunsRepository(tx).markStarted(run.id, owner);

      if (started === undefined) {
        throw new Error('Workspace binding integration Run did not start');
      }

      const event = await new RunEventsRepository(tx).append(
        run.id,
        'run.started',
      );

      return { runId: run.id, startedSequence: event.sequence };
    });

    runId = seeded.runId;
    startedSequence = seeded.startedSequence;
  });

  afterEach(async () => {
    await tenantDb.runAs(owner, (tx) =>
      new ChatsRepository(tx).deleteById(chatId, owner),
    );
  });

  afterAll(async () => {
    await sql.end();
  });

  const readWorkspace = async (): Promise<WorkspaceRow> => {
    const row = await tenantDb.runAs(owner, async (tx) => {
      const [current] = await tx
        .select({
          workspaceRoot: schema.chats.workspaceRoot,
          workspaceExecutorId: schema.chats.workspaceExecutorId,
          workspaceGeneration: schema.chats.workspaceGeneration,
          workspacePin: schema.chats.workspacePin,
          workspaceTold: schema.chats.workspaceTold,
          workspaceToldFrom: schema.chats.workspaceToldFrom,
          workspaceToldAvailable: schema.chats.workspaceToldAvailable,
          workspaceDetachReason: schema.chats.workspaceDetachReason,
        })
        .from(schema.chats)
        .where(
          and(eq(schema.chats.id, chatId), eq(schema.chats.ownerUserId, owner)),
        )
        .limit(1);

      return current;
    });

    if (row === undefined) {
      throw new Error('Workspace binding integration chat was not found');
    }

    return row;
  };

  const readRun = async (): Promise<{ workerId: string | null }> => {
    const row = await tenantDb.runAs(owner, async (tx) => {
      const [current] = await tx
        .select({ workerId: schema.runs.workerId })
        .from(schema.runs)
        .where(and(eq(schema.runs.id, runId), eq(schema.runs.userId, owner)))
        .limit(1);

      return current;
    });

    if (row === undefined) {
      throw new Error('Workspace binding integration Run was not found');
    }

    return row;
  };

  const enter = (root: string, deliverySequence = startedSequence) =>
    tenantDb.runAs(owner, (tx) =>
      new WorkspaceBindingRepository(tx).enter({
        chatId,
        ownerUserId: owner,
        runId,
        deliverySequence,
        executorId: 'executor-a',
        root,
      }),
    );

  const exit = (deliverySequence = startedSequence) =>
    tenantDb.runAs(owner, (tx) =>
      new WorkspaceBindingRepository(tx).exit({
        chatId,
        ownerUserId: owner,
        runId,
        deliverySequence,
      }),
    );

  const detach = (
    expectedGeneration: number,
    reason: WorkspaceDetachReason,
    deliverySequence = startedSequence,
  ) =>
    tenantDb.runAs(owner, (tx) =>
      new WorkspaceBindingRepository(tx).detach({
        chatId,
        ownerUserId: owner,
        runId,
        deliverySequence,
        expectedGeneration,
        reason,
      }),
    );

  it('fences and persists every binding transition and delivery state', async () => {
    const rootA = 'machine://executor-a/work/project-a';
    const rootB = 'machine://executor-a/work/project-b';

    const unbound: WorkspaceRow = {
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceGeneration: 0,
      workspacePin: null,
      workspaceTold: null,
      workspaceToldFrom: null,
      workspaceToldAvailable: null,
      workspaceDetachReason: null,
    };

    const bound = (root: string, generation: number): WorkspaceRow => ({
      ...unbound,
      workspaceRoot: root,
      workspaceExecutorId: 'executor-a',
      workspaceGeneration: generation,
      workspaceToldAvailable: true,
    });

    expect(
      await tenantDb.runAs(owner, (tx) =>
        new WorkspaceBindingRepository(tx).isCurrentDelivery({
          runId,
          ownerUserId: owner,
          deliverySequence: startedSequence,
        }),
      ),
    ).toBe(true);
    expect(await readWorkspace()).toEqual(unbound);
    expect(await readRun()).toEqual({ workerId: null });

    await expect(enter(rootA)).resolves.toEqual({
      status: 'bound',
      previousRoot: null,
      generation: 1,
    });
    expect(await readWorkspace()).toEqual(bound(rootA, 1));
    expect(await readRun()).toEqual({ workerId: null });

    await expect(enter(rootA)).resolves.toEqual({
      status: 'unchanged',
      previousRoot: rootA,
      generation: 1,
    });
    expect(await readWorkspace()).toEqual(bound(rootA, 1));

    await expect(enter(rootB)).resolves.toEqual({
      status: 'switched',
      previousRoot: rootA,
      generation: 2,
    });
    expect(await readWorkspace()).toEqual(bound(rootB, 2));

    await expect(exit()).resolves.toEqual({
      status: 'cleared',
      previousRoot: rootB,
      generation: 3,
    });
    expect(await readWorkspace()).toEqual({
      ...unbound,
      workspaceGeneration: 3,
    });

    await expect(exit()).resolves.toEqual({ status: 'unbound' });
    expect(await readWorkspace()).toEqual({
      ...unbound,
      workspaceGeneration: 3,
    });

    await expect(enter(rootA)).resolves.toEqual({
      status: 'bound',
      previousRoot: null,
      generation: 4,
    });
    expect(await readWorkspace()).toEqual(bound(rootA, 4));

    await expect(detach(3, 'permission_rejected')).resolves.toBe('stale');
    expect(await readWorkspace()).toEqual(bound(rootA, 4));

    await expect(detach(4, 'permission_rejected')).resolves.toBe('detached');
    expect(await readWorkspace()).toEqual({
      ...unbound,
      workspaceGeneration: 5,
      workspaceDetachReason: 'permission_rejected',
    });

    const superseding = await tenantDb.runAs(owner, async (tx) => {
      const restarted = await new RunsRepository(tx).markStarted(runId, owner);

      if (restarted === undefined) {
        throw new Error('Workspace binding integration Run did not restart');
      }

      return new RunEventsRepository(tx).append(runId, 'run.started');
    });

    expect(
      await tenantDb.runAs(owner, (tx) =>
        new WorkspaceBindingRepository(tx).isCurrentDelivery({
          runId,
          ownerUserId: owner,
          deliverySequence: startedSequence,
        }),
      ),
    ).toBe(false);
    expect(
      await tenantDb.runAs(owner, (tx) =>
        new WorkspaceBindingRepository(tx).isCurrentDelivery({
          runId,
          ownerUserId: owner,
          deliverySequence: superseding.sequence,
        }),
      ),
    ).toBe(true);

    const beforeSuperseded = await readWorkspace();
    await expect(enter(rootB, startedSequence)).resolves.toEqual({
      status: 'fence_lost',
    });
    expect(await readWorkspace()).toEqual(beforeSuperseded);
    expect(await readRun()).toEqual({ workerId: null });
  });

  it('refuses an entry after cancellation but still clears the binding on exit', async () => {
    const root = 'machine://executor-a/work/project-a';

    const unbound: WorkspaceRow = {
      workspaceRoot: null,
      workspaceExecutorId: null,
      workspaceGeneration: 0,
      workspacePin: null,
      workspaceTold: null,
      workspaceToldFrom: null,
      workspaceToldAvailable: null,
      workspaceDetachReason: null,
    };

    await expect(enter(root)).resolves.toMatchObject({ status: 'bound' });
    await tenantDb.runAs(owner, (tx) =>
      tx.execute(
        sqlStatement`update runs set cancel_requested_at = now() where id = ${runId}`,
      ),
    );

    await expect(enter('machine://executor-a/work/project-b')).resolves.toEqual(
      { status: 'fence_lost' },
    );
    expect(await readWorkspace()).toMatchObject({
      workspaceRoot: root,
      workspaceGeneration: 1,
    });

    // Exit must still clear the binding of a cancelled Run.
    await expect(exit()).resolves.toEqual({
      status: 'cleared',
      previousRoot: root,
      generation: 2,
    });
    expect(await readWorkspace()).toEqual({
      ...unbound,
      workspaceGeneration: 2,
    });
  });

  it('refuses an exit from a finished Run and keeps the binding', async () => {
    const root = 'machine://executor-a/work/project-a';

    await expect(enter(root)).resolves.toMatchObject({ status: 'bound' });
    await tenantDb.runAs(owner, (tx) =>
      tx.execute(
        sqlStatement`update runs set status = 'completed', finished_at = now() where id = ${runId}`,
      ),
    );

    // A late exit must not clear a binding a later Run could have established.
    await expect(exit()).resolves.toEqual({ status: 'fence_lost' });
    expect(await readWorkspace()).toMatchObject({
      workspaceRoot: root,
      workspaceGeneration: 1,
    });
  });

  it('persists pin changes and refuses stale generations and cross-owner reads and writes', async () => {
    await enter('machine://executor-a/work/pinned');
    await tenantDb.runAs(owner, (tx) =>
      new RunsRepository(tx).markFinished(runId, owner, 'completed'),
    );

    const change = (userId: string, generation: number, pinned: boolean) =>
      tenantDb.runAs(userId, (tx) =>
        new WorkspaceBindingRepository(tx).setWorkspacePin({
          chatId,
          ownerUserId: userId,
          expectedGeneration: generation,
          pinned,
        }),
      );

    await expect(change(owner, 0, true)).resolves.toEqual({
      status: 'stale_generation',
    });
    await expect(change(owner, 1, true)).resolves.toMatchObject({
      status: 'pinned',
    });
    expect((await readWorkspace()).workspacePin).toEqual('workspace-write');
    await expect(
      tenantDb.runAs(otherOwner, (tx) =>
        new ChatsRepository(tx).findById(chatId, otherOwner),
      ),
    ).resolves.toBeUndefined();
    await expect(change(otherOwner, 1, false)).resolves.toEqual({
      status: 'not_found',
    });
    // RLS also refuses a caller that supplies the owner's identifier to the repository.
    await expect(
      tenantDb.runAs(otherOwner, (tx) =>
        new WorkspaceBindingRepository(tx).setWorkspacePin({
          chatId,
          ownerUserId: owner,
          expectedGeneration: 1,
          pinned: false,
        }),
      ),
    ).resolves.toEqual({ status: 'not_found' });
    await expect(change(owner, 0, false)).resolves.toEqual({
      status: 'stale_generation',
    });
    expect((await readWorkspace()).workspacePin).toBe('workspace-write');
    await expect(change(owner, 1, false)).resolves.toEqual({
      status: 'unpinned',
      workspacePin: null,
    });
    expect((await readWorkspace()).workspacePin).toBeNull();
  });

  it('rejects stale owner mutations after A to B to A', async () => {
    const root = 'machine://executor-a/work/a';
    await enter(root);
    await enter('machine://executor-a/work/b');
    await enter(root);
    await tenantDb.runAs(owner, (tx) =>
      new RunsRepository(tx).markFinished(runId, owner, 'completed'),
    );
    expect(await readWorkspace()).toMatchObject({
      workspaceRoot: root,
      workspaceGeneration: 3,
    });
    await expect(
      tenantDb.runAs(owner, (tx) =>
        new WorkspaceBindingRepository(tx).setWorkspacePin({
          chatId,
          ownerUserId: owner,
          expectedGeneration: 1,
          pinned: true,
        }),
      ),
    ).resolves.toEqual({ status: 'stale_generation' });
  });

  it.each(['queued', 'awaiting_jobs', 'awaiting_quota'] as const)(
    'freezes owner changes while a %s Run remains nonterminal',
    async (status) => {
      await enter('machine://executor-a/work/pinned');
      await tenantDb.runAs(owner, async (tx) => {
        await tx
          .update(schema.chats)
          .set({ workspacePin: 'workspace-write' })
          .where(eq(schema.chats.id, chatId));
        await tx
          .update(schema.runs)
          .set({ status })
          .where(eq(schema.runs.id, runId));
      });
      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId,
            ownerUserId: owner,
            expectedGeneration: 1,
            pinned: false,
          }),
        ),
      ).resolves.toEqual({ status: 'busy' });
      expect(await readWorkspace()).toMatchObject({
        workspaceRoot: 'machine://executor-a/work/pinned',
        workspacePin: 'workspace-write',
      });
    },
  );

  it.each(['pin', 'admission'] as const)(
    'orders concurrent %s first against the other transaction',
    async (first) => {
      await enter('machine://executor-a/work/pinned');
      await tenantDb.runAs(owner, (tx) =>
        new RunsRepository(tx).markFinished(runId, owner, 'completed'),
      );

      const message = await tenantDb.runAs(owner, (tx) =>
        new MessagesRepository(tx).create({
          chatId,
          role: 'user',
          senderUserId: owner,
          parts: [{ type: 'text', text: 'Queued turn' }],
        }),
      );

      const pin = (tx: Db) =>
        new WorkspaceBindingRepository(tx).setWorkspacePin({
          chatId,
          ownerUserId: owner,
          expectedGeneration: 1,
          pinned: true,
        });

      const admit = (tx: Db) =>
        new RunsRepository(tx).create({
          chatId,
          userId: owner,
          messageId: message.id,
          modelId: 'pin-concurrency',
        });

      let release!: () => void;
      let locked!: () => void;

      const held = new Promise<void>((resolve) => {
        release = resolve;
      });

      const ready = new Promise<void>((resolve) => {
        locked = resolve;
      });

      const label = `workspace-pin-${crypto.randomUUID()}`;

      const firstTransaction = tenantDb.runAs(owner, async (tx) => {
        const result = first === 'pin' ? await pin(tx) : await admit(tx);
        locked();
        await held;

        return result;
      });

      await ready;

      const secondTransaction = tenantDb.runAs(owner, async (tx) => {
        await tx.execute(
          sqlStatement`select set_config('application_name', ${label}, true)`,
        );

        return first === 'pin' ? admit(tx) : pin(tx);
      });

      try {
        await vi.waitFor(async () => {
          const blocked =
            await sql`select 1 from pg_stat_activity where application_name = ${label} and wait_event_type = 'Lock'`;

          expect(blocked).toHaveLength(1);
        });
      } finally {
        release();
      }

      const results = await Promise.all([firstTransaction, secondTransaction]);
      const accepted = results.find((result) => 'messageId' in result);

      const changed = results.find(
        (result) => 'status' in result && !('messageId' in result),
      );

      expect(changed).toMatchObject({
        status: first === 'pin' ? 'pinned' : 'busy',
      });
      expect(accepted).toMatchObject({ status: 'queued' });
      expect(accepted).not.toHaveProperty('workspacePin');
      expect((await readWorkspace()).workspacePin).toBe(
        first === 'pin' ? 'workspace-write' : null,
      );

      if (accepted === undefined || !('id' in accepted))
        throw new Error('No admitted Run');
      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId,
            ownerUserId: owner,
            expectedGeneration: 1,
            pinned: false,
          }),
        ),
      ).resolves.toEqual({ status: 'busy' });

      const recovered = await tenantDb.runAs(owner, (tx) =>
        new RunsRepository(tx).findById(accepted.id, owner),
      );

      expect(recovered).not.toHaveProperty('workspacePin');
    },
  );

  it('serializes pin changes with Run admission and keeps a detached pin unavailable', async () => {
    const pinnedChatId = crypto.randomUUID();
    let pinnedRunId: string | undefined;
    let pinnedDeliverySequence: number | undefined;

    try {
      const seeded = await tenantDb.runAs(owner, async (tx) => {
        const chat = await new ChatsRepository(tx).createIfAbsent({
          id: pinnedChatId,
          ownerUserId: owner,
          title: 'Pinned workspace',
        });

        if (chat === undefined) {
          throw new Error('Pinned workspace integration Chat was not created');
        }

        await expect(
          new WorkspaceBindingRepository(tx).bindAtCreation({
            chatId: pinnedChatId,
            ownerUserId: owner,
            executorId: 'executor-a',
            root: 'machine://executor-a/work/pinned',
          }),
        ).resolves.toEqual({ status: 'bound', generation: 1 });

        await expect(
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId: pinnedChatId,
            ownerUserId: owner,
            expectedGeneration: 1,
            pinned: true,
          }),
        ).resolves.toEqual({
          status: 'pinned',
          workspacePin: 'workspace-write',
        });

        const message = await new MessagesRepository(tx).create({
          chatId: pinnedChatId,
          role: 'user',
          senderUserId: owner,
          parts: [{ type: 'text', text: 'Pin this workspace.' }],
        });

        const run = await new RunsRepository(tx).create({
          chatId: pinnedChatId,
          userId: owner,
          messageId: message.id,
          modelId: 'workspace-pin-test',
        });

        const started = await new RunsRepository(tx).markStarted(run.id, owner);

        if (started === undefined) {
          throw new Error('Pinned workspace integration Run did not start');
        }

        const event = await new RunEventsRepository(tx).append(
          run.id,
          'run.started',
        );

        return { run, sequence: event.sequence };
      });

      pinnedRunId = seeded.run.id;
      pinnedDeliverySequence = seeded.sequence;
      expect(seeded.run).not.toHaveProperty('workspacePin');

      await expect(
        tenantDb.runAs(otherOwner, (tx) =>
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId: pinnedChatId,
            ownerUserId: otherOwner,
            expectedGeneration: 1,
            pinned: false,
          }),
        ),
      ).resolves.toEqual({ status: 'not_found' });

      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId: pinnedChatId,
            ownerUserId: owner,
            expectedGeneration: 1,
            pinned: false,
          }),
        ),
      ).resolves.toEqual({ status: 'busy' });

      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).enter({
            chatId: pinnedChatId,
            ownerUserId: owner,
            runId: seeded.run.id,
            deliverySequence: seeded.sequence,
            executorId: 'executor-a',
            root: 'machine://executor-a/work/other',
          }),
        ),
      ).resolves.toEqual({ status: 'fence_lost' });
      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).exit({
            chatId: pinnedChatId,
            ownerUserId: owner,
            runId: seeded.run.id,
            deliverySequence: seeded.sequence,
          }),
        ),
      ).resolves.toEqual({ status: 'fence_lost' });

      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).detach({
            chatId: pinnedChatId,
            ownerUserId: owner,
            runId: pinnedRunId!,
            deliverySequence: pinnedDeliverySequence!,
            expectedGeneration: 1,
            reason: 'root_missing',
          }),
        ),
      ).resolves.toBe('detached');

      const detached = await tenantDb.runAs(owner, async (tx) => {
        const [chat] = await tx
          .select({
            workspaceRoot: schema.chats.workspaceRoot,
            workspaceExecutorId: schema.chats.workspaceExecutorId,
            workspaceGeneration: schema.chats.workspaceGeneration,
            workspacePin: schema.chats.workspacePin,
          })
          .from(schema.chats)
          .where(
            and(
              eq(schema.chats.id, pinnedChatId),
              eq(schema.chats.ownerUserId, owner),
            ),
          )
          .limit(1);

        return { chat };
      });

      expect(detached.chat).toMatchObject({
        workspaceRoot: null,
        workspaceExecutorId: null,
        workspaceGeneration: 2,
        workspacePin: 'workspace-write',
      });
      await tenantDb.runAs(owner, (tx) =>
        new RunsRepository(tx).markFinished(pinnedRunId!, owner, 'failed'),
      );

      const laterRun = await tenantDb.runAs(owner, async (tx) => {
        await new WorkspaceBindingRepository(tx).setTold({
          chatId: pinnedChatId,
          ownerUserId: owner,
          told: null,
          toldFrom: null,
          clearDetachReason: true,
        });

        const message = await new MessagesRepository(tx).create({
          chatId: pinnedChatId,
          role: 'user',
          senderUserId: owner,
          parts: [{ type: 'text', text: 'Continue after detach' }],
        });

        return new RunsRepository(tx).create({
          chatId: pinnedChatId,
          userId: owner,
          messageId: message.id,
          modelId: 'workspace-pin-test',
        });
      });

      expect(laterRun).not.toHaveProperty('workspacePin');

      const unavailable = await tenantDb.runAs(owner, (tx) =>
        new ChatsRepository(tx).findById(pinnedChatId, owner),
      );

      expect(unavailable).toMatchObject({
        workspaceRoot: null,
        workspacePin: 'workspace-write',
      });
      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId: pinnedChatId,
            ownerUserId: owner,
            expectedGeneration: 2,
            pinned: false,
          }),
        ),
      ).resolves.toEqual({ status: 'busy' });
      await tenantDb.runAs(owner, (tx) =>
        new RunsRepository(tx).markFinished(laterRun.id, owner, 'completed'),
      );

      await expect(
        tenantDb.runAs(owner, (tx) =>
          new WorkspaceBindingRepository(tx).setWorkspacePin({
            chatId: pinnedChatId,
            ownerUserId: owner,
            expectedGeneration: 2,
            pinned: false,
          }),
        ),
      ).resolves.toEqual({ status: 'unpinned', workspacePin: null });
    } finally {
      await tenantDb.runAs(owner, (tx) =>
        new ChatsRepository(tx).deleteById(pinnedChatId, owner),
      );
    }
  });
});
