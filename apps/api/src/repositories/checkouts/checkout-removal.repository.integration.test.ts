import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import {
  chatJobs,
  chats,
  checkouts,
  repositories,
  runs,
  users,
  worktreeLeases,
  type Run,
} from '../../db/schema';
import { TenantDbService } from '../../db/tenant-db.service';
import { CheckoutRemovalRepository } from './checkout-removal.repository';

const ROOT = 'machine://fixture/worktree';
let client: Sql;
let tenantDb: TenantDbService;
const owners: Array<string> = [];

beforeAll(() => {
  const url = process.env.TEST_DATABASE_URL;

  if (url === undefined) throw new Error('TEST_DATABASE_URL is required.');
  client = postgres(url, { max: 3 });
  tenantDb = new TenantDbService(drizzle({ client }));
});

afterAll(async () => {
  for (const owner of owners) {
    await tenantDb.runAs(owner, (tx) =>
      tx.delete(users).where(eq(users.id, owner)),
    );
  }

  await client.end();
});

async function fixture() {
  const owner = crypto.randomUUID();
  owners.push(owner);
  const chatId = crypto.randomUUID();
  const leaseChatId = crypto.randomUUID();
  const otherChatId = crypto.randomUUID();

  return tenantDb.runAs(owner, async (tx) => {
    await tx.insert(users).values({ id: owner });
    const repositoryId = crypto.randomUUID();
    const mainId = crypto.randomUUID();
    await tx
      .insert(repositories)
      .values({ id: repositoryId, ownerUserId: owner, displayName: 'fixture' });
    await tx.insert(checkouts).values({
      id: mainId,
      repositoryId,
      ownerUserId: owner,
      executorId: 'fixture',
      path: 'machine://fixture/main',
      kind: 'main',
      origin: 'registered',
    });

    const [checkout] = await tx
      .insert(checkouts)
      .values({
        repositoryId,
        ownerUserId: owner,
        executorId: 'fixture',
        path: ROOT,
        kind: 'worktree',
        parentCheckoutId: mainId,
        origin: 'registered',
      })
      .returning();

    if (checkout === undefined)
      throw new Error('Checkout fixture was not inserted.');
    await tx.insert(chats).values([
      { id: chatId, ownerUserId: owner, workspaceRoot: ROOT + '/src' },
      { id: leaseChatId, ownerUserId: owner },
      {
        id: otherChatId,
        ownerUserId: owner,
        workspaceRoot: ROOT + '-unrelated',
        workspaceExecutorId: 'fixture',
      },
    ]);
    await tx.insert(worktreeLeases).values({
      ownerUserId: owner,
      chatId: leaseChatId,
      checkoutId: checkout.id,
      baseRef: 'main',
      baseCommit: 'a'.repeat(40),
    });

    return { owner, chatId, leaseChatId, otherChatId, checkout };
  });
}

const runCases: Array<{ status: Run['status']; busy: boolean }> = [
  { status: 'queued', busy: true },
  { status: 'running_model', busy: true },
  { status: 'awaiting_jobs', busy: true },
  { status: 'completed', busy: false },
];

it.each(runCases)(
  'detects existing Run state $status',
  async ({ status, busy }) => {
    const f = await fixture();
    await tenantDb.runAs(f.owner, async (tx) => {
      await tx.insert(runs).values({
        chatId: f.chatId,
        userId: f.owner,
        modelId: 'fixture',
        selector: 'fixture',
        status,
      });
      const repository = new CheckoutRemovalRepository(tx);
      expect(await repository.parentPath(f.owner, f.checkout)).toBe(
        'machine://fixture/main',
      );
      const ids = await repository.lockCheckoutChats(f.owner, f.checkout);
      expect(ids.sort()).toEqual([f.chatId, f.leaseChatId].sort());
      expect(await repository.hasActiveCheckoutWork(f.owner, ids)).toBe(busy);
    });
  },
);

it('detects a running job on the lease Chat without an active Run', async () => {
  const f = await fixture();
  await tenantDb.runAs(f.owner, async (tx) => {
    await tx.insert(chatJobs).values({
      chatId: f.leaseChatId,
      ownerUserId: f.owner,
      kind: 'bash',
      seq: 1,
      runId: crypto.randomUUID(),
      toolCallId: 'call',
      machineName: 'fixture',
      daemonInstanceId: 'daemon',
      daemonJobId: crypto.randomUUID(),
      settings: { permissionMode: 'default' },
    });
    const repository = new CheckoutRemovalRepository(tx);
    expect(
      await repository.hasActiveCheckoutWork(f.owner, [f.leaseChatId]),
    ).toBe(true);
  });
});

it('hides another owner checkout and activity', async () => {
  const a = await fixture();
  const b = await fixture();
  await tenantDb.runAs(a.owner, (tx) =>
    tx.insert(runs).values({
      chatId: a.chatId,
      userId: a.owner,
      modelId: 'fixture',
      selector: 'fixture',
    }),
  );
  await tenantDb.runAs(b.owner, async (tx) => {
    const repository = new CheckoutRemovalRepository(tx);
    expect(
      await repository.lockCheckout(b.owner, a.checkout.id),
    ).toBeUndefined();
    expect(await repository.hasActiveCheckoutWork(b.owner, [a.chatId])).toBe(
      false,
    );
  });
});

it('protects an ancestor Workspace without matching sibling prefixes', async () => {
  const f = await fixture();
  await tenantDb.runAs(f.owner, async (tx) => {
    await tx.insert(runs).values({
      chatId: f.otherChatId,
      userId: f.owner,
      modelId: 'fixture',
      selector: 'fixture',
    });
    const repository = new CheckoutRemovalRepository(tx);
    const before = await repository.lockCheckoutChats(f.owner, f.checkout);
    expect(before).not.toContain(f.otherChatId);
    expect(await repository.hasActiveCheckoutWork(f.owner, before)).toBe(false);
    await tx
      .update(chats)
      .set({ workspaceRoot: 'machine://fixture/' })
      .where(eq(chats.id, f.otherChatId));
    const after = await repository.lockCheckoutChats(f.owner, f.checkout);
    expect(after).toContain(f.otherChatId);
    expect(await repository.hasActiveCheckoutWork(f.owner, after)).toBe(true);
  });
});

it('refuses a recorded parent from a different repository', async () => {
  const f = await fixture();
  await tenantDb.runAs(f.owner, async (tx) => {
    const otherRepository = crypto.randomUUID();
    const otherParent = crypto.randomUUID();
    await tx.insert(repositories).values({
      id: otherRepository,
      ownerUserId: f.owner,
      displayName: 'other',
    });
    await tx.insert(checkouts).values({
      id: otherParent,
      repositoryId: otherRepository,
      ownerUserId: f.owner,
      executorId: 'fixture',
      path: 'machine://fixture/other',
      kind: 'main',
      origin: 'registered',
    });

    const [changed] = await tx
      .update(checkouts)
      .set({ parentCheckoutId: otherParent })
      .where(eq(checkouts.id, f.checkout.id))
      .returning();

    if (changed === undefined) throw new Error('Checkout fixture disappeared.');
    expect(
      await new CheckoutRemovalRepository(tx).parentPath(f.owner, changed),
    ).toBeUndefined();
  });
});

it('holds the existing Chat fence against new Run insertion until removal finishes', async () => {
  const f = await fixture();

  const run = {
    id: crypto.randomUUID(),
    chatId: f.chatId,
    userId: f.owner,
    modelId: 'fixture',
    selector: 'fixture',
  };

  await tenantDb.runAs(f.owner, async (tx) => {
    const repository = new CheckoutRemovalRepository(tx);
    await repository.lockCheckout(f.owner, f.checkout.id);
    await repository.lockCheckoutChats(f.owner, f.checkout);
    expect(await repository.hasActiveCheckoutWork(f.owner, [f.chatId])).toBe(
      false,
    );
    await expect(
      tenantDb.runAs(f.owner, async (waiting) => {
        await waiting.execute(sql`set local lock_timeout = '100ms'`);
        await waiting.insert(runs).values(run);
      }),
    ).rejects.toMatchObject({ cause: { code: '55P03' } });
  });
  await tenantDb.runAs(f.owner, (tx) => tx.insert(runs).values(run));
});
